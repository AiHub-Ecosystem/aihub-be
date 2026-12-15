import type { SpeakingV2ResultOwnershipPort } from './speaking-v2-result-ownership.port';

export class EraseSpeakingResultOwnership {
  constructor(
    private readonly repository: Pick<
      SpeakingV2ResultOwnershipPort,
      'eraseByEndUser'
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
}
