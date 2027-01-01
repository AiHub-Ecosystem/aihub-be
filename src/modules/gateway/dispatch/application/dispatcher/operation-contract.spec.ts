import type { Static, TSchema } from '@sinclair/typebox';

import { OPERATION_CATALOG } from '@/catalog/operations/operation-catalog';
import type {
  AssertTrue,
  OperationAdapterOutputFor,
  OperationContractCoverage,
} from '@/catalog/operations/operation-contract';
import type { OperationId } from '@/catalog/operations/operation-id';
import type {
  SpeakingGradeInput,
  SpeakingGradeResponse,
} from '@/contracts/speaking/grading';
import type { SpeakingV2ResponsePath } from '@/contracts/speaking/v2/inputs';
import type {
  GradeResponse,
  GradeTask1Request,
  GradeTask2Request,
} from '@/contracts/writing/grading';
import type { MicroExerciseResponse } from '@/contracts/writing/v2/exercises';
import type { CreateRetainedStandaloneMicroExerciseResponse } from '@/contracts/writing/v2/standalone-micro-exercise';
import type {
  BaseGradingCommand,
  CommandFor,
  GradingRequestMetadata,
} from '@/modules/gateway/graded-request/application/grading-orchestrator.port';
import type {
  AdapterResponseFor,
  RequestFor,
  ResponseFor,
} from './operation-dispatcher.port';

type Equal<Left, Right> = (<Value>() => Value extends Left ? 1 : 2) extends <
  Value,
>() => Value extends Right ? 1 : 2
  ? true
  : false;

type Task1InputIsExact = AssertTrue<
  Equal<RequestFor<'writing.task1.grade'>, GradeTask1Request>
>;
type Task1ResponseIsExact = AssertTrue<
  Equal<ResponseFor<'writing.task1.grade'>, GradeResponse>
>;
type SpeakingResponseIsExact = AssertTrue<
  Equal<ResponseFor<'speaking.grading'>, SpeakingGradeResponse>
>;
type RetainedMicroAdapterResponseIsRaw = AssertTrue<
  Equal<
    AdapterResponseFor<'writing.v2.standalone-micro-exercises.create'>,
    MicroExerciseResponse
  >
>;
type RetainedMicroFinalResponseIsExact = AssertTrue<
  Equal<
    ResponseFor<'writing.v2.standalone-micro-exercises.create'>,
    CreateRetainedStandaloneMicroExerciseResponse
  >
>;
type GenericAdapterResponseIsExact = AssertTrue<
  Equal<
    OperationAdapterOutputFor<'writing.v2.standalone-micro-exercises.create'>,
    MicroExerciseResponse
  >
>;
type GetInputIsPathParams = AssertTrue<
  Equal<RequestFor<'speaking.v2.response-get'>, SpeakingV2ResponsePath>
>;
type ContractMapCoversCatalog = AssertTrue<
  Equal<OperationContractCoverage, true>
>;

/** The output the catalog's runtime response contract describes. */
type CatalogOutput<K extends OperationId> =
  (typeof OPERATION_CATALOG)[K]['responseContract'] extends infer T
    ? T extends TSchema
      ? Static<T>
      : never
    : never;

/**
 * Every map output must equal the output its catalog `responseContract`
 * describes, so a future catalog schema change that forgets the map (or a
 * map entry that drifts from the schema) fails here instead of silently
 * desyncing compile-time types from runtime validation.
 */
type AllOutputsMatchCatalog = AssertTrue<
  Equal<
    { readonly [K in OperationId]: ResponseFor<K> },
    { readonly [K in OperationId]: CatalogOutput<K> }
  >
>;

declare const metadata: GradingRequestMetadata;
declare const task1Input: GradeTask1Request;
declare const task2Input: GradeTask2Request;
declare const speakingInput: SpeakingGradeInput;
declare const speakingResponse: ResponseFor<'speaking.grading'>;

declare function commandFor<K extends OperationId>(command: {
  readonly operation: K;
  readonly input: RequestFor<K>;
}): ResponseFor<K>;

declare function executeCommand<K extends OperationId>(
  command: CommandFor<K>,
): ResponseFor<K>;

/**
 * Compile-time fixture (#2260): a mismatched operation/input pair must be a
 * type error, so each mismatch carries a `@ts-expect-error` that the type
 * checker reports as unused if the correlation is lost. The declared
 * helpers have no runtime implementation and this fixture is never invoked;
 * `bun run type-check` is the test.
 */
function compileTimeFixture(
  _assertions: [
    Task1InputIsExact,
    Task1ResponseIsExact,
    SpeakingResponseIsExact,
    RetainedMicroAdapterResponseIsRaw,
    RetainedMicroFinalResponseIsExact,
    GenericAdapterResponseIsExact,
    GetInputIsPathParams,
    ContractMapCoversCatalog,
    AllOutputsMatchCatalog,
  ],
): void {
  const task1Response: GradeResponse = commandFor({
    operation: 'writing.task1.grade',
    input: task1Input,
  });
  void task1Response;

  const mismatchedInput = {
    operation: 'writing.task1.grade' as const,
    input: task2Input,
  };
  // @ts-expect-error writing task2 input cannot pair with task1 operation
  commandFor(mismatchedInput);

  const mismatchedCommand = {
    ...metadata,
    operation: 'writing.task1.grade' as const,
    input: speakingInput,
  };
  // @ts-expect-error speaking input cannot pair with a writing operation
  executeCommand(mismatchedCommand);

  // @ts-expect-error speaking input cannot pair with a writing operation
  const mismatchedBase: BaseGradingCommand = mismatchedCommand;
  void mismatchedBase;

  const speakingResponseResult: SpeakingGradeResponse = executeCommand({
    ...metadata,
    operation: 'speaking.grading',
    input: speakingInput,
  });
  void speakingResponseResult;

  // @ts-expect-error speaking response cannot stand in for a writing grade response
  const mismatchedResponse: GradeResponse = speakingResponse;
  void mismatchedResponse;
}

describe('operation contract correlation (compile-time fixture)', () => {
  it('keeps the mismatched-pair fixture present but never invoked', () => {
    expect(compileTimeFixture).toBeDefined();
  });
});
