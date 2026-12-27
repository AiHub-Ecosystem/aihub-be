import { OPERATION_CATALOG } from '@/catalog/operations/operation-catalog';
import { PUBLIC_ROUTES, type PublicRouteDef } from '@/catalog/public-routes';

/** Internal Writing iframe session endpoints stay outside the Public API contract. */
export const WRITING_EMBED_SESSION_ROUTES = {
  exercise: {
    method: 'GET',
    path: '/embed/writing-micro/v1/session/exercise',
    callerAuth: 'bearer',
    cacheControl: { value: 'no-store' },
  },
  attempts: {
    method: 'POST',
    path: '/embed/writing-micro/v1/session/attempts',
    callerAuth: 'bearer',
    cacheControl: { value: 'no-store' },
    timeoutMs:
      PUBLIC_ROUTES['writing.practiceExercises.attempts.create'].timeoutMs,
  },
  grades: {
    method: 'POST',
    path: '/embed/writing-micro/v1/session/grades',
    callerAuth: 'bearer',
    cacheControl: { value: 'no-store' },
    timeoutMs:
      OPERATION_CATALOG['writing.practiceExercises.grades.create'].timeoutMs,
  },
  questionImage: {
    method: 'GET',
    path: '/embed/writing-micro/v1/session/questions/:question_no/image',
    callerAuth: 'bearer',
    cacheControl: { value: 'no-store' },
    timeoutMs: PUBLIC_ROUTES['writing.chartUploads.complete'].timeoutMs,
  },
} as const satisfies Record<
  string,
  Pick<PublicRouteDef, 'method' | 'path' | 'callerAuth' | 'cacheControl'> & {
    readonly timeoutMs?: number;
  }
>;
