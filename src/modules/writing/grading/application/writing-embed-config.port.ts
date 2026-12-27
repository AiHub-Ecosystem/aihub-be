import type {
  WritingEmbedConfig,
  WritingEmbedEnvironment,
} from '@/modules/writing/grading/domain/writing-embed-config';

export type { WritingEmbedConfig, WritingEmbedEnvironment };
export {
  isValidWritingEmbedOrigin,
  isWritingEmbedEnvironment,
  WRITING_EMBED_ORIGIN_LIMIT,
} from '@/modules/writing/grading/domain/writing-embed-config';

export interface WritingEmbedOriginMutationInput {
  readonly organizationId: string;
  readonly environment: WritingEmbedEnvironment;
  readonly origin: string;
  readonly actorUserId?: string;
  readonly actorUsername?: string;
  readonly requestId: string;
  readonly occurredAt: Date;
}

export type WritingEmbedOriginAddResult =
  | { readonly kind: 'added'; readonly config: WritingEmbedConfig }
  | { readonly kind: 'already_present'; readonly config: WritingEmbedConfig }
  | { readonly kind: 'limit_exceeded' }
  | { readonly kind: 'actor_invalid' }
  | { readonly kind: 'caller_not_authorized' }
  | { readonly kind: 'organization_not_found' };

export type WritingEmbedOriginRemoveResult =
  | { readonly kind: 'removed'; readonly config: WritingEmbedConfig }
  | { readonly kind: 'not_present'; readonly config: WritingEmbedConfig }
  | { readonly kind: 'config_not_found' }
  | { readonly kind: 'actor_invalid' }
  | { readonly kind: 'caller_not_authorized' }
  | { readonly kind: 'organization_not_found' };

export const WRITING_EMBED_CONFIG_REPOSITORY = Symbol(
  'WRITING_EMBED_CONFIG_REPOSITORY',
);

export interface WritingEmbedConfigRepositoryPort {
  addOrigin(
    input: WritingEmbedOriginMutationInput,
  ): Promise<WritingEmbedOriginAddResult>;
  removeOrigin(
    input: WritingEmbedOriginMutationInput,
  ): Promise<WritingEmbedOriginRemoveResult>;
  findConfig(
    organizationId: string,
    environment: WritingEmbedEnvironment,
  ): Promise<WritingEmbedConfig | undefined>;
  findByEmbedId(embedId: string): Promise<WritingEmbedConfig | undefined>;
  close(): Promise<void>;
}
