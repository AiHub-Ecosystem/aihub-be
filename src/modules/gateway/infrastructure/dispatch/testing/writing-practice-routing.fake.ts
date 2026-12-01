import type { WritingPracticeRoutingPort } from '@/modules/gateway/application/dispatch/writing-practice-routing.port';

export function fakeWritingPracticeRouting(): WritingPracticeRoutingPort & {
  paused: boolean;
} {
  const assignments = new Map<string, boolean>();
  return {
    paused: false,
    resolve({ sessionKey }, selectDev) {
      const useDev = assignments.get(sessionKey) ?? selectDev(this.paused);
      assignments.set(sessionKey, useDev);
      return Promise.resolve(useDev);
    },
    admitDevAttempt() {
      return Promise.resolve(this.paused ? null : 'fixture-attempt');
    },
    finishDevAttempt() {
      return Promise.resolve();
    },
  };
}
