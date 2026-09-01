import {
  Entity,
  Column,
  PrimaryGeneratedColumn,
  CreateDateColumn,
  UpdateDateColumn,
} from 'typeorm';

/**
 * AIGC application-level access control entity.
 * Each record grants a specific api_key access to call a single MCP server
 * (optionally a specific tool on that server) with expiration and enable/disable.
 *
 * Stored in a separate `aigc` database, not the mcphub catalog.
 */
@Entity({ name: 'aigc_invoke_mcp' })
export class AigcInvokeMcp {
  @PrimaryGeneratedColumn('increment')
  id: number;

  @Column({ name: 'api_key', type: 'varchar', length: 32, unique: true })
  apiKey: string;

  @Column({ type: 'tinyint', default: 1, comment: '1=enabled, 0=disabled' })
  enabled: boolean;

  @Column({ type: 'varchar', length: 255, comment: 'MCP server name or * for all' })
  server: string;

  @Column({ type: 'varchar', length: 255, nullable: true, comment: 'Tool name or null for all tools on the server' })
  tool: string | null;

  @Column({ name: 'expire_at', type: 'datetime', nullable: true })
  expireAt: Date | null;

  @Column({ name: 'max_invocations', type: 'int', nullable: true, comment: 'Max call count, null=unlimited' })
  maxInvocations: number | null;

  @Column({ name: 'invocation_count', type: 'int', default: 0, comment: 'Current call count' })
  invocationCount: number;

  @Column({ name: 'remark', type: 'varchar', length: 500, nullable: true })
  remark: string | null;

  @Column({ name: 'updater_id', type: 'varchar', length: 64 })
  updaterId: string;

  @Column({ name: 'updater_name', type: 'varchar', length: 100 })
  updaterName: string;

  @CreateDateColumn({ name: 'created_at' })
  createdAt: Date;

  @UpdateDateColumn({ name: 'updated_at' })
  updatedAt: Date;
}

export default AigcInvokeMcp;
