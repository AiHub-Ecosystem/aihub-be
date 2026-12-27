import type {
  EmailOutboxPort,
  QueueEmailDeliveryRequestInput,
} from '@/modules/auth/email-delivery/application/ports/email-outbox.port';
import { UNUSED_EMAIL_OUTBOX } from '@/modules/auth/testing/stubs/email-outbox.stub';
import { invalidateAllInvitations } from '@/modules/identity/invitations/infrastructure/postgres-invitation-credentials';
import { ScriptedPrisma } from '@/modules/persistence/testing/query-fake-client';
import {
  securityJournalWrites,
  withFailingSecurityJournal,
} from '../../../../../../test/support/security-journal';
import { PostgresUserAccountStatusRepository } from './postgres-user-account-status.repository';

const ACTOR_USERNAME = 'operator_alice';
const ACTOR_ID = 'usr_actor_01';
const TARGET_USER_ID = 'usr_target_01';
const TARGET_USERNAME = 'target_user';
const NOW = new Date('2026-11-08T12:00:00.000Z');
const REQUEST_ID = 'req_test_01';

describe('PostgresUserAccountStatusRepository', () => {
  describe('disableUserAccount', () => {
    it('refuses when actor is not an active account', async () => {
      const script = new ScriptedPrisma();
      script.inside = [
        [], // FIND_ACTIVE_ACTOR_SQL returns empty
      ];
      const repository = new PostgresUserAccountStatusRepository(
        script.client(),
        invalidateAllInvitations,
      );

      const result = await repository.disableUserAccount({
        user: TARGET_USERNAME,
        actorUsername: ACTOR_USERNAME,
        requestId: REQUEST_ID,
        occurredAt: NOW,
      });

      expect(result).toEqual({ kind: 'actor_invalid' });
      expect(script.statements).toHaveLength(1);
    });

    it('refuses when target user is not found', async () => {
      const script = new ScriptedPrisma();
      script.inside = [
        [{ id: ACTOR_ID }], // actor found
        [], // target user not found
      ];
      const repository = new PostgresUserAccountStatusRepository(
        script.client(),
        invalidateAllInvitations,
      );

      const result = await repository.disableUserAccount({
        user: 'unknown_user',
        actorUsername: ACTOR_USERNAME,
        requestId: REQUEST_ID,
        occurredAt: NOW,
      });

      expect(result).toEqual({ kind: 'user_not_found' });
      expect(script.statements).toHaveLength(2);
    });

    it('returns unchanged without modifying sessions when user is already disabled', async () => {
      const script = new ScriptedPrisma();
      script.inside = [
        [{ id: ACTOR_ID }],
        [{ id: TARGET_USER_ID, username: TARGET_USERNAME, status: 'disabled' }],
      ];
      const repository = new PostgresUserAccountStatusRepository(
        script.client(),
        invalidateAllInvitations,
      );

      const result = await repository.disableUserAccount({
        user: TARGET_USERNAME,
        actorUsername: ACTOR_USERNAME,
        requestId: REQUEST_ID,
        occurredAt: NOW,
      });

      expect(result).toEqual({
        kind: 'unchanged',
        userId: TARGET_USER_ID,
        username: TARGET_USERNAME,
      });
      // No mutation statements
      expect(script.statements).toHaveLength(2);
    });

    it('refuses a closed account, so closure cannot be undone through disable and restore', async () => {
      const script = new ScriptedPrisma();
      script.inside = [
        [{ id: ACTOR_ID }],
        [{ id: TARGET_USER_ID, username: TARGET_USERNAME, status: 'closed' }],
      ];
      const repository = new PostgresUserAccountStatusRepository(
        script.client(),
        invalidateAllInvitations,
      );

      const result = await repository.disableUserAccount({
        user: TARGET_USERNAME,
        actorUsername: ACTOR_USERNAME,
        requestId: REQUEST_ID,
        occurredAt: NOW,
      });

      expect(result).toEqual({
        kind: 'account_closed',
        userId: TARGET_USER_ID,
        username: TARGET_USERNAME,
      });
      expect(script.statements).toHaveLength(2);
    });

    it('disables user and revokes all sessions and tokens in one atomic transaction', async () => {
      const script = new ScriptedPrisma();
      script.inside = [
        [{ id: ACTOR_ID }],
        [{ id: TARGET_USER_ID, username: TARGET_USERNAME, status: 'active' }],
        { id: TARGET_USER_ID, status: 'disabled' }, // userAccount.update
        { count: 3 }, // refreshToken.updateMany
        { count: 2 }, // webSession.updateMany
        { count: 1 }, // emailVerificationToken.updateMany
        { count: 1 }, // passwordResetToken.updateMany
        { count: 4 }, // unused Verification Sign-ins
        { id: 'uasa_123' }, // userAccountStatusAudit.create
      ];
      const repository = new PostgresUserAccountStatusRepository(
        script.client(),
        invalidateAllInvitations,
      );

      const result = await repository.disableUserAccount({
        user: TARGET_USERNAME,
        actorUsername: ACTOR_USERNAME,
        requestId: REQUEST_ID,
        occurredAt: NOW,
      });

      expect(result).toEqual({
        kind: 'disabled',
        userId: TARGET_USER_ID,
        username: TARGET_USERNAME,
        revokedSessions: {
          refreshTokens: 3,
          webSessions: 2,
          verificationTokens: 1,
          passwordResetTokens: 1,
          verificationSignIns: 4,
        },
      });

      expect(script.opened).toBe(1);
      expect(
        script.statements.every(({ transaction }) => transaction === 1),
      ).toBe(true);

      const statementNames = script.statements.map((s) => s.name);
      expect(statementNames).toContain('userAccount.update');
      expect(statementNames).toContain('refreshToken.updateMany');
      expect(statementNames).toContain('webSession.updateMany');
      expect(statementNames).toContain('emailVerificationToken.updateMany');
      expect(statementNames).toContain('passwordResetToken.updateMany');
      expect(statementNames).toContain('userAccountStatusAudit.create');

      // Verify audit event properties
      const auditCreate = script.statements.find(
        (s) => s.name === 'userAccountStatusAudit.create',
      );
      expect(auditCreate).toBeDefined();
      if (auditCreate === undefined) throw new Error('auditCreate expected');
      const auditData = (
        auditCreate.args[0] as { data: Record<string, unknown> }
      ).data;
      expect(auditData['userAccountId']).toBe(TARGET_USER_ID);
      expect(auditData['actorUserAccountId']).toBe(ACTOR_ID);
      expect(auditData['action']).toBe('user_account.disabled');
      expect(auditData['actorSource']).toBe('self_declared_operator');
      expect(auditData['fromStatus']).toBe('active');
      expect(auditData['toStatus']).toBe('disabled');
      expect(auditData['requestId']).toBe(REQUEST_ID);
      expect(auditData['occurredAt']).toBe(NOW);

      // Verify email verification token consumed_reason is superseded
      const tokenUpdate = script.statements.find(
        (s) => s.name === 'emailVerificationToken.updateMany',
      );
      if (tokenUpdate === undefined) throw new Error('tokenUpdate expected');
      const tokenData = (
        tokenUpdate.args[0] as { data: Record<string, unknown> }
      ).data;
      expect(tokenData['consumedReason']).toBe('superseded');
      expect(script.statements).toContainEqual({
        name: 'emailVerificationToken.updateMany',
        transaction: 1,
        args: [
          {
            where: {
              userAccountId: TARGET_USER_ID,
              consumedReason: 'verified',
              browserBindingHash: { not: null },
              signedInAt: null,
            },
            data: { signedInAt: NOW },
          },
        ],
      });
      expect(securityJournalWrites(script)).toEqual([
        expect.objectContaining({
          act: 'user.disabled',
          organizationId: null,
          userAccountId: TARGET_USER_ID,
          state: {},
        }),
      ]);
    });
  });

  describe('restoreUserAccount', () => {
    it('refuses when actor is not an active account', async () => {
      const script = new ScriptedPrisma();
      script.inside = [[]];
      const repository = new PostgresUserAccountStatusRepository(
        script.client(),
        invalidateAllInvitations,
      );

      const result = await repository.restoreUserAccount({
        user: TARGET_USERNAME,
        actorUsername: ACTOR_USERNAME,
        requestId: REQUEST_ID,
        occurredAt: NOW,
      });

      expect(result).toEqual({ kind: 'actor_invalid' });
    });

    it('refuses when target user is not found', async () => {
      const script = new ScriptedPrisma();
      script.inside = [[{ id: ACTOR_ID }], []];
      const repository = new PostgresUserAccountStatusRepository(
        script.client(),
        invalidateAllInvitations,
      );

      const result = await repository.restoreUserAccount({
        user: 'unknown_user',
        actorUsername: ACTOR_USERNAME,
        requestId: REQUEST_ID,
        occurredAt: NOW,
      });

      expect(result).toEqual({ kind: 'user_not_found' });
    });

    it('returns unchanged when user is already active', async () => {
      const script = new ScriptedPrisma();
      script.inside = [
        [{ id: ACTOR_ID }],
        [{ id: TARGET_USER_ID, username: TARGET_USERNAME, status: 'active' }],
      ];
      const repository = new PostgresUserAccountStatusRepository(
        script.client(),
        invalidateAllInvitations,
      );

      const result = await repository.restoreUserAccount({
        user: TARGET_USERNAME,
        actorUsername: ACTOR_USERNAME,
        requestId: REQUEST_ID,
        occurredAt: NOW,
      });

      expect(result).toEqual({
        kind: 'unchanged',
        userId: TARGET_USER_ID,
        username: TARGET_USERNAME,
      });
      expect(script.statements).toHaveLength(2);
    });

    it.each(['closed', 'pending_verification'] as const)(
      'refuses a %s account without changing anything',
      async (status) => {
        const script = new ScriptedPrisma();
        script.inside = [
          [{ id: ACTOR_ID }],
          [{ id: TARGET_USER_ID, username: TARGET_USERNAME, status }],
        ];
        const repository = new PostgresUserAccountStatusRepository(
          script.client(),
          invalidateAllInvitations,
        );

        const result = await repository.restoreUserAccount({
          user: TARGET_USERNAME,
          actorUsername: ACTOR_USERNAME,
          requestId: REQUEST_ID,
          occurredAt: NOW,
        });

        expect(result).toEqual({
          kind: 'not_disabled',
          userId: TARGET_USER_ID,
          username: TARGET_USERNAME,
          status,
        });
        expect(script.statements).toHaveLength(2);
      },
    );

    it('refuses to restore a disabled account with no Email Verification Proof', async () => {
      const script = new ScriptedPrisma();
      script.inside = [
        [{ id: ACTOR_ID }],
        [
          {
            id: TARGET_USER_ID,
            username: TARGET_USERNAME,
            status: 'disabled',
            email_verified_at: null,
          },
        ],
      ];
      const repository = new PostgresUserAccountStatusRepository(
        script.client(),
        invalidateAllInvitations,
      );

      const result = await repository.restoreUserAccount({
        user: TARGET_USERNAME,
        actorUsername: ACTOR_USERNAME,
        requestId: REQUEST_ID,
        occurredAt: NOW,
      });

      expect(result).toEqual({
        kind: 'unverified',
        userId: TARGET_USER_ID,
        username: TARGET_USERNAME,
      });
      expect(script.statements).toHaveLength(2);
    });

    it('restores user to active without reviving any session, in one transaction', async () => {
      const script = new ScriptedPrisma();
      script.inside = [
        [{ id: ACTOR_ID }],
        [
          {
            id: TARGET_USER_ID,
            username: TARGET_USERNAME,
            status: 'disabled',
            email_verified_at: new Date('2026-01-01T00:00:00.000Z'),
          },
        ],
        { id: TARGET_USER_ID, status: 'active' }, // userAccount.update
        { count: 2 }, // unused Verification Sign-ins
        { id: 'uasa_456' }, // userAccountStatusAudit.create
      ];
      const repository = new PostgresUserAccountStatusRepository(
        script.client(),
        invalidateAllInvitations,
      );

      const result = await repository.restoreUserAccount({
        user: TARGET_USERNAME,
        actorUsername: ACTOR_USERNAME,
        requestId: REQUEST_ID,
        occurredAt: NOW,
      });

      expect(result).toEqual({
        kind: 'restored',
        userId: TARGET_USER_ID,
        username: TARGET_USERNAME,
        verificationSignIns: 2,
      });

      expect(script.opened).toBe(1);
      expect(
        script.statements.every(({ transaction }) => transaction === 1),
      ).toBe(true);

      const auditCreate = script.statements.find(
        (s) => s.name === 'userAccountStatusAudit.create',
      );
      if (auditCreate === undefined) throw new Error('auditCreate expected');
      const auditData = (
        auditCreate.args[0] as { data: Record<string, unknown> }
      ).data;
      expect(auditData['userAccountId']).toBe(TARGET_USER_ID);
      expect(auditData['actorUserAccountId']).toBe(ACTOR_ID);
      expect(auditData['action']).toBe('user_account.restored');
      expect(auditData['fromStatus']).toBe('disabled');
      expect(auditData['toStatus']).toBe('active');
      expect(securityJournalWrites(script)).toEqual([
        expect.objectContaining({
          act: 'user.restored',
          userAccountId: TARGET_USER_ID,
          state: {},
        }),
      ]);
    });
  });

  describe('reopenVerification', () => {
    const TOKEN = {
      id: 'evt_01J00000000000000000000001',
      hash: 'a'.repeat(64),
      raw: 'opaque-verification-token',
      expiresAt: new Date('2026-11-09T12:00:00.000Z'),
    };
    const RESEND_INPUT = {
      user: TARGET_USERNAME,
      actorUsername: ACTOR_USERNAME,
      requestId: REQUEST_ID,
      occurredAt: NOW,
      token: TOKEN,
      requiresPassword: false,
    };

    function repositoryOver(
      script: ScriptedPrisma,
    ): PostgresUserAccountStatusRepository {
      return new PostgresUserAccountStatusRepository(
        script.client(),
        invalidateAllInvitations,
      );
    }

    it('reopens a disabled account without proof to pending verification and queues one verification email', async () => {
      const script = new ScriptedPrisma();
      script.inside = [
        [{ id: ACTOR_ID }],
        [
          {
            id: TARGET_USER_ID,
            username: TARGET_USERNAME,
            status: 'disabled',
            email_verified_at: null,
          },
        ],
        { canonicalEmail: 'target@example.com' }, // authIdentity.findFirst
        { id: TARGET_USER_ID, status: 'pending_verification' }, // userAccount.update
        { count: 1 }, // emailVerificationToken.updateMany
        { id: TOKEN.id }, // emailVerificationToken.create
        { id: 'uasa_600' }, // userAccountStatusAudit.create
      ];
      const queued: QueueEmailDeliveryRequestInput[] = [];
      const emailOutbox: EmailOutboxPort = {
        ...UNUSED_EMAIL_OUTBOX,
        queue: async (_transaction, request) => {
          queued.push(request);
          return 'edr_queued';
        },
      };
      const repository = repositoryOver(script);

      const result = await repository.reopenVerification(
        RESEND_INPUT,
        emailOutbox,
      );

      expect(result).toEqual({
        kind: 'reopened',
        userId: TARGET_USER_ID,
        username: TARGET_USERNAME,
      });
      expect(script.opened).toBe(1);
      expect(
        script.statements.every(({ transaction }) => transaction === 1),
      ).toBe(true);

      const transition = script.statements.find(
        ({ name }) => name === 'userAccount.update',
      );
      if (transition === undefined) throw new Error('transition expected');
      expect(transition.args[0]).toMatchObject({
        where: { id: TARGET_USER_ID },
        data: { status: 'pending_verification' },
      });

      expect(queued).toHaveLength(1);
      expect(queued[0]).toMatchObject({
        kind: 'verification_email',
        payload: {
          email: 'target@example.com',
          token: TOKEN.raw,
          expiresAt: TOKEN.expiresAt.toISOString(),
        },
        credentialId: TOKEN.id,
      });

      const auditCreate = script.statements.find(
        (s) => s.name === 'userAccountStatusAudit.create',
      );
      if (auditCreate === undefined) throw new Error('auditCreate expected');
      const auditData = (
        auditCreate.args[0] as { data: Record<string, unknown> }
      ).data;
      expect(auditData['action']).toBe('user_account.verification_reopened');
      expect(auditData['fromStatus']).toBe('disabled');
      expect(auditData['toStatus']).toBe('pending_verification');
      expect(securityJournalWrites(script)).toEqual([
        expect.objectContaining({
          act: 'user.verification_reopened',
          userAccountId: TARGET_USER_ID,
          state: {},
        }),
      ]);
    });

    it('reports a missing password identity instead of a missing account', async () => {
      const script = new ScriptedPrisma();
      script.inside = [
        [{ id: ACTOR_ID }],
        [
          {
            id: TARGET_USER_ID,
            username: TARGET_USERNAME,
            status: 'disabled',
            email_verified_at: null,
          },
        ],
        null, // authIdentity.findFirst: no password identity
      ];
      const repository = repositoryOver(script);

      const result = await repository.reopenVerification(
        RESEND_INPUT,
        UNUSED_EMAIL_OUTBOX,
      );

      expect(result).toEqual({
        kind: 'identity_missing',
        userId: TARGET_USER_ID,
        username: TARGET_USERNAME,
      });
      expect(script.statements.map(({ name }) => name)).not.toContain(
        'userAccount.update',
      );
    });

    it('changes nothing when the recipient email budget refuses', async () => {
      const script = new ScriptedPrisma();
      script.inside = [
        [{ id: ACTOR_ID }],
        [
          {
            id: TARGET_USER_ID,
            username: TARGET_USERNAME,
            status: 'disabled',
            email_verified_at: null,
          },
        ],
        { canonicalEmail: 'target@example.com' },
      ];
      const emailOutbox: EmailOutboxPort = {
        ...UNUSED_EMAIL_OUTBOX,
        reserveAuthenticationEmailRecipient: async () => false,
      };
      const repository = repositoryOver(script);

      const result = await repository.reopenVerification(
        RESEND_INPUT,
        emailOutbox,
      );

      expect(result).toEqual({
        kind: 'email_suppressed',
        userId: TARGET_USER_ID,
        username: TARGET_USERNAME,
      });
      expect(script.statements.map(({ name }) => name)).not.toContain(
        'userAccount.update',
      );
    });

    it('refuses an account that already holds Email Verification Proof', async () => {
      const script = new ScriptedPrisma();
      script.inside = [
        [{ id: ACTOR_ID }],
        [
          {
            id: TARGET_USER_ID,
            username: TARGET_USERNAME,
            status: 'disabled',
            email_verified_at: new Date('2026-01-01T00:00:00.000Z'),
          },
        ],
      ];
      const repository = repositoryOver(script);

      const result = await repository.reopenVerification(
        RESEND_INPUT,
        UNUSED_EMAIL_OUTBOX,
      );

      expect(result).toEqual({
        kind: 'already_verified',
        userId: TARGET_USER_ID,
        username: TARGET_USERNAME,
      });
      expect(script.statements).toHaveLength(2);
    });

    it('refuses any other status', async () => {
      const script = new ScriptedPrisma();
      script.inside = [
        [{ id: ACTOR_ID }],
        [
          {
            id: TARGET_USER_ID,
            username: TARGET_USERNAME,
            status: 'closed',
            email_verified_at: null,
          },
        ],
      ];
      const repository = repositoryOver(script);

      const result = await repository.reopenVerification(
        RESEND_INPUT,
        UNUSED_EMAIL_OUTBOX,
      );

      expect(result).toEqual({
        kind: 'not_disabled',
        userId: TARGET_USER_ID,
        username: TARGET_USERNAME,
        status: 'closed',
      });
    });
  });

  describe('revokeAllRefreshSessions', () => {
    it('refuses when actor is not an active account', async () => {
      const script = new ScriptedPrisma();
      script.inside = [[]];
      const repository = new PostgresUserAccountStatusRepository(
        script.client(),
        invalidateAllInvitations,
      );

      const result = await repository.revokeAllRefreshSessions({
        actorUsername: ACTOR_USERNAME,
        requestId: REQUEST_ID,
        occurredAt: NOW,
      });

      expect(result).toEqual({ kind: 'actor_invalid' });
    });

    it('revokes all open refresh and web sessions across all accounts and creates global audit record', async () => {
      const script = new ScriptedPrisma();
      script.inside = [
        [{ id: ACTOR_ID }],
        [], // SET LOCAL lock_timeout
        [], // LOCK TABLE refresh_tokens
        { count: 42 }, // refreshToken.updateMany
        { count: 7 }, // webSession.updateMany
        { id: 'uasa_789' }, // userAccountStatusAudit.create
      ];
      const repository = new PostgresUserAccountStatusRepository(
        script.client(),
        invalidateAllInvitations,
      );

      const result = await repository.revokeAllRefreshSessions({
        actorUsername: ACTOR_USERNAME,
        requestId: REQUEST_ID,
        occurredAt: NOW,
      });

      expect(result).toEqual({
        kind: 'revoked',
        revokedCount: 42,
        webSessionCount: 7,
      });

      expect(script.opened).toBe(1);
      const auditCreate = script.statements.find(
        (s) => s.name === 'userAccountStatusAudit.create',
      );
      if (auditCreate === undefined) throw new Error('auditCreate expected');
      const auditData = (
        auditCreate.args[0] as { data: Record<string, unknown> }
      ).data;
      expect(auditData['userAccountId']).toBeNull();
      expect(auditData['actorUserAccountId']).toBe(ACTOR_ID);
      expect(auditData['action']).toBe('refresh_session.revoked_all');
    });
  });

  describe('invalidateAllOneTimeTokens', () => {
    it('refuses when actor is not an active account', async () => {
      const script = new ScriptedPrisma();
      script.inside = [[]];
      const repository = new PostgresUserAccountStatusRepository(
        script.client(),
        invalidateAllInvitations,
      );

      const result = await repository.invalidateAllOneTimeTokens({
        actorUsername: ACTOR_USERNAME,
        requestId: REQUEST_ID,
        occurredAt: NOW,
      });

      expect(result).toEqual({ kind: 'actor_invalid' });
      expect(script.statements).toHaveLength(1);
    });

    it('consumes every outstanding password-reset, verification and invitation token', async () => {
      const script = new ScriptedPrisma();
      script.inside = [
        [{ id: ACTOR_ID }],
        { count: 3 }, // passwordResetToken.updateMany
        { count: 5 }, // emailVerificationToken.updateMany
        { count: 2 }, // organizationInvitation.updateMany
        { id: 'uasa_790' }, // userAccountStatusAudit.create
      ];
      const repository = new PostgresUserAccountStatusRepository(
        script.client(),
        invalidateAllInvitations,
      );

      const result = await repository.invalidateAllOneTimeTokens({
        actorUsername: ACTOR_USERNAME,
        requestId: REQUEST_ID,
        occurredAt: NOW,
      });

      expect(result).toEqual({
        kind: 'invalidated',
        passwordResetTokens: 3,
        verificationTokens: 5,
        invitations: 2,
      });
      expect(script.statements).toContainEqual({
        name: 'organizationInvitation.updateMany',
        args: [{ where: { consumedAt: null }, data: { consumedAt: NOW } }],
        transaction: 1,
      });
      expect(script.statements.at(-1)).toMatchObject({
        name: 'userAccountStatusAudit.create',
        args: [
          {
            data: {
              userAccountId: null,
              actorUserAccountId: ACTOR_ID,
              action: 'one_time_token.invalidated_all',
            },
          },
        ],
      });
    });
  });

  describe('Security journal failures', () => {
    function failingRepository(script: ScriptedPrisma) {
      return new PostgresUserAccountStatusRepository(
        withFailingSecurityJournal(script),
        invalidateAllInvitations,
      );
    }

    it('fails disable when the journal insert fails', async () => {
      const script = new ScriptedPrisma();
      script.inside = [
        [{ id: ACTOR_ID }],
        [{ id: TARGET_USER_ID, username: TARGET_USERNAME, status: 'active' }],
        { id: TARGET_USER_ID, status: 'disabled' },
        { count: 0 },
        { count: 0 },
        { count: 0 },
        { count: 0 },
        { count: 0 },
        { id: 'uasa_1' },
      ];

      await expect(
        failingRepository(script).disableUserAccount({
          user: TARGET_USERNAME,
          actorUsername: ACTOR_USERNAME,
          requestId: REQUEST_ID,
          occurredAt: NOW,
        }),
      ).rejects.toThrow('journal unavailable');
    });

    it('fails restore when the journal insert fails', async () => {
      const script = new ScriptedPrisma();
      script.inside = [
        [{ id: ACTOR_ID }],
        [
          {
            id: TARGET_USER_ID,
            username: TARGET_USERNAME,
            status: 'disabled',
            email_verified_at: new Date('2026-01-01T00:00:00.000Z'),
          },
        ],
        { id: TARGET_USER_ID, status: 'active' },
        { count: 0 },
        { id: 'uasa_1' },
      ];

      await expect(
        failingRepository(script).restoreUserAccount({
          user: TARGET_USERNAME,
          actorUsername: ACTOR_USERNAME,
          requestId: REQUEST_ID,
          occurredAt: NOW,
        }),
      ).rejects.toThrow('journal unavailable');
    });

    it('fails verification reopening when the journal insert fails', async () => {
      const script = new ScriptedPrisma();
      script.inside = [
        [{ id: ACTOR_ID }],
        [
          {
            id: TARGET_USER_ID,
            username: TARGET_USERNAME,
            status: 'disabled',
            email_verified_at: null,
          },
        ],
        { canonicalEmail: 'target@example.com' },
        { id: TARGET_USER_ID, status: 'pending_verification' },
        { count: 1 },
        { id: 'evt_01J00000000000000000000001' },
        { id: 'uasa_600' },
      ];
      const emailOutbox: EmailOutboxPort = {
        ...UNUSED_EMAIL_OUTBOX,
        queue: async () => 'edr_queued',
      };

      await expect(
        failingRepository(script).reopenVerification(
          {
            user: TARGET_USERNAME,
            actorUsername: ACTOR_USERNAME,
            requestId: REQUEST_ID,
            occurredAt: NOW,
            token: {
              id: 'evt_01J00000000000000000000001',
              hash: 'a'.repeat(64),
              raw: 'opaque-verification-token',
              expiresAt: new Date('2026-11-09T12:00:00.000Z'),
            },
            requiresPassword: false,
          },
          emailOutbox,
        ),
      ).rejects.toThrow('journal unavailable');
    });
  });
});
