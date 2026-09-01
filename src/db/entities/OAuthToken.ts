import {
  Entity,
  Column,
  PrimaryColumn,
  CreateDateColumn,
  UpdateDateColumn,
  Index,
  BeforeInsert,
} from 'typeorm';
import { v4 as uuidv4 } from 'uuid';

/**
 * OAuth Token entity for database storage
 * Represents OAuth tokens issued by MCPHub's authorization server
 */
@Entity({ name: 'oauth_tokens' })
export class OAuthToken {
  @PrimaryColumn({ type: 'varchar', length: 36 })
  id: string;

  @BeforeInsert()
  generateId() {
    if (!this.id) this.id = uuidv4();
  }

  @Column({ name: 'access_token', type: 'varchar', length: 512, unique: true })
  accessToken: string;

  @Column({ name: 'access_token_expires_at', type: 'timestamp' })
  accessTokenExpiresAt: Date;

  @Column({ name: 'refresh_token', type: 'varchar', length: 512, nullable: true, unique: true })
  refreshToken?: string;

  @Column({ name: 'refresh_token_expires_at', type: 'timestamp', nullable: true })
  refreshTokenExpiresAt?: Date;

  @Column({ type: 'varchar', length: 512, nullable: true })
  scope?: string;

  @Index()
  @Column({ name: 'client_id', type: 'varchar', length: 255 })
  clientId: string;

  @Index()
  @Column({ type: 'varchar', length: 255 })
  username: string;

  @CreateDateColumn({ name: 'created_at', type: 'timestamp' })
  createdAt: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamp' })
  updatedAt: Date;
}

export default OAuthToken;
