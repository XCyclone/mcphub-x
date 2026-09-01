import { spawn } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '..');

const tsxCli = path.join(projectRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs');
const viteCli = path.join(projectRoot, 'node_modules', 'vite', 'bin', 'vite.js');
const nodeBin = process.execPath;

const devSettingsPath = path.join(projectRoot, 'data', 'mcp_settings.dev.json');
if (!fs.existsSync(devSettingsPath)) {
  fs.mkdirSync(path.dirname(devSettingsPath), { recursive: true });
  fs.copyFileSync(path.join(projectRoot, 'mcp_settings.json'), devSettingsPath);
}

const children = [];

// Backend: tsx watch — gets the real console (stdio: inherit)
children.push(
  spawn(nodeBin, [tsxCli, 'watch', 'src/index.ts'], {
    cwd: projectRoot,
    env: {
      ...process.env,
      NODE_ENV: 'development',
      MCPHUB_SETTING_PATH: devSettingsPath,
    },
    stdio: 'inherit',
  })
);

// Frontend: vite — silent (stdio: ignore) to avoid Windows console handle conflict
children.push(
  spawn(nodeBin, [viteCli], {
    cwd: path.join(projectRoot, 'frontend'),
    env: process.env,
    stdio: 'ignore',
  })
);

for (const child of children) {
  child.on('error', (err) => {
    console.error(`Process error: ${err.message}`);
    process.exit(1);
  });
}

// Frontend will be up at http://localhost:5173 shortly
console.log('[dev] Frontend starting at http://localhost:5173 (logs suppressed on Windows)');

process.on('SIGINT', () => {
  for (const child of children) {
    try { child.kill('SIGTERM'); } catch {}
  }
  setTimeout(() => process.exit(0), 500);
});

process.on('SIGTERM', () => {
  for (const child of children) {
    try { child.kill('SIGTERM'); } catch {}
  }
  setTimeout(() => process.exit(0), 500);
});
