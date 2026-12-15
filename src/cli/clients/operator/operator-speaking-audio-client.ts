import {
  type SpeakingAudioErasureRepositoryPort,
  type SpeakingAudioUploadRepositoryPort,
  createOperatorSpeakingAudioErasureRepository,
  createOperatorSpeakingAudioUploadRepository,
} from '@/modules/speaking/public/speaking-audio-upload-sweep';

import { operatorPostgresApplicationName } from './operator-postgres-application-name';

export async function createOperatorSpeakingAudioClient(
  databaseUrl: string,
): Promise<
  SpeakingAudioUploadRepositoryPort &
    SpeakingAudioErasureRepositoryPort & { close(): Promise<void> }
> {
  const { createOperatorPrismaClient } = await import(
    '@/modules/persistence/infrastructure/prisma-client'
  );
  const holder = createOperatorPrismaClient(
    'runtime',
    databaseUrl,
    operatorPostgresApplicationName('runtime'),
  );
  return Object.assign(
    createOperatorSpeakingAudioUploadRepository(holder.prisma),
    createOperatorSpeakingAudioErasureRepository(holder.prisma),
    { close: async () => holder.close() },
  );
}
