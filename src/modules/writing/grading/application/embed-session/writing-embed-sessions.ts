import { AppError, internalError } from '@/common/errors/app-error';
import { invalidRequest } from '@/common/errors/invalid-request';
import { isRecord } from '@/common/is-record';
import { opaqueTokenIssuer } from '@/common/security/opaque-token-issuer';
import { PUBLIC_API_SERVERS } from '@/config/runtime-configuration';
import type {
  PracticeAttemptResponseData,
  SubmitPracticeAttemptRequest,
} from '@/contracts/writing/v2/exercises';
import type {
  WritingEmbedAttemptResponseData,
  WritingEmbedAttemptSummary,
  WritingEmbedLearnerViewEnvelope,
} from '@/contracts/writing/v2/writing-embed-session';
import type {
  WritingEmbedSession,
  WritingEmbedSessionRepositoryPort,
} from '@/modules/writing/grading/application/embed-session/writing-embed-session.port';
import { type WritingEmbedConfigRepositoryPort } from '@/modules/writing/grading/application/writing-embed-config.port';
import type { WritingPracticeAttemptRecorder } from '@/modules/writing/grading/application/writing-practice-attempt-recorder';
import type { WritingPracticeAttemptRepositoryPort } from '@/modules/writing/grading/application/writing-practice-attempt.port';
import type { WritingPracticeExerciseSnapshot } from '@/modules/writing/grading/application/writing-practice-exercise.port';
import type { WritingPracticeExerciseSnapshots } from '@/modules/writing/grading/application/writing-practice-exercise.service';
import { isWritingEmbedEnvironment } from '@/modules/writing/grading/domain/writing-embed-config';
import type { WritingPracticeExerciseOwner } from '@/modules/writing/grading/domain/writing-practice-exercise';

const FOUR_HOURS = 4 * 60 * 60 * 1000;
const issuer = opaqueTokenIssuer('wes_', FOUR_HOURS);

export interface WritingEmbedSessionRuntime {
  readonly enabled: boolean;
}

export interface WritingEmbedSessionTarget {
  readonly embedId: string;
  readonly parentOrigin: string;
}

export interface WritingEmbedSessionCreated {
  readonly iframe_url: string;
  readonly exercise_id: string;
  readonly expires_at: string;
}

export class WritingEmbedSessions {
  constructor(
    private readonly configs: WritingEmbedConfigRepositoryPort,
    private readonly snapshots: WritingPracticeExerciseSnapshots,
    private readonly sessions: WritingEmbedSessionRepositoryPort,
    private readonly attempts: WritingPracticeAttemptRepositoryPort,
    private readonly runtime: WritingEmbedSessionRuntime,
    private readonly attemptRecorder: WritingPracticeAttemptRecorder,
  ) {}

  async create(input: {
    readonly owner: WritingPracticeExerciseOwner;
    readonly apiKeyHash: string;
    readonly exerciseId: string;
    readonly parentOrigin?: string;
  }): Promise<WritingEmbedSessionCreated> {
    this.requireEnabled();
    await this.snapshots.getForPractice(input.owner, input.exerciseId);
    const target = await this.prepareCreate(input.owner, input.parentOrigin);
    return await this.issueSession({
      owner: input.owner,
      apiKeyHash: input.apiKeyHash,
      exerciseId: input.exerciseId,
      target,
    });
  }

  async prepareCreate(
    owner: WritingPracticeExerciseOwner,
    parentOrigin?: string,
  ): Promise<WritingEmbedSessionTarget> {
    this.requireEnabled();
    const environment = owner.environment;
    const config = isWritingEmbedEnvironment(environment)
      ? await this.configs.findConfig(owner.organizationId, environment)
      : undefined;
    const parent =
      parentOrigin ??
      (config?.origins.length === 1 ? config.origins[0] : undefined);
    if (
      config === undefined ||
      parent === undefined ||
      !config.origins.includes(parent)
    ) {
      throw invalidRequest(
        undefined,
        { parent_origin: 'must name a registered Writing embed origin' },
        'writing-embed-parent-origin',
      );
    }
    return { embedId: config.embedId, parentOrigin: parent };
  }

  async issueForExercise(input: {
    readonly owner: WritingPracticeExerciseOwner;
    readonly apiKeyHash: string;
    readonly exerciseId: string;
    readonly target: WritingEmbedSessionTarget;
  }): Promise<WritingEmbedSessionCreated> {
    return await this.issueSession({
      owner: input.owner,
      apiKeyHash: input.apiKeyHash,
      exerciseId: input.exerciseId,
      target: input.target,
    });
  }

  private async issueSession(input: {
    readonly owner: WritingPracticeExerciseOwner;
    readonly apiKeyHash: string;
    readonly exerciseId: string;
    readonly target: WritingEmbedSessionTarget;
  }): Promise<WritingEmbedSessionCreated> {
    const issued = issuer.issue(new Date());
    await this.sessions.insert({
      ...input.owner,
      tokenHash: issued.hash,
      apiKeyHash: input.apiKeyHash,
      exerciseId: input.exerciseId,
      embedId: input.target.embedId,
      parentOrigin: input.target.parentOrigin,
      expiresAt: issued.expiresAt,
    });
    const host = PUBLIC_API_SERVERS.find(
      (server) => server.environment === input.owner.environment,
    )?.hostname;
    if (host === undefined)
      throw internalError(
        'Writing embed session environment has no public host',
      );
    const url = new URL(`https://${host}/embed/writing-micro/v1/`);
    url.searchParams.set('e', input.target.embedId);
    url.searchParams.set('parent', input.target.parentOrigin);
    url.searchParams.set('mode', 'session');
    url.hash = `token=${issued.raw}`;
    return {
      iframe_url: url.toString(),
      exercise_id: input.exerciseId,
      expires_at: issued.expiresAt.toISOString(),
    };
  }

  async find(rawToken: string): Promise<WritingEmbedSession | undefined> {
    return await this.sessions.find(issuer.hash(rawToken));
  }

  isEnabled(): boolean {
    return this.runtime.enabled;
  }

  requireEnabled(): void {
    if (!this.runtime.enabled) {
      throw new AppError({
        code: 'FORBIDDEN',
        message: 'Writing embed sessions are disabled for this tier',
        retryable: false,
      });
    }
  }

  async learnerView(
    session: WritingEmbedSession,
  ): Promise<WritingEmbedLearnerViewEnvelope['data']> {
    const owner = {
      environment: session.environment,
      organizationId: session.organizationId,
      endUserId: session.endUserId,
    };
    let stored: Pick<WritingPracticeExerciseSnapshot, 'meta' | 'exercise'>;
    try {
      stored = await this.snapshots.getForPractice(owner, session.exerciseId);
    } catch (error) {
      if (error instanceof AppError && error.code === 'NOT_FOUND') {
        throw this.unauthorizedSession();
      }
      throw error;
    }
    if (typeof stored.meta['type'] !== 'string')
      throw internalError('stored Writing exercise type is malformed');
    const numberOfQuestions = stored.meta['number_of_questions'];
    const meta = {
      type: stored.meta['type'],
      exercise_id: session.exerciseId,
      ...(typeof stored.meta['id'] === 'string'
        ? { id: stored.meta['id'] }
        : {}),
      ...(typeof stored.meta['topic'] === 'string'
        ? { topic: stored.meta['topic'] }
        : {}),
      ...(typeof stored.meta['instruction'] === 'string'
        ? { instruction: stored.meta['instruction'] }
        : {}),
      ...(typeof stored.meta['difficulty'] === 'string'
        ? { difficulty: stored.meta['difficulty'] }
        : {}),
      ...(typeof numberOfQuestions === 'number' &&
      Number.isInteger(numberOfQuestions)
        ? { number_of_questions: numberOfQuestions }
        : {}),
    };
    const exercise = stored.exercise.map((value: unknown) => {
      if (!isRecord(value))
        throw internalError('stored Writing question is malformed');
      if (
        typeof value['questions_no'] !== 'number' ||
        !Number.isInteger(value['questions_no']) ||
        typeof value['question_text'] !== 'string'
      ) {
        throw internalError('stored Writing question is malformed');
      }
      const image = value['question_image'];
      const hasImage = typeof image === 'string' && image.trim().length > 0;
      const options = learnerOptions(value['options']);
      const annotation = learnerAnnotation(value['text_for_annotation']);
      const hint = learnerHints(value['hint']);
      return {
        questions_no: value['questions_no'],
        question_text: value['question_text'],
        has_image: hasImage,
        ...(options === undefined ? {} : { options }),
        ...(annotation === undefined
          ? {}
          : { text_for_annotation: annotation }),
        ...(hint === undefined ? {} : { hint }),
      };
    });
    const attempts = (
      await this.attempts.listForExercise(
        owner,
        session.exerciseId,
        undefined,
        20,
      )
    ).slice(0, 20);
    return {
      exercise: { meta, exercise },
      attempts: attempts.map((attempt) =>
        sessionAttemptSummary({
          attemptId: attempt.attemptId,
          completedAt: attempt.completedAt,
          serverReceiptTime: attempt.serverReceiptTime,
          status: attempt.status,
          score:
            attempt.verifiedScore !== null
              ? {
                  correctCount: attempt.verifiedScore.correctCount,
                  total: attempt.verifiedScore.total,
                }
              : attempt.aggregateTenths !== null &&
                  attempt.aggregateTenths !== undefined
                ? { aggregate: attempt.aggregateTenths / 10 }
                : null,
        }),
      ),
      expires_at: session.expiresAt.toISOString(),
    };
  }

  async submitAttempt(
    session: WritingEmbedSession,
    input: {
      readonly idempotencyKey: string | undefined;
      readonly requestId: string;
      readonly signal: AbortSignal;
      readonly deadlineAt: Date;
      readonly timeoutMs: number;
      readonly body: SubmitPracticeAttemptRequest;
    },
  ): Promise<WritingEmbedAttemptResponseData> {
    const owner = {
      environment: session.environment,
      organizationId: session.organizationId,
      endUserId: session.endUserId,
    };
    let response: PracticeAttemptResponseData;
    try {
      response = await this.attemptRecorder.execute({
        owner,
        exerciseId: session.exerciseId,
        idempotencyKey: input.idempotencyKey,
        requestId: input.requestId,
        signal: input.signal,
        deadlineAt: input.deadlineAt,
        timeoutMs: input.timeoutMs,
        body: input.body,
        embedSession: true,
      });
    } catch (error) {
      if (error instanceof AppError && error.code === 'NOT_FOUND') {
        throw this.unauthorizedSession();
      }
      throw error;
    }
    const verified = response.verified_score;
    return {
      ...sessionAttemptSummary({
        attemptId: response.attempt_id,
        completedAt: response.completed_at,
        serverReceiptTime: response.server_receipt_time,
        status: response.status,
        score:
          verified === null
            ? null
            : 'correct_count' in verified
              ? { correctCount: verified.correct_count, total: verified.total }
              : { aggregate: verified.aggregate },
      }),
      exercise_id: response.exercise_id,
    };
  }

  unauthorizedSession(): AppError {
    return new AppError({
      code: 'UNAUTHORIZED',
      message: 'Writing embed session is unavailable',
      retryable: false,
    });
  }
}

export function sessionAttemptSummary(input: {
  readonly attemptId: string;
  readonly completedAt: string | null;
  readonly serverReceiptTime: string;
  readonly status: 'verified' | 'unverified';
  readonly score:
    | {
        readonly correctCount: number;
        readonly total: number;
      }
    | {
        readonly aggregate: number;
      }
    | null;
}): WritingEmbedAttemptSummary {
  if (input.score === null) {
    if (input.status === 'verified') {
      throw internalError('verified Writing attempt has no score');
    }
    return {
      attempt_id: input.attemptId,
      completed_at: input.completedAt,
      server_receipt_time: input.serverReceiptTime,
      status: input.status,
      score: null,
    };
  }
  return {
    attempt_id: input.attemptId,
    completed_at: input.completedAt,
    server_receipt_time: input.serverReceiptTime,
    status: input.status,
    score:
      'correctCount' in input.score
        ? {
            correct_count: input.score.correctCount,
            total: input.score.total,
          }
        : {
            aggregate: input.score.aggregate,
          },
  };
}

function learnerOptions(value: unknown):
  | {
      readonly A: string;
      readonly B: string;
      readonly C: string;
      readonly D: string;
    }
  | string[]
  | undefined {
  if (Array.isArray(value) && value.every((item) => typeof item === 'string')) {
    return value;
  }
  if (
    isRecord(value) &&
    typeof value['A'] === 'string' &&
    typeof value['B'] === 'string' &&
    typeof value['C'] === 'string' &&
    typeof value['D'] === 'string'
  ) {
    return { A: value['A'], B: value['B'], C: value['C'], D: value['D'] };
  }
  return undefined;
}

function learnerAnnotation(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function learnerHints(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const strings = value.filter(
    (item: unknown): item is string => typeof item === 'string',
  );
  return strings.length === value.length ? strings : undefined;
}
