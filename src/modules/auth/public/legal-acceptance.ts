import { AppError } from '@/common/errors/app-error';

export const LEGAL_DOCUMENT_VERSION_PATTERN = '^[A-Za-z0-9._-]{1,64}$';

export interface LegalDocumentVersions {
  readonly termsOfService: string;
  readonly privacyPolicy: string;
}

export interface LegalAcceptanceStatus {
  readonly accepted: {
    readonly termsOfService: string | null;
    readonly privacyPolicy: string | null;
  };
  readonly requiresAcceptance: boolean;
}

export function legalAcceptanceRequiredError(): AppError {
  return new AppError({
    code: 'LEGAL_ACCEPTANCE_REQUIRED',
    message: 'Legal document version is not current',
    retryable: false,
  });
}

export type LegalAcceptanceInsert =
  | {
      readonly scope: 'account';
      readonly userAccountId: string;
      readonly documentKind: 'terms_of_service' | 'privacy_policy';
      readonly documentVersion: string;
      readonly acceptedAt: Date;
    }
  | {
      readonly scope: 'organization';
      readonly userAccountId: string;
      readonly organizationId: string;
      readonly documentKind: 'terms_of_service';
      readonly documentVersion: string;
      readonly acceptedAt: Date;
    };

export type LegalAcceptanceInsertData = LegalAcceptanceInsert & {
  readonly id: string;
};

export interface LegalAcceptanceTransaction {
  readonly orm: {
    readonly public: {
      readonly LegalAcceptance: {
        create(
          input: LegalAcceptanceInsertData,
        ): Promise<{ readonly id: string }>;
      };
    };
  };
}

export async function insertLegalAcceptance(
  transaction: LegalAcceptanceTransaction,
  input: LegalAcceptanceInsertData,
): Promise<void> {
  await transaction.orm.public.LegalAcceptance.create(input);
}
