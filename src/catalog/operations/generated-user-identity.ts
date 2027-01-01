import type { PublicRouteId } from '@/catalog/public-routes';
import type { OperationId } from './operation-id';

const GENERATED_IDENTITY_ROUTES: ReadonlySet<string> = new Set([
  'writing.task1.grade',
  'writing.task2.grade',
  'writing.v2.task1.grade',
  'writing.v2.task2.grade',
  'writing.v2.micro-exercises.create',
  'writing.v2.standalone-micro-exercises.create',
  'writing.v2.long-writing-exercises.create',
  'writing.v2.micro-exercises.grade',
  'writing.practiceExercises.grades.create',
  'writing.chartUploads.create',
  'speaking.grading',
  'speaking.grading-json',
  'speaking.v2.question-grading',
  'speaking.audioUploads.create',
] satisfies readonly (OperationId | PublicRouteId)[]);

export function allowsGeneratedUserIdentity(routeId: string): boolean {
  return GENERATED_IDENTITY_ROUTES.has(routeId);
}
