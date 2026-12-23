import type { WritingPracticeRoutingPort } from '@/modules/gateway/dispatch/application/writing-practice-routing.port';

export function fakeWritingPracticeRouting(): WritingPracticeRoutingPort & {
  paused: boolean;
  readonly assignments: Map<string, boolean>;
} {
  const assignments = new Map<string, boolean>();
  return {
    paused: false,
    assignments,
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
    listSubjectUpstreams({ limit }) {
      const values = [...assignments.values()];
      return Promise.resolve({
        upstreams: values.slice(0, limit),
        truncated: values.length > limit,
      });
    },
    eraseSubjectAssignments(_key, limit) {
      const erased = Math.min(limit, assignments.size);
      for (const key of [...assignments.keys()].slice(0, limit)) {
        assignments.delete(key);
      }
      return Promise.resolve(erased);
    },
    countSubjectAssignments() {
      return Promise.resolve(assignments.size);
    },
  };
}
