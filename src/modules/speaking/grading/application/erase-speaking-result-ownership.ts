import type { SpeakingV2ResultOwnershipPort } from './speaking-v2-result-ownership.port';

export class EraseSpeakingResultOwnership {
  constructor(
    private readonly repository: Pick<
      SpeakingV2ResultOwnershipPort,
      'countByEndUser' | 'eraseByEndUser'
    >,
  ) {}

  async execute(
    input: {
      readonly organizationId: string;
      readonly endUserId: string;
    },
    limit: number,
  ): Promise<number> {
    return this.repository.eraseByEndUser(input, limit);
  }

  /** Ownership rows left for a later batch. */
  async countRemaining(input: {
    readonly organizationId: string;
    readonly endUserId: string;
  }): Promise<number> {
    return this.repository.countByEndUser(input);
  }
}
