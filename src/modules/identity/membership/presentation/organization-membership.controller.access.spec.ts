import { OPERATION_CATALOG } from '@/catalog/operations/operation-catalog';
import { AppError } from '@/common/errors/app-error';
import { encodeCursor } from '@/modules/identity/shared/presentation/pagination/cursor-codec';
import {
  ORGANIZATION_ROSTER_PATH,
  OrganizationMembershipHarness,
  roster,
  rosterBody,
} from '../../../../../test/support/identity/organization-membership.controller.spec-support';
import { rosterCursorScope } from './organization-roster-query';

describe('Organization membership HTTP flow', () => {
  const harness = new OrganizationMembershipHarness();

  beforeAll(() => harness.init());

  afterAll(() => harness.close());

  beforeEach(() => harness.reset());
  it.each<readonly [string, 'PUT' | 'DELETE', string]>([
    ['a management route', 'PUT', ORGANIZATION_ROSTER_PATH],
    ['a graded route', 'DELETE', OPERATION_CATALOG['writing.task1.grade'].path],
  ])(
    'answers 404 NOT_FOUND, with no Allow header, to a wrong method on %s',
    async (_kind, method, url) => {
      const response = await harness.app.inject({
        method,
        url,
        headers: { authorization: 'Bearer valid.token.value' },
      });

      expect(response.statusCode).toBe(404);
      expect(response.json<unknown>()).toMatchObject({
        error: { code: 'NOT_FOUND', message: 'Resource not found' },
      });
      expect(response.headers.allow).toBeUndefined();
    },
  );

  it('requires the User Access JWT and emits the Bearer challenge', async () => {
    const response = await harness.rosterRequest({});

    expect(response.statusCode).toBe(401);
    expect(response.headers['www-authenticate']).toBe('Bearer');
    expect(harness.membership.listRoster.mock.calls).toHaveLength(0);
  });

  it('rejects a malformed Bearer token before reading memberships', async () => {
    const response = await harness.rosterRequest({
      authorization: 'Bearer malformed-token',
    });

    expect(response.statusCode).toBe(401);
    expect(response.headers['www-authenticate']).toBe('Bearer');
    expect(harness.membership.listRoster.mock.calls).toHaveLength(0);
  });

  it('rejects alternate query token sources even with a valid Bearer token', async () => {
    const response = await harness.rosterRequest(
      { authorization: 'Bearer valid.token.value' },
      `${ORGANIZATION_ROSTER_PATH}?access_token=alternate`,
    );

    expect(response.statusCode).toBe(401);
    expect(response.headers['www-authenticate']).toBe('Bearer');
    expect(harness.membership.listRoster.mock.calls).toHaveLength(0);
  });

  it('rejects client-supplied tenant and user selectors', async () => {
    const response = await harness.rosterRequest(
      { authorization: 'Bearer valid.token.value' },
      `${ORGANIZATION_ROSTER_PATH}?organization_id=org_other&user_id=usr_other`,
    );

    expect(response.statusCode).toBe(400);
    expect(harness.membership.listRoster.mock.calls).toHaveLength(0);
  });

  it('reads the first page at the default size of 100 Organizations', async () => {
    await harness.rosterRequest();

    const call = harness.membership.listRoster.mock.calls[0]?.[0];
    expect(call?.limit).toBe(100);
    expect(call?.after).toBeUndefined();
  });

  it('turns the next Organization into an opaque cursor that resumes after it', async () => {
    harness.membership.listRoster.mockResolvedValue({
      organizations: roster,
      next: 'org_suspended',
    });

    const first = rosterBody(await harness.rosterRequest());
    const cursor = first.data.next_cursor;
    expect(typeof cursor).toBe('string');
    expect(cursor).not.toContain('org_suspended');

    harness.membership.listRoster.mockResolvedValue({ organizations: [] });
    const second = await harness.rosterRequest(
      { authorization: 'Bearer valid.token.value' },
      `${ORGANIZATION_ROSTER_PATH}?limit=1&cursor=${String(cursor)}`,
    );

    expect(second.statusCode).toBe(200);
    expect(harness.membership.listRoster.mock.calls[1]?.[0]).toMatchObject({
      limit: 1,
      after: 'org_suspended',
    });
  });

  it.each(['0', '101', '-1', 'ten', '1.5'])(
    'rejects limit=%s rather than clamping it',
    async (limit) => {
      const response = await harness.rosterRequest(
        { authorization: 'Bearer valid.token.value' },
        `${ORGANIZATION_ROSTER_PATH}?limit=${limit}`,
      );

      expect(response.statusCode).toBe(400);
      expect(response.json<unknown>()).toMatchObject({
        error: { code: 'INVALID_REQUEST' },
      });
      expect(harness.membership.listRoster.mock.calls).toHaveLength(0);
    },
  );

  it.each(['', 'not-a-cursor', '!!!'])(
    'rejects the malformed cursor %p',
    async (cursor) => {
      const response = await harness.rosterRequest(
        { authorization: 'Bearer valid.token.value' },
        `${ORGANIZATION_ROSTER_PATH}?cursor=${cursor}`,
      );

      expect(response.statusCode).toBe(400);
      expect(harness.membership.listRoster.mock.calls).toHaveLength(0);
    },
  );

  it('rejects a cursor minted for another caller', async () => {
    const foreign = encodeCursor(
      { organizationId: 'org_acme' },
      rosterCursorScope('usr_someone_else'),
    );

    const response = await harness.rosterRequest(
      { authorization: 'Bearer valid.token.value' },
      `${ORGANIZATION_ROSTER_PATH}?cursor=${foreign}`,
    );

    expect(response.statusCode).toBe(400);
    expect(harness.membership.listRoster.mock.calls).toHaveLength(0);
  });

  it('fails closed when the membership store is unavailable', async () => {
    harness.membership.listRoster.mockRejectedValue(
      new AppError({
        code: 'INTERNAL_ERROR',
        message: 'Identity store is unavailable',
        retryable: false,
      }),
    );

    const response = await harness.rosterRequest();

    expect(response.statusCode).toBe(500);
    expect(response.json<unknown>()).toMatchObject({
      error: { code: 'INTERNAL_ERROR' },
    });
    expect(response.payload).not.toContain('Acme');
  });

  it('rejects a disabled User Account before reading memberships', async () => {
    harness.accountStatus = 'disabled';

    const response = await harness.rosterRequest();

    expect(response.statusCode).toBe(401);
    expect(response.json<unknown>()).toMatchObject({
      error: { code: 'AUTH_USER_ACCESS_TOKEN_INVALID' },
    });
    expect(harness.membership.listRoster.mock.calls).toHaveLength(0);
  });

  it('rejects a disabled User Account before membership mutation', async () => {
    harness.accountStatus = 'disabled';

    const response = await harness.mutationRequest('DELETE');

    expect(response.statusCode).toBe(401);
    expect(response.json<unknown>()).toMatchObject({
      error: { code: 'AUTH_USER_ACCESS_TOKEN_INVALID' },
    });
    expect(harness.mutation.disable.mock.calls).toHaveLength(0);
  });
});
