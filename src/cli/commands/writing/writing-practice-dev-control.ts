import { setTimeout } from 'node:timers/promises';

import { operatorPostgresApplicationName } from '@/cli/clients/operator/operator-postgres-application-name';
import { internalError } from '@/common/errors/app-error';
import { createOperatorPrismaClient } from '@/modules/persistence/infrastructure/prisma-client';

const DRAIN_TIMEOUT_MS = 55_000;
const DRAIN_POLL_MS = 250;

export async function runWritingPracticeDevControlCommand(input: {
  readonly databaseUrl: string;
  readonly pause: boolean;
}): Promise<void> {
  const client = createOperatorPrismaClient(
    'runtime',
    input.databaseUrl,
    operatorPostgresApplicationName('runtime'),
  );
  try {
    await client.prisma.writingPracticeDevControl.update({
      where: { id: 1n },
      data: { paused: input.pause },
    });
    if (!input.pause) return;

    const deadline = performance.now() + DRAIN_TIMEOUT_MS;
    do {
      const [control] = await client.prisma.$queryRaw<
        { paused: boolean; drained: boolean }[]
      >`
        SELECT paused,
          NOT EXISTS (SELECT 1 FROM writing_practice_dev_attempts) AS drained
        FROM writing_practice_dev_control WHERE id = 1
      `;
      if (control?.paused !== true) {
        throw internalError('Writing Dev pause is no longer in effect');
      }
      if (control.drained) return;
      await setTimeout(DRAIN_POLL_MS);
    } while (performance.now() < deadline);

    throw internalError(
      'Writing Dev is paused, but admitted attempts have not settled',
    );
  } finally {
    await client.close();
  }
}
