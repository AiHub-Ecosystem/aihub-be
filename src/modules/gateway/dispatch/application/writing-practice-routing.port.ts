export const WRITING_PRACTICE_ROUTING = Symbol('WRITING_PRACTICE_ROUTING');

export interface WritingPracticeAssignmentKey {
  readonly sessionKey: string;
  readonly organizationId: string;
  readonly endUserId: string;
}

export interface WritingPracticeRoutingPort {
  resolve(
    key: WritingPracticeAssignmentKey,
    selectDev: (paused: boolean) => boolean,
  ): Promise<boolean>;
  admitDevAttempt(): Promise<string | null>;
  finishDevAttempt(attemptId: string): Promise<void>;
  /** Upstreams used by the subject, one value per recorded assignment. */
  listSubjectUpstreams(key: {
    readonly organizationId: string;
    readonly endUserId: string;
  }): Promise<readonly boolean[]>;
  /** Removes at most `limit` assignments of the subject. */
  eraseSubjectAssignments(
    key: { readonly organizationId: string; readonly endUserId: string },
    limit: number,
  ): Promise<number>;
}
