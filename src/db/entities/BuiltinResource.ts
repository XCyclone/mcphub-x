import {
  Entity,
  Column,
  PrimaryColumn,
  CreateDateColumn,
  UpdateDateColumn,
  BeforeInsert,
} from 'typeorm';
import { v4 as uuidv4 } from 'uuid';

/**
 * Built-in resource entity for database storage
 */
@Entity({ name: 'builtin_resources' })
export class BuiltinResource {
  @PrimaryColumn({ type: 'varchar', length: 36 })
  id: string;

  @BeforeInsert()
  generateId() {
    if (!this.id) this.id = uuidv4();
  }

  // Keep length at or below 768 for utf8mb4 (4 bytes/char) to fit inside the
  // MySQL InnoDB 3072-byte max key limit used by UNIQUE indexes.
  @Column({ type: 'varchar', length: 768, unique: true })
  uri: string;

  @Column({ type: 'varchar', length: 255, nullable: true })
  name?: string;

  @Column({ type: 'text', nullable: true })
  description?: string;

  @Column({ type: 'varchar', length: 255, nullable: true })
  mimeType?: string;

  @Column({ type: 'text' })
  content: string;

  @Column({ type: 'boolean', default: true })
  enabled: boolean;

  @CreateDateColumn({ name: 'created_at', type: 'timestamp' })
  createdAt: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamp' })
  updatedAt: Date;
}

export default BuiltinResource;
