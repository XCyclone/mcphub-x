import { sanitizeStringForLogging } from './serialization.js';

const STDERR_TAIL_LIMIT = 32_768;

type StderrStream = {
  on(event: 'data', listener: (data: Buffer | string) => void): unknown;
  on(event: 'end', listener: () => void): unknown;
};

type StdioDiagnosticState = {
  rawTail: string;
  pendingLine: string;
  /** Incomplete bytes at a chunk boundary for multi-byte encodings (e.g. GBK). */
  pendingBytes?: Uint8Array;
};

type ErrorWithUpstreamStderr = Error & {
  cause?: unknown;
  upstreamStderr?: string;
};

const diagnostics = new WeakMap<object, StdioDiagnosticState>();

const keepTail = (value: string): string => value.slice(-STDERR_TAIL_LIMIT);

/**
 * Decode a stderr chunk into a JS string.
 *
 * On Windows, command-line stderr emitted by cmd.exe / uvx / python.exe is
 * encoded in the active OEM code page — on zh-CN installs that is GBK
 * (code page 936). Node's `Buffer#toString()` defaults to UTF-8, which
 * renders all non-ASCII CJK bytes as replacement characters (the diamond
 * `����` the user sees). Node's ICU `TextDecoder` supports the `gbk` label
 * natively, so we use that on Windows and fall back to UTF-8 elsewhere.
 *
 * The decoder preserves trailing multi-byte bytes across chunks: a GBK
 * leading byte (>= 0x81) followed by a single chunk end is not valid and
 * would otherwise decode to U+FFFD. We stash those bytes and prepend them
 * to the next chunk.
 */
const createChunkDecoder = (): ((data: Buffer | string) => {
  text: string;
  pendingBytes?: Uint8Array;
}) => {
  const gbkDecoder =
    process.platform === 'win32'
      ? (() => {
          try {
            return new TextDecoder('gbk');
          } catch {
            return undefined;
          }
        })()
      : undefined;

  return (data) => {
    if (typeof data === 'string') {
      return { text: data };
    }

    if (!gbkDecoder) {
      return { text: data.toString('utf8') };
    }

    // Prepend any trailing bytes from the previous chunk so multi-byte GBK
    // sequences split across chunks decode correctly.
    const bytes = new Uint8Array(data.byteLength);
    bytes.set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));

    // Find the longest valid GBK trailing-window to keep. Rules-of-thumb:
    //  - GBK single bytes < 0x80 stand alone (ASCII).
    //  - GBK multi-byte starts with >= 0x80 and has 2 bytes total.
    // So we just need to hold back at most 1 byte: a dangling leading byte
    // without its trailing pair.
    let pendingBytes: Uint8Array | undefined;
    let sliceEnd = bytes.length;
    if (bytes.length > 0) {
      // Walk backwards from the end to detect an odd number of consecutive
      // non-ASCII bytes. Count until we hit ASCII or run out. The parity of
      // that run tells us whether the final "leading" byte is dangling.
      let i = bytes.length - 1;
      let nonAsciiRun = 0;
      while (i >= 0 && bytes[i] >= 0x80) {
        nonAsciiRun += 1;
        i -= 1;
      }
      if (nonAsciiRun % 2 === 1) {
        // Last non-ASCII byte is a dangling lead — keep it for the next chunk.
        pendingBytes = bytes.subarray(bytes.length - 1);
        sliceEnd = bytes.length - 1;
      }
    }

    const toDecode = sliceEnd > 0 ? bytes.subarray(0, sliceEnd) : new Uint8Array(0);
    const text =
      toDecode.length > 0
        ? // stream=false so state is reset each chunk; we handle trailing bytes.
          gbkDecoder.decode(toDecode, { stream: false })
        : '';

    return { text, pendingBytes };
  };
};

export const observeStdioStderr = (
  transport: object,
  stderr: StderrStream,
  logLine: (line: string) => void,
): void => {
  const state: StdioDiagnosticState = {
    rawTail: '',
    pendingLine: '',
  };
  diagnostics.set(transport, state);

  const decodeChunk = createChunkDecoder();

  const flushCompleteLines = (): void => {
    const lines = state.pendingLine.split(/\r?\n/);
    state.pendingLine = lines.pop() ?? '';
    for (const line of lines) {
      if (line.length > 0) {
        logLine(sanitizeStringForLogging(line));
      }
    }
  };

  stderr.on('data', (data) => {
    const prev = state.pendingBytes;
    let input: Buffer | string = data;
    if (prev && typeof data !== 'string') {
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as unknown as ArrayBuffer);
      const merged = Buffer.concat([Buffer.from(prev), buf]);
      input = merged;
    } else if (prev && typeof data === 'string') {
      // Rare: previous chunk had dangling GBK bytes but now data is a string.
      // Decode the leftover bytes alone first; they may (unlikely) decode to
      // replacement chars, but this path keeps us safe.
      const fallback = new TextDecoder('gbk', { fatal: false });
      state.rawTail = keepTail(state.rawTail + fallback.decode(prev));
      state.pendingLine = keepTail(state.pendingLine + fallback.decode(prev));
    }

    const { text, pendingBytes } = decodeChunk(input);
    state.pendingBytes = pendingBytes;
    state.rawTail = keepTail(state.rawTail + text);
    state.pendingLine = keepTail(state.pendingLine + text);
    flushCompleteLines();
  });

  stderr.on('end', () => {
    if (state.pendingBytes && state.pendingBytes.length > 0) {
      try {
        const decoder = new TextDecoder('gbk', { fatal: false });
        const tail = decoder.decode(state.pendingBytes);
        state.rawTail = keepTail(state.rawTail + tail);
        state.pendingLine = keepTail(state.pendingLine + tail);
      } catch {
        // ignore; final dangling byte is not decodable.
      }
      state.pendingBytes = undefined;
    }
    if (state.pendingLine.length > 0) {
      logLine(sanitizeStringForLogging(state.pendingLine));
      state.pendingLine = '';
    }
  });
};

export const getStdioStderrTail = (transport: object): string | undefined => {
  const tail = diagnostics.get(transport)?.rawTail.trim();
  return tail ? sanitizeStringForLogging(tail) : undefined;
};

export const addStdioErrorContext = (error: unknown, transport: object): unknown => {
  const upstreamStderr = getStdioStderrTail(transport);
  if (!upstreamStderr) {
    return error;
  }

  if (error instanceof Error && Object.isExtensible(error)) {
    (error as ErrorWithUpstreamStderr).upstreamStderr = upstreamStderr;
    return error;
  }

  const contextualError = new Error(
    error instanceof Error ? error.message : String(error),
  ) as ErrorWithUpstreamStderr;
  contextualError.cause = error;
  contextualError.upstreamStderr = upstreamStderr;
  return contextualError;
};
