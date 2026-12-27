import type {
  WritingEmbedConfig,
  WritingEmbedConfigRepositoryPort,
} from '@/modules/writing/grading/application/writing-embed-config.port';

import {
  runWritingEmbedOriginAddCommand,
  runWritingEmbedOriginListCommand,
  runWritingEmbedOriginRemoveCommand,
} from './writing-embed-config';

function fakeRepository(config?: WritingEmbedConfig) {
  let current = config;
  const repository: WritingEmbedConfigRepositoryPort = {
    addOrigin: async (input) => {
      current = {
        embedId: current?.embedId ?? 'emb_01J8QK3M7XW2P5NRTVA9BCDEFG',
        organizationId: input.organizationId,
        environment: input.environment,
        origins: [...(current?.origins ?? []), input.origin],
      };
      return { kind: 'added', config: current };
    },
    removeOrigin: async (input) => {
      if (current === undefined) return { kind: 'config_not_found' };
      current = {
        ...current,
        origins: current.origins.filter((origin) => origin !== input.origin),
      };
      return { kind: 'removed', config: current };
    },
    findConfig: async () => current,
    findByEmbedId: async () => current,
    close: async () => undefined,
  };
  return repository;
}

const base = {
  databaseUrl: 'postgres://unused',
  organizationId: 'org_acme',
  environment: 'production' as const,
  actorUsername: 'operator',
  origin: 'https://school.example.com',
  now: () => new Date('2026-12-15T06:00:00.000Z'),
};

describe('writing embed origin commands', () => {
  it('adds an origin and prints the embed_id', async () => {
    const lines: string[] = [];
    const outcome = await runWritingEmbedOriginAddCommand({
      ...base,
      emit: (line) => lines.push(line),
      repository: fakeRepository(),
    });

    expect(outcome).toBe('added');
    expect(lines).toEqual([
      'embed_id=emb_01J8QK3M7XW2P5NRTVA9BCDEFG added https://school.example.com',
    ]);
  });

  it('rejects a non-serialized origin before touching the repository', async () => {
    await expect(
      runWritingEmbedOriginAddCommand({
        ...base,
        origin: 'https://school.example.com/path?x=1',
        repository: fakeRepository(),
      }),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  });

  it('rejects a cleartext origin in production', async () => {
    await expect(
      runWritingEmbedOriginAddCommand({
        ...base,
        origin: 'http://localhost:3000',
        repository: fakeRepository(),
      }),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  });

  it('lists the configured origins', async () => {
    const lines: string[] = [];
    await runWritingEmbedOriginListCommand({
      ...base,
      emit: (line) => lines.push(line),
      repository: fakeRepository({
        embedId: 'emb_01J8QK3M7XW2P5NRTVA9BCDEFG',
        organizationId: 'org_acme',
        environment: 'production' as const,
        origins: ['https://school.example.com'],
      }),
    });

    expect(lines).toEqual([
      'embed_id=emb_01J8QK3M7XW2P5NRTVA9BCDEFG organization=org_acme environment=production origins=https://school.example.com',
    ]);
  });

  it('removes an origin', async () => {
    const lines: string[] = [];
    const outcome = await runWritingEmbedOriginRemoveCommand({
      ...base,
      emit: (line) => lines.push(line),
      repository: fakeRepository({
        embedId: 'emb_01J8QK3M7XW2P5NRTVA9BCDEFG',
        organizationId: 'org_acme',
        environment: 'production' as const,
        origins: ['https://school.example.com'],
      }),
    });

    expect(outcome).toBe('removed');
    expect(lines).toEqual([
      'embed_id=emb_01J8QK3M7XW2P5NRTVA9BCDEFG removed https://school.example.com',
    ]);
  });

  it('removes a stored origin that no longer passes validation', async () => {
    const lines: string[] = [];
    const outcome = await runWritingEmbedOriginRemoveCommand({
      ...base,
      origin: 'https://*.example.com',
      emit: (line) => lines.push(line),
      repository: fakeRepository({
        embedId: 'emb_01J8QK3M7XW2P5NRTVA9BCDEFG',
        organizationId: 'org_acme',
        environment: 'production',
        origins: ['https://*.example.com'],
      }),
    });

    expect(outcome).toBe('removed');
    expect(lines).toEqual([
      'embed_id=emb_01J8QK3M7XW2P5NRTVA9BCDEFG removed https://*.example.com',
    ]);
  });

  it('rejects an empty removal origin', async () => {
    await expect(
      runWritingEmbedOriginRemoveCommand({
        ...base,
        origin: '',
        repository: fakeRepository(),
      }),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
  });
});
