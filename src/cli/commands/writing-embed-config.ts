import { createOperatorIdentityClient } from '@/cli/clients/operator/operator-identity-client';
import { runOperatorCommand } from '@/cli/shared/operator-command-context';
import { invalidRequest } from '@/common/errors/invalid-request';
import type { AihubEnvironment } from '@/common/request-context/aihub-environment';
import { PostgresOrganizationAuditRecorder } from '@/modules/identity/shared/infrastructure/postgres-organization-audit-recorder';
import {
  type WritingEmbedConfigRepositoryPort,
  type WritingEmbedEnvironment,
  isValidWritingEmbedOrigin,
  isWritingEmbedEnvironment,
} from '@/modules/writing/grading/application/writing-embed-config.port';
import { PostgresWritingEmbedConfigRepository } from '@/modules/writing/grading/infrastructure/postgres-writing-embed-config.repository';

export interface WritingEmbedOriginCliInput {
  readonly databaseUrl: string;
  readonly organizationId: string;
  readonly environment: AihubEnvironment;
  readonly repository?: WritingEmbedConfigRepositoryPort;
  readonly emit?: (line: string) => void;
  readonly now?: () => Date;
}

export interface WritingEmbedOriginMutationCliInput
  extends WritingEmbedOriginCliInput {
  readonly actorUsername: string;
  readonly origin: string;
}

function environment(
  input: WritingEmbedOriginCliInput,
): WritingEmbedEnvironment {
  if (!isWritingEmbedEnvironment(input.environment)) throw invalidRequest();
  return input.environment;
}

function origin(
  input: WritingEmbedOriginMutationCliInput,
  env: WritingEmbedEnvironment,
): string {
  if (!isValidWritingEmbedOrigin(input.origin, env)) throw invalidRequest();
  return input.origin;
}

async function repositoryFor(
  input: WritingEmbedOriginCliInput,
): Promise<WritingEmbedConfigRepositoryPort> {
  if (input.repository !== undefined) return input.repository;
  const client = await createOperatorIdentityClient(input.databaseUrl);
  return new PostgresWritingEmbedConfigRepository(
    client,
    client,
    new PostgresOrganizationAuditRecorder(),
  );
}

export async function runWritingEmbedOriginListCommand(
  input: WritingEmbedOriginCliInput,
): Promise<void> {
  const emit = input.emit ?? console.log;
  const env = environment(input);
  const repository = await repositoryFor(input);
  const { result } = await runOperatorCommand(repository, input.now, async () =>
    repository.findConfig(input.organizationId, env),
  );
  if (result === undefined) {
    emit(
      `No Writing embed configuration for organization ${input.organizationId} in ${env}.`,
    );
    return;
  }
  emit(
    `embed_id=${result.embedId} organization=${result.organizationId} environment=${result.environment} origins=${result.origins.join(',')}`,
  );
}

export async function runWritingEmbedOriginAddCommand(
  input: WritingEmbedOriginMutationCliInput,
): Promise<string> {
  const emit = input.emit ?? console.log;
  const env = environment(input);
  const validOrigin = origin(input, env);
  const repository = await repositoryFor(input);
  const { result } = await runOperatorCommand(
    repository,
    input.now,
    async ({ requestId, occurredAt }) =>
      repository.addOrigin({
        actorUsername: input.actorUsername,
        organizationId: input.organizationId,
        environment: env,
        origin: validOrigin,
        requestId,
        occurredAt,
      }),
  );
  if (result.kind === 'actor_invalid') {
    emit(`${input.actorUsername} is not an active AIHUB User Account.`);
  } else if (result.kind === 'organization_not_found') {
    emit(`Organization ${input.organizationId} was not found.`);
  } else if (result.kind === 'limit_exceeded') {
    emit(
      'The embed configuration already holds the maximum number of origins.',
    );
  } else if (result.kind === 'added' || result.kind === 'already_present') {
    emit(
      `embed_id=${result.config.embedId} ${result.kind === 'added' ? 'added' : 'already present'} ${validOrigin}`,
    );
  }
  return result.kind;
}

export async function runWritingEmbedOriginRemoveCommand(
  input: WritingEmbedOriginMutationCliInput,
): Promise<string> {
  const emit = input.emit ?? console.log;
  const env = environment(input);
  if (input.origin.length === 0) throw invalidRequest();
  const repository = await repositoryFor(input);
  const { result } = await runOperatorCommand(
    repository,
    input.now,
    async ({ requestId, occurredAt }) =>
      repository.removeOrigin({
        actorUsername: input.actorUsername,
        organizationId: input.organizationId,
        environment: env,
        origin: input.origin,
        requestId,
        occurredAt,
      }),
  );
  if (result.kind === 'actor_invalid') {
    emit(`${input.actorUsername} is not an active AIHUB User Account.`);
  } else if (result.kind === 'organization_not_found') {
    emit(`Organization ${input.organizationId} was not found.`);
  } else if (result.kind === 'config_not_found') {
    emit(
      `No Writing embed configuration for organization ${input.organizationId} in ${env}.`,
    );
  } else if (result.kind === 'removed' || result.kind === 'not_present') {
    emit(
      `embed_id=${result.config.embedId} ${result.kind === 'removed' ? 'removed' : 'not present'} ${input.origin}`,
    );
  }
  return result.kind;
}
