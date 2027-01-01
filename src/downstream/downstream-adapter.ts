import type {
  OperationAdapterOutputFor,
  OperationContractMap,
  OperationContractShape,
} from '@/catalog/operations/operation-contract';
import type { RequestContext } from '@/common/request-context/request-context';
import type {
  DownstreamErrorHint,
  DownstreamId,
  DownstreamRequest,
  InternalAIServiceResponse,
} from './downstream.types';

export interface DownstreamAdapter<TInput, TOutput> {
  // Widened to string so `DownstreamAdapterFor` can narrow it to a contract
  // key beyond the production catalog (test-extended maps); production
  // adapters narrow it to their `OperationId` literal through that subtype.
  readonly operation: string;
  readonly downstream: DownstreamId;
  buildRequest(input: TInput, context: RequestContext): DownstreamRequest;
  // The dispatcher passes the original input so an adapter can validate the
  // response against the request (for example a practice-session plan index);
  // adapters that do not need it ignore the second argument.
  parseResponse(
    raw: InternalAIServiceResponse<unknown>,
    input?: TInput,
  ): TOutput;
  parseError?(status: number, body: unknown): DownstreamErrorHint | undefined;
}

/**
 * An adapter correlated to one operation (#2260): its declared operation is
 * the literal key `K`, and its input/adapter output are exactly the contract
 * map's pair for `K`, so an adapter cannot declare one operation while mapping
 * another operation's input or output types. `adapterOutput` is used only
 * where the application finalizes a response after parsing.
 */
export interface DownstreamAdapterFor<
  K extends Extract<keyof M, string>,
  M extends OperationContractShape = OperationContractMap,
> extends DownstreamAdapter<M[K]['input'], OperationAdapterOutputFor<K, M>> {
  readonly operation: K;
}
