import type { OperationContractCoverage } from '@/catalog/operation-contract';
import type { OperationId } from '@/catalog/operation-id';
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
import type {
  BaseGradingCommand,
  CommandFor,
  GradingRequestMetadata,
} from '../graded-request/grading-orchestrator.port';
import type { RequestFor, ResponseFor } from './operation-dispatcher.port';

type Equal<Left, Right> = (<Value>() => Value extends Left ? 1 : 2) extends <
  Value,
>() => Value extends Right ? 1 : 2
  ? true
  : false;

type AssertTrue<Value extends true> = Value;

type Task1InputIsExact = AssertTrue<
  Equal<RequestFor<'writing.task1.grade'>, GradeTask1Request>
>;
type Task1ResponseIsExact = AssertTrue<
  Equal<ResponseFor<'writing.task1.grade'>, GradeResponse>
>;
type SpeakingResponseIsExact = AssertTrue<
  Equal<ResponseFor<'speaking.grading'>, SpeakingGradeResponse>
>;
type GetInputIsPathParams = AssertTrue<
  Equal<RequestFor<'speaking.v2.response-get'>, SpeakingV2ResponsePath>
>;
type ContractMapCoversCatalog = AssertTrue<
  Equal<OperationContractCoverage, true>
>;

declare const metadata: GradingRequestMetadata;
declare const task1Input: GradeTask1Request;
declare const task2Input: GradeTask2Request;
declare const speakingInput: SpeakingGradeInput;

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
    GetInputIsPathParams,
    ContractMapCoversCatalog,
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

  const speakingResponse: SpeakingGradeResponse = executeCommand({
    ...metadata,
    operation: 'speaking.grading',
    input: speakingInput,
  });
  void speakingResponse;
}

describe('operation contract correlation (compile-time fixture)', () => {
  it('keeps the mismatched-pair fixture present but never invoked', () => {
    expect(compileTimeFixture).toBeDefined();
  });
});
