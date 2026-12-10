import { type SaveOrganizationIdentityConfigInput } from '@/modules/identity/organization-identity-configuration/application/organization-identity-config-repository.port';
import {
  OrganizationIdentityConfigHarness,
  expectError,
  expectErrorCode,
} from '../../../../../test/support/identity/organization-identity-config.controller.spec-support';

describe('Organization identity configuration HTTP flow', () => {
  const harness = new OrganizationIdentityConfigHarness();

  beforeAll(() => harness.init());

  afterAll(() => harness.close());

  beforeEach(() => harness.reset());
  describe('preconditions on the owner write (ADR-0132)', () => {
    const OWNER_HEADERS = { authorization: 'Bearer valid.token.value' };
    const BODY = {
      issuer: 'https://acme.edu',
      jwks_url: 'https://acme.edu/jwks.json',
    };

    function lastSaveInput(): SaveOrganizationIdentityConfigInput {
      const input = harness.configs.saveForOwner.mock.calls.at(-1)?.[0];
      if (input === undefined) {
        throw new Error('saveForOwner was not called');
      }
      return input;
    }

    it('returns the revision as a strong ETag on a read', async () => {
      const response = await harness.read();

      expect(response.statusCode).toBe(200);
      expect(response.headers.etag).toBe('"3"');
    });

    it('sends no ETag when nothing is configured', async () => {
      harness.result = null;

      const response = await harness.read();

      expect(response.statusCode).toBe(200);
      expect(response.headers.etag).toBeUndefined();
    });

    it('returns the new revision as the ETag of a write', async () => {
      const response = await harness.set(BODY);

      expect(response.statusCode).toBe(200);
      expect(response.headers.etag).toBe('"4"');
    });

    it('keeps a write without a precondition unconditional', async () => {
      await harness.set(BODY);

      expect(lastSaveInput()).not.toHaveProperty('precondition');
    });

    it('passes If-Match to the write as the revision it was based on', async () => {
      const response = await harness.set(BODY, {
        ...OWNER_HEADERS,
        'if-match': '"3"',
      });

      expect(response.statusCode).toBe(200);
      expect(lastSaveInput().precondition).toEqual({
        kind: 'revision',
        revision: '3',
      });
    });

    it('passes If-None-Match: * to the write as create-only', async () => {
      await harness.set(BODY, { ...OWNER_HEADERS, 'if-none-match': '*' });

      expect(lastSaveInput().precondition).toEqual({ kind: 'absent' });
    });

    it('answers 412 PRECONDITION_FAILED for a stale revision and leaves the JWKS cache alone', async () => {
      harness.refusePrecondition = true;

      const response = await harness.set(BODY, {
        ...OWNER_HEADERS,
        'if-match': '"2"',
      });

      expect(response.statusCode).toBe(412);
      expectError(response, {
        code: 'PRECONDITION_FAILED',
        retryable: false,
      });
      expect(harness.purgeJwks).not.toHaveBeenCalled();
      expect(response.headers.etag).toBeUndefined();
    });

    it.each([
      ['if-match', '3'],
      ['if-match', 'W/"3"'],
      ['if-match', '*'],
      ['if-none-match', '"3"'],
    ])(
      'answers 400 INVALID_REQUEST for %s: %s before it writes',
      async (name, value) => {
        const response = await harness.set(BODY, {
          ...OWNER_HEADERS,
          [name]: value,
        });

        expect(response.statusCode).toBe(400);
        expectErrorCode(response, 'INVALID_REQUEST');
        expect(harness.configs.saveForOwner.mock.calls).toHaveLength(0);
      },
    );

    it('answers 400 when both preconditions are sent', async () => {
      const response = await harness.set(BODY, {
        ...OWNER_HEADERS,
        'if-match': '"3"',
        'if-none-match': '*',
      });

      expect(response.statusCode).toBe(400);
      expect(harness.configs.saveForOwner.mock.calls).toHaveLength(0);
    });

    it('does not let a stale revision tell a non-owner anything', async () => {
      harness.admission.callerRole = 'admin';
      harness.refusePrecondition = true;

      const response = await harness.set(BODY, {
        ...OWNER_HEADERS,
        'if-match': '"1"',
      });

      expect(response.statusCode).toBe(403);
      expect(harness.configs.saveForOwner.mock.calls).toHaveLength(0);
    });
  });
});
