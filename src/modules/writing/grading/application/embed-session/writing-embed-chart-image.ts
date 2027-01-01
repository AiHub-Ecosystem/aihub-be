import { AppError } from '@/common/errors/app-error';
import { isRecord } from '@/common/is-record';
import type {
  WritingEmbedChartImageObject,
  WritingEmbedChartImageStoragePort,
  WritingEmbedChartRevocationPort,
} from '@/modules/writing/grading/application/embed-session/writing-embed-image.port';
import type { WritingEmbedSession } from '@/modules/writing/grading/application/embed-session/writing-embed-session.port';
import type { WritingPracticeExerciseSnapshot } from '@/modules/writing/grading/application/writing-practice-exercise.port';
import type { WritingPracticeExerciseSnapshots } from '@/modules/writing/grading/application/writing-practice-exercise.service';

export class WritingEmbedChartImage {
  constructor(
    private readonly snapshots: WritingPracticeExerciseSnapshots,
    private readonly storage: WritingEmbedChartImageStoragePort,
    private readonly revocations: WritingEmbedChartRevocationPort,
  ) {}

  async getQuestionImage(
    session: WritingEmbedSession,
    questionNo: number,
    signal: AbortSignal,
  ): Promise<WritingEmbedChartImageObject> {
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
        throw new AppError({
          code: 'UNAUTHORIZED',
          message: 'Writing embed session is unavailable',
          retryable: false,
        });
      }
      throw error;
    }

    const question = stored.exercise.find(
      (item: unknown): item is Record<string, unknown> =>
        isRecord(item) && item['questions_no'] === questionNo,
    );
    const imageUrl = question?.['question_image'];
    if (typeof imageUrl !== 'string') throw this.notFound();

    const ref = this.storage.resolveReference(imageUrl, session.environment);
    if (ref === undefined) throw this.notFound();

    if (
      ref.kind === 'uploaded_chart' &&
      (await this.revocations.isRevoked(ref.assetId))
    ) {
      throw this.notFound();
    }

    const object = await this.storage.readPublishedObject(ref, signal);
    if (object === undefined) throw this.notFound();
    return object;
  }

  notFound(): AppError {
    return new AppError({
      code: 'NOT_FOUND',
      message: 'Writing embed question image was not found',
      retryable: false,
    });
  }
}
