import { PostgresUserAccountErasureRepository } from '@/modules/auth/shared/infrastructure/persistence/postgres-user-account-erasure.repository';
import { redactAccountAudit } from '@/modules/identity/audit/infrastructure/postgres-account-audit-redaction';
import {
  eraseAccountInvitations,
  findInvitationCredentials,
  lockInvitationRecipient,
} from '@/modules/identity/invitations/infrastructure/postgres-invitation-erasure';
import { testDatabaseUrl } from '../../shared/database';
import { createPostgresAuthClient } from '../postgres-auth.client';

const userAccountId = process.env['ERASURE_USER_ACCOUNT_ID'];

if (userAccountId === undefined)
  throw new Error('ERASURE_USER_ACCOUNT_ID is required');

describe('user account erasure crash worker', () => {
  it('claims the Avatar step and waits for the parent to terminate it', async () => {
    const client = createPostgresAuthClient(testDatabaseUrl());
    const repository = new PostgresUserAccountErasureRepository(
      client,
      async () => ({ status: 'already absent' }),
      {
        lockInvitationRecipient,
        findInvitationCredentials,
        redactAccountAudit,
        eraseAccountInvitations,
      },
    );

    await repository.beginWorkflow(userAccountId);
    const claim = await repository.claimStep(userAccountId, 'avatar');
    expect(claim.kind).toBe('claimed');
    if (claim.kind !== 'claimed')
      throw new Error('Avatar step was not claimed');
    process.stdout.write(`ERASURE_AVATAR_CLAIMED:${claim.claimToken}\n`);
    await new Promise<void>(() => undefined);
  }, 60_000);
});
