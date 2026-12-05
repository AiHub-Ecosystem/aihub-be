import type { MeteringEvidence } from '@/modules/metering/usage-recording/application/metering-evidence';

declare module 'fastify' {
  interface FastifyRequest {
    aihubMetering?: MeteringEvidence;
  }
}

export {
  getMeteringEvidence,
  openMeteringEvidence,
  addMeteringEvidence,
} from '@/modules/metering/usage-recording/application/metering-evidence';
