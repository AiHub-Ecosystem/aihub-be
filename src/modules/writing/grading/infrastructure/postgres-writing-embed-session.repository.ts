import type {
  WritingEmbedSession,
  WritingEmbedSessionRepositoryPort,
} from '@/modules/writing/grading/application/embed-session/writing-embed-session.port';
import type { PrismaClient } from '@prisma-client/client';

export class PostgresWritingEmbedSessionRepository
  implements WritingEmbedSessionRepositoryPort
{
  constructor(private readonly client: PrismaClient) {}

  async insert(session: WritingEmbedSession): Promise<void> {
    await this.client.writingEmbedSession.create({
      data: {
        tokenHash: session.tokenHash,
        apiKeyHash: session.apiKeyHash,
        environment: session.environment,
        organizationId: session.organizationId,
        endUserId: session.endUserId,
        exerciseId: session.exerciseId,
        embedId: session.embedId,
        parentOrigin: session.parentOrigin,
        expiresAt: session.expiresAt,
      },
    });
  }

  async find(tokenHash: string): Promise<WritingEmbedSession | undefined> {
    const row = await this.client.writingEmbedSession.findUnique({
      where: { tokenHash },
    });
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

  async eraseByEndUser(
    subject: { organizationId: string; endUserId: string },
    limit: number,
  ): Promise<number> {
    const rows = await this.client.writingEmbedSession.findMany({
      where: subject,
      select: { tokenHash: true },
      orderBy: { tokenHash: 'asc' },
      take: limit,
    });
    if (rows.length === 0) return 0;
    return (
      await this.client.writingEmbedSession.deleteMany({
        where: { tokenHash: { in: rows.map((row) => row.tokenHash) } },
      })
    ).count;
  }

  async countByEndUser(subject: {
    organizationId: string;
    endUserId: string;
  }): Promise<number> {
    return await this.client.writingEmbedSession.count({ where: subject });
  }

  async deleteExpired(cutoff: Date, limit: number): Promise<number> {
    const rows = await this.client.$queryRawUnsafe<{ token_hash: string }[]>(
      `WITH expired AS (SELECT token_hash FROM writing_embed_sessions WHERE expires_at <= $1 ORDER BY expires_at LIMIT $2 FOR UPDATE SKIP LOCKED) DELETE FROM writing_embed_sessions s USING expired e WHERE s.token_hash = e.token_hash RETURNING s.token_hash`,
      cutoff,
      limit,
    );
    return rows.length;
  }
}
