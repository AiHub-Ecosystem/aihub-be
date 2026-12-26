import { Global, Module } from '@nestjs/common';

import { FIND_INVITATION_CREDENTIAL } from '@/modules/auth/email-delivery/application/ports/email-credential-actionability.port';
import { findInvitationCredential } from './infrastructure/postgres-invitation-credentials';

// Identity already imports Auth. Publish only the lookup without a reverse import.
@Global()
@Module({
  providers: [
    { provide: FIND_INVITATION_CREDENTIAL, useValue: findInvitationCredential },
  ],
  exports: [FIND_INVITATION_CREDENTIAL],
})
export class InvitationCredentialsModule {}
