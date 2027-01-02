import type { Static } from '@sinclair/typebox';

import type {
  SpeakingGradeInput,
  SpeakingGradeJsonInput,
  SpeakingGradeResponse,
} from '@/contracts/speaking/grading';
import type {
  SpeakingV2PartGradeInput,
  SpeakingV2PartPath,
  SpeakingV2QuestionGradeInput,
  SpeakingV2ResponsePath,
  SpeakingV2TestGradeInput,
  SpeakingV2TestPath,
} from '@/contracts/speaking/v2/inputs';
import type { SpeakingV2PartResultSchema } from '@/contracts/speaking/v2/part-result';
import type { SpeakingV2QuestionResultSchema } from '@/contracts/speaking/v2/question-result';
import type { SpeakingV2TestResultSchema } from '@/contracts/speaking/v2/test-result';
import type {
  GradeResponse,
  GradeTask1Request,
  GradeTask2Request,
} from '@/contracts/writing/grading';
import type {
  CreateLongWritingExerciseRequest,
  CreateMicroExerciseRequest,
  CreatePracticeSessionExerciseInput,
  GradeMicroExerciseRequest,
  LongWritingExerciseResponseSchema,
  MicroExerciseGradeResponseSchema,
  MicroExerciseResponseSchema,
  PracticeSessionExerciseResponseSchema,
} from '@/contracts/writing/v2/exercises';
import type {
  WritingV2GradeResponseSchema,
  WritingV2GradeTask1Request,
  WritingV2GradeTask2Request,
} from '@/contracts/writing/v2/grading';
import type {
  StoredExerciseGradeDispatchInput,
  StoredPracticeGradeResponse,
} from '@/contracts/writing/v2/practice-grades';
import type {
  WritingV2ProgressInsightsInput,
  WritingV2ProgressInsightsResponse,
} from '@/contracts/writing/v2/progress-insights';
import type {
  CreateRetainedStandaloneMicroExerciseRequest,
  CreateRetainedStandaloneMicroExerciseResponse,
} from '@/contracts/writing/v2/standalone-micro-exercise';

import type { OperationId } from './operation-id';

/**
 * One operation's correlated input/output pair. The dispatch seams bound
 * their contract-map generic by this shape so `M[O]['input']` resolves for
 * any map, the production one or a test-extended one.
 */
export interface OperationIoPair {
  readonly input: unknown;
  readonly output: unknown;
  /** Some application hooks add owned fields after the downstream parse. */
  readonly adapterOutput?: unknown;
}

/** A contract map of any operation set, production or test-extended. */
export type OperationContractShape = Readonly<Record<string, OperationIoPair>>;

/** The downstream shape before an application-owned hook finalizes a response. */
export type OperationAdapterOutputFor<
  K extends PropertyKey,
  M extends OperationContractShape = OperationContractMap,
> = K extends keyof M
  ? M[K] extends { readonly adapterOutput: infer Output }
    ? Output
    : M[K]['output']
  : never;

/**
 * The one typed contract map (#2260): every catalog operation keys its
 * correlated application input and output pair here, so the Gateway dispatch
 * seams derive `RequestFor`/`ResponseFor` from this map instead of a
 * separately maintained conditional list. POST inputs are the application-
 * owned types the feature modules dispatch with; GET inputs are the path
 * parameter shapes, exactly as the dispatch seam read them before.
 *
 * Adding an operation means adding its catalog entry, one entry here, and
 * its downstream adapter registration. `OperationContractCoverage` below
 * fails the type check when the catalog and this map disagree, so a new
 * operation cannot silently fall back to `never` or an unrelated union.
 */
export type OperationContractMap = {
  readonly 'writing.task1.grade': {
    readonly input: GradeTask1Request;
    readonly output: GradeResponse;
  };
  readonly 'writing.task2.grade': {
    readonly input: GradeTask2Request;
    readonly output: GradeResponse;
  };
  readonly 'writing.v2.task1.grade': {
    readonly input: WritingV2GradeTask1Request;
    readonly output: Static<typeof WritingV2GradeResponseSchema>;
  };
  readonly 'writing.v2.task2.grade': {
    readonly input: WritingV2GradeTask2Request;
    readonly output: Static<typeof WritingV2GradeResponseSchema>;
  };
  readonly 'writing.v2.micro-exercises.create': {
    readonly input: CreateMicroExerciseRequest;
    readonly output: Static<typeof MicroExerciseResponseSchema>;
  };
  readonly 'writing.v2.standalone-micro-exercises.create': {
    readonly input: CreateRetainedStandaloneMicroExerciseRequest;
    readonly output: CreateRetainedStandaloneMicroExerciseResponse;
    readonly adapterOutput: Static<typeof MicroExerciseResponseSchema>;
  };
  readonly 'writing.v2.practice-sessions.micro-exercises.create': {
    readonly input: CreatePracticeSessionExerciseInput;
    readonly output: Static<typeof PracticeSessionExerciseResponseSchema>;
  };
  readonly 'writing.v2.long-writing-exercises.create': {
    readonly input: CreateLongWritingExerciseRequest;
    readonly output: Static<typeof LongWritingExerciseResponseSchema>;
  };
  readonly 'writing.v2.micro-exercises.grade': {
    readonly input: GradeMicroExerciseRequest;
    readonly output: Static<typeof MicroExerciseGradeResponseSchema>;
  };
  readonly 'writing.practiceExercises.grades.create': {
    readonly input: StoredExerciseGradeDispatchInput;
    readonly output: StoredPracticeGradeResponse;
  };
  readonly 'writing.v2.progress-insights.get': {
    readonly input: WritingV2ProgressInsightsInput;
    readonly output: WritingV2ProgressInsightsResponse;
  };
  readonly 'speaking.grading': {
    readonly input: SpeakingGradeInput;
    readonly output: SpeakingGradeResponse;
  };
  readonly 'speaking.grading-json': {
    readonly input: SpeakingGradeJsonInput;
    readonly output: SpeakingGradeResponse;
  };
  readonly 'speaking.v2.question-grading': {
    readonly input: SpeakingV2QuestionGradeInput;
    readonly output: Static<typeof SpeakingV2QuestionResultSchema>;
  };
  readonly 'speaking.v2.part-grading': {
    readonly input: SpeakingV2PartGradeInput;
    readonly output: Static<typeof SpeakingV2PartResultSchema>;
  };
  readonly 'speaking.v2.test-grading': {
    readonly input: SpeakingV2TestGradeInput;
    readonly output: Static<typeof SpeakingV2TestResultSchema>;
  };
  readonly 'speaking.v2.response-get': {
    readonly input: SpeakingV2ResponsePath;
    readonly output: Static<typeof SpeakingV2QuestionResultSchema>;
  };
  readonly 'speaking.v2.part-get': {
    readonly input: SpeakingV2PartPath;
    readonly output: Static<typeof SpeakingV2PartResultSchema>;
  };
  readonly 'speaking.v2.test-get': {
    readonly input: SpeakingV2TestPath;
    readonly output: Static<typeof SpeakingV2TestResultSchema>;
  };
};

/** Fails to compile unless `Value` is exactly `true`; shared with specs. */
export type AssertTrue<Value extends true> = Value;

type ContractMapKeys = keyof OperationContractMap;

type ContractMapCoversCatalog = ContractMapKeys extends OperationId
  ? OperationId extends ContractMapKeys
    ? true
    : never
  : never;

/** Fails to compile while the contract map and the catalog keys disagree. */
export type OperationContractCoverage = AssertTrue<ContractMapCoversCatalog>;
