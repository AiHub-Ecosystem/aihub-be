import type { DispatchAttemptRecordPort } from '@/modules/metering/usage-recording/application/ports/dispatch-attempt-record.port';

export const noOpDispatchAttemptRecord: DispatchAttemptRecordPort = {
  beginAttempt: async () => 'test-dispatch-attempt',
  recordOutcome: async () => undefined,
};
