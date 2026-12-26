export type SpeakingV2ResultKind = 'response' | 'part' | 'test';

export interface SpeakingV2ResultOwner {
  readonly organizationId: string;
  readonly environment: AihubEnvironment;
  readonly endUserId: string;
}

export interface SpeakingV2ResultOwnershipPort {
  eraseByEndUser(
    input: {
      readonly organizationId: string;
      readonly endUserId: string;
    },
    limit: number,
  ): Promise<number>;
  /** Ownership rows the subject still has in this database. */
  countByEndUser(input: {
    readonly organizationId: string;
    readonly endUserId: string;
  }): Promise<number>;
  record(
    owner: SpeakingV2ResultOwner,
    kind: SpeakingV2ResultKind,
    id: string,
  ): Promise<void>;
  findOwnedIds(
    owner: SpeakingV2ResultOwner,
    kind: SpeakingV2ResultKind,
    ids: readonly string[],
  ): Promise<readonly string[]>;
}

export const SPEAKING_V2_RESULT_OWNERSHIP = Symbol(
  'SPEAKING_V2_RESULT_OWNERSHIP',
);
import type { AihubEnvironment } from '@/common/request-context/aihub-environment';
