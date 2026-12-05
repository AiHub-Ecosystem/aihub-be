import type { DispatchAttemptRecordPort } from '@/modules/metering/usage-recording/application/dispatch-attempt-record.port';

export const noOpDispatchAttemptRecord: DispatchAttemptRecordPort = {
  beginAttempt: async () => 'test-dispatch-attempt',
  recordOutcome: async () => undefined,
};
