import {
  type PrismaClient,
  queryRawRows,
} from '@/modules/persistence/persistence.module';
import type {
  WritingEmbedSession,
  WritingEmbedSessionRepositoryPort,
} from '@/modules/writing/grading/application/embed-session/writing-embed-session.port';

export class PostgresWritingEmbedSessionRepository
  implements WritingEmbedSessionRepositoryPort
{
  constructor(private readonly client: PrismaClient) {}

  async insert(session: WritingEmbedSession): Promise<void> {
    await this.client.orm.public.WritingEmbedSession.create({
      tokenHash: session.tokenHash,
      apiKeyHash: session.apiKeyHash,
      environment: session.environment,
      organizationId: session.organizationId,
      endUserId: session.endUserId,
      exerciseId: session.exerciseId,
      embedId: session.embedId,
      parentOrigin: session.parentOrigin,
      expiresAt: session.expiresAt,
    });
  }

  async find(tokenHash: string): Promise<WritingEmbedSession | undefined> {
    const row = await this.client.orm.public.WritingEmbedSession.where({
      tokenHash,
    }).first();
    return row === null
      ? undefined
      : {
          tokenHash: row.tokenHash,
          apiKeyHash: row.apiKeyHash,
          environment: row.environment,
          organizationId: row.organizationId,
          endUserId: row.endUserId,
          exerciseId: row.exerciseId,
          embedId: row.embedId,
          parentOrigin: row.parentOrigin,
          expiresAt: row.expiresAt,
        };
  }

  async deleteExpired(cutoff: Date, limit: number): Promise<number> {
    const rows = await queryRawRows<{ token_hash: string }>(
      this.client,
      `WITH expired AS (SELECT token_hash FROM writing_embed_sessions WHERE expires_at <= $1 ORDER BY expires_at LIMIT $2 FOR UPDATE SKIP LOCKED) DELETE FROM writing_embed_sessions s USING expired e WHERE s.token_hash = e.token_hash RETURNING s.token_hash`,
      [cutoff, limit],
      { token_hash: 'pg/text@1' },
    );
    return rows.length;
  }
}
