import type { OperationContractMap } from '@/catalog/operation-contract';
import type { OperationId } from '@/catalog/operation-id';
import type { RequestContext } from '@/common/request-context/request-context';
import type {
  DownstreamErrorHint,
  DownstreamId,
  DownstreamRequest,
  InternalAIServiceResponse,
} from './downstream.types';

export interface DownstreamAdapter<TInput, TOutput> {
  readonly operation: OperationId;
  readonly downstream: DownstreamId;
  buildRequest(input: TInput, context: RequestContext): DownstreamRequest;
  parseResponse(raw: InternalAIServiceResponse<unknown>): TOutput;
  parseError?(status: number, body: unknown): DownstreamErrorHint | undefined;
}

/**
 * An adapter correlated to one operation (#2260): its declared operation is
 * the literal key `K`, and its input/output are exactly the contract map's
 * pair for `K`, so an adapter cannot declare one operation while mapping
 * another operation's input or output types.
 */
export interface DownstreamAdapterFor<K extends OperationId>
  extends DownstreamAdapter<
    OperationContractMap[K]['input'],
    OperationContractMap[K]['output']
  > {
  readonly operation: K;
}
