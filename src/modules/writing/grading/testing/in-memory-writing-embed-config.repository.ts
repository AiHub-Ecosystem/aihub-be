import type {
  WritingEmbedConfig,
  WritingEmbedConfigRepositoryPort,
  WritingEmbedOriginMutationInput,
} from '@/modules/writing/grading/application/writing-embed-config.port';
import { WRITING_EMBED_ORIGIN_LIMIT } from '@/modules/writing/grading/domain/writing-embed-config';

/** Test double for the embed configuration store, shared by the HTTP specs. */
export class InMemoryWritingEmbedConfigRepository
  implements WritingEmbedConfigRepositoryPort
{
  private readonly byEmbedId = new Map<string, WritingEmbedConfig>();

  seed(config: WritingEmbedConfig): void {
    this.byEmbedId.set(config.embedId, config);
  }

  clear(): void {
    this.byEmbedId.clear();
  }

  findByEmbedId(embedId: string): Promise<WritingEmbedConfig | undefined> {
    return Promise.resolve(this.byEmbedId.get(embedId));
  }

  findConfig(
    organizationId: string,
    environment: WritingEmbedConfig['environment'],
  ): Promise<WritingEmbedConfig | undefined> {
    return Promise.resolve(
      [...this.byEmbedId.values()].find(
        (config) =>
          config.organizationId === organizationId &&
          config.environment === environment,
      ),
    );
  }

  addOrigin(
    input: WritingEmbedOriginMutationInput,
  ): Promise<
    Awaited<ReturnType<WritingEmbedConfigRepositoryPort['addOrigin']>>
  > {
    const existing = [...this.byEmbedId.values()].find(
      (config) =>
        config.organizationId === input.organizationId &&
        config.environment === input.environment,
    );
    if (existing !== undefined) {
      if (existing.origins.includes(input.origin)) {
        return Promise.resolve({ kind: 'already_present', config: existing });
      }
      if (existing.origins.length >= WRITING_EMBED_ORIGIN_LIMIT) {
        return Promise.resolve({ kind: 'limit_exceeded' });
      }
    }
    const config: WritingEmbedConfig =
      existing === undefined
        ? {
            embedId: 'emb_01J8QK3M7XW2P5NRTVA9BCDEFG',
            organizationId: input.organizationId,
            environment: input.environment,
            origins: [input.origin],
          }
        : { ...existing, origins: [...existing.origins, input.origin] };
    this.byEmbedId.set(config.embedId, config);
    return Promise.resolve({ kind: 'added', config });
  }

  removeOrigin(
    input: WritingEmbedOriginMutationInput,
  ): Promise<
    Awaited<ReturnType<WritingEmbedConfigRepositoryPort['removeOrigin']>>
  > {
    const existing = [...this.byEmbedId.values()].find(
      (config) =>
        config.organizationId === input.organizationId &&
        config.environment === input.environment,
    );
    if (existing === undefined) {
      return Promise.resolve({ kind: 'config_not_found' });
    }
    if (!existing.origins.includes(input.origin)) {
      return Promise.resolve({ kind: 'not_present', config: existing });
    }
    const config = {
      ...existing,
      origins: existing.origins.filter((origin) => origin !== input.origin),
    };
    this.byEmbedId.set(config.embedId, config);
    return Promise.resolve({ kind: 'removed', config });
  }

  close(): Promise<void> {
    return Promise.resolve();
  }
}
