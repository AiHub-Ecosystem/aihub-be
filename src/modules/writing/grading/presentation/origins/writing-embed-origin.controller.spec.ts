import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';

import { AppModule } from '@/app.module';
import { AUTH_RATE_LIMITER } from '@/modules/auth/rate-limit/application/auth-rate-limiter.port';
import { LimiterFake } from '@/modules/auth/testing/local-auth.controller.spec-support';
import {
  OrganizationAdmissionHarness,
  applyOrganizationAdmissionModuleOverrides,
  initOrganizationTestApp,
} from '@/modules/identity/testing/organization-admission.spec-support';
import {
  WRITING_EMBED_CONFIG_REPOSITORY,
  type WritingEmbedConfig,
  type WritingEmbedConfigRepositoryPort,
  type WritingEmbedOriginMutationInput,
} from '@/modules/writing/grading/application/writing-embed-config.port';

const ORGANIZATION_ID = 'org_acme';
const URL = `/v1/organizations/${ORGANIZATION_ID}/writing-embed-origins`;
const REQUEST_ID = 'req_01J00000000000000000000000';

class WritingEmbedOriginRepositoryFake
  implements WritingEmbedConfigRepositoryPort
{
  readonly configurations = new Map<string, WritingEmbedConfig>();
  authorized = true;
  auditWrites = 0;

  async addOrigin(input: WritingEmbedOriginMutationInput) {
    if (input.organizationId !== ORGANIZATION_ID) {
      return { kind: 'organization_not_found' as const };
    }
    if (!this.authorized) return { kind: 'caller_not_authorized' as const };
    const current = this.configurations.get(input.environment);
    if (current?.origins.includes(input.origin) === true) {
      return { kind: 'already_present' as const, config: current };
    }
    if ((current?.origins.length ?? 0) >= 20) {
      return { kind: 'limit_exceeded' as const };
    }
    const config: WritingEmbedConfig = {
      embedId: current?.embedId ?? 'emb_01J00000000000000000000000',
      organizationId: input.organizationId,
      environment: input.environment,
      origins: [...(current?.origins ?? []), input.origin],
    };
    this.configurations.set(input.environment, config);
    this.auditWrites += 1;
    return { kind: 'added' as const, config };
  }

  async removeOrigin(input: WritingEmbedOriginMutationInput) {
    if (input.organizationId !== ORGANIZATION_ID) {
      return { kind: 'organization_not_found' as const };
    }
    if (!this.authorized) return { kind: 'caller_not_authorized' as const };
    const current = this.configurations.get(input.environment);
    if (current === undefined) return { kind: 'config_not_found' as const };
    if (!current.origins.includes(input.origin)) {
      return { kind: 'not_present' as const, config: current };
    }
    const config = {
      ...current,
      origins: current.origins.filter((origin) => origin !== input.origin),
    };
    this.configurations.set(input.environment, config);
    this.auditWrites += 1;
    return { kind: 'removed' as const, config };
  }

  async findConfig(
    organizationId: string,
    environment: WritingEmbedConfig['environment'],
  ) {
    const config = this.configurations.get(environment);
    return config?.organizationId === organizationId ? config : undefined;
  }

  async findByEmbedId(embedId: string) {
    return [...this.configurations.values()].find(
      (config) => config.embedId === embedId,
    );
  }

  async close(): Promise<void> {}
}

describe('Writing iframe origin management HTTP routes', () => {
  let app: NestFastifyApplication;
  const admission = new OrganizationAdmissionHarness();
  const configs = new WritingEmbedOriginRepositoryFake();
  const limiter = new LimiterFake(() => 0);

  beforeAll(async () => {
    const builder = Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(AUTH_RATE_LIMITER)
      .useValue(limiter)
      .overrideProvider(WRITING_EMBED_CONFIG_REPOSITORY)
      .useValue(configs);
    applyOrganizationAdmissionModuleOverrides(builder, admission);
    const moduleRef = await builder.compile();
    app = await initOrganizationTestApp(moduleRef, {
      requestId: REQUEST_ID,
      securityHeaders: true,
    });
  });

  afterAll(async () => app.close());

  beforeEach(() => {
    admission.reset();
    configs.configurations.clear();
    configs.authorized = true;
    configs.auditWrites = 0;
    jest.clearAllMocks();
  });

  function get(url = URL) {
    return app.inject({
      method: 'GET',
      url,
      headers: { authorization: 'Bearer valid.token.value' },
    });
  }

  function add(payload: Record<string, unknown> | string, url = URL) {
    return app.inject({
      method: 'POST',
      url,
      headers: { authorization: 'Bearer valid.token.value' },
      payload,
    });
  }

  function remove(query: string, url = URL) {
    return app.inject({
      method: 'DELETE',
      url: `${url}${query}`,
      headers: { authorization: 'Bearer valid.token.value' },
    });
  }

  it.each([
    ['owner', 'production'],
    ['owner', 'sandbox'],
    ['admin', 'production'],
    ['admin', 'sandbox'],
  ] as const)(
    'lists, adds, and removes an origin for an active %s in %s',
    async (role, environment) => {
      admission.callerRole = role;
      const origin =
        environment === 'sandbox'
          ? 'http://localhost:5173'
          : 'https://app.example.com';
      const listed = await get();
      expect(listed.statusCode).toBe(200);
      expect(listed.json()).toMatchObject({
        data: {
          origin_limit: 20,
          configurations: [
            { environment: 'production', embed_id: null, origins: [] },
            { environment: 'sandbox', embed_id: null, origins: [] },
          ],
        },
      });

      const added = await add({
        environment,
        origin,
      });
      expect(added.statusCode).toBe(200);
      expect(added.headers['cache-control']).toBeUndefined();
      expect(added.json()).toMatchObject({
        data: {
          environment,
          embed_id: 'emb_01J00000000000000000000000',
          origins: [origin],
        },
      });

      const removed = await remove(
        `?environment=${environment}&origin=${encodeURIComponent(origin)}`,
      );
      expect(removed.statusCode).toBe(200);
      expect(removed.headers['cache-control']).toBeUndefined();
      expect(removed.json()).toMatchObject({
        data: { environment, origins: [] },
      });
    },
  );

  it.each([
    ['member', () => (admission.callerRole = 'member')],
    ['disabled membership', () => (admission.callerStatus = 'disabled')],
    ['non-member', () => (admission.callerMembershipExists = false)],
    [
      'suspended organization',
      () => (admission.organizationStatus = 'suspended'),
    ],
  ])('denies a %s with the same safe response', async (_label, arrange) => {
    arrange();
    const response = await get();
    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({
      error: { code: 'FORBIDDEN', request_id: REQUEST_ID },
    });
  });

  it.each([
    ['member', () => (admission.callerRole = 'member')],
    ['disabled membership', () => (admission.callerStatus = 'disabled')],
    ['non-member', () => (admission.callerMembershipExists = false)],
    [
      'suspended organization',
      () => (admission.organizationStatus = 'suspended'),
    ],
  ])('denies add and remove for a %s', async (_label, arrange) => {
    arrange();
    configs.authorized = false;
    const added = await add({
      environment: 'production',
      origin: 'https://app.example.com',
    });
    const removed = await remove(
      '?environment=production&origin=https%3A%2F%2Fapp.example.com',
    );
    expect(added.statusCode).toBe(403);
    expect(removed.statusCode).toBe(403);
  });

  it('denies writes when transaction authority no longer admits the caller', async () => {
    admission.callerRole = 'admin';
    configs.authorized = false;
    const response = await add({
      environment: 'sandbox',
      origin: 'https://app.example.com',
    });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({
      error: { code: 'FORBIDDEN', request_id: REQUEST_ID },
    });
  });

  it.each([
    ['foreign', 'org_other'],
    ['unknown', 'org_missing'],
  ])('denies a %s organization on all three routes', async (_label, id) => {
    admission.callerMembershipExists = false;
    const url = `/v1/organizations/${id}/writing-embed-origins`;
    const listed = await get(url);
    const added = await add(
      { environment: 'production', origin: 'https://app.example.com' },
      url,
    );
    const removed = await remove(
      '?environment=production&origin=https%3A%2F%2Fapp.example.com',
      url,
    );
    expect(listed.statusCode).toBe(403);
    expect(added.statusCode).toBe(403);
    expect(removed.statusCode).toBe(403);
  });

  it('refuses origin 21 with the existing collection limit error', async () => {
    configs.configurations.set('production', {
      embedId: 'emb_01J00000000000000000000000',
      organizationId: ORGANIZATION_ID,
      environment: 'production',
      origins: Array.from(
        { length: 20 },
        (_, index) => `https://s${index}.example.com`,
      ),
    });
    const response = await add({
      environment: 'production',
      origin: 'https://last.example.com',
    });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({
      error: { code: 'ORGANIZATION_CREATION_LIMIT_REACHED' },
    });
  });

  it('keeps duplicate adds and absent removals idempotent', async () => {
    const payload = {
      environment: 'production',
      origin: 'https://app.example.com',
    };
    await add(payload);
    const writes = configs.auditWrites;
    const duplicate = await add(payload);
    const absent = await remove(
      '?environment=production&origin=https%3A%2F%2Fmissing.example.com',
    );
    expect(duplicate.statusCode).toBe(200);
    expect(absent.statusCode).toBe(200);
    expect(configs.auditWrites).toBe(writes);
  });

  it.each([
    [{ environment: 'production' }],
    [{ environment: 'staging', origin: 'https://app.example.com' }],
    [{ environment: 'production', origin: 'https://*.example.com' }],
    [{ environment: 'production', origin: 'x'.repeat(2049) }],
    [
      {
        environment: 'production',
        origin: 'https://app.example.com;script-src',
      },
    ],
  ])('rejects invalid add bodies: %j', async (payload) => {
    const response = await add(payload);
    expect(response.statusCode).toBe(400);
  });

  it.each([
    '?environment=production',
    '?environment=staging&origin=https%3A%2F%2Fapp.example.com',
    '?environment=production&origin=',
    `?environment=production&origin=${'x'.repeat(2049)}`,
  ])('rejects invalid removal query %s', async (query) => {
    expect((await remove(query)).statusCode).toBe(400);
  });

  it('allows removing a stored origin rejected by the stricter add rule', async () => {
    configs.configurations.set('production', {
      embedId: 'emb_01J00000000000000000000000',
      organizationId: ORGANIZATION_ID,
      environment: 'production',
      origins: ['https://*.example.com'],
    });
    const response = await remove(
      '?environment=production&origin=https%3A%2F%2F*.example.com',
    );
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      data: { environment: 'production', origins: [] },
    });
  });
});
