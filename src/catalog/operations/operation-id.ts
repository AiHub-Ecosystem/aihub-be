import { OPERATION_CATALOG, type OperationDef } from './operation-catalog';

export const OPERATION_IDS = Object.keys(OPERATION_CATALOG) as OperationId[];

export type OperationId = keyof typeof OPERATION_CATALOG;

export function isOperationId(value: string): value is OperationId {
  return (OPERATION_IDS as readonly string[]).includes(value);
}

/** Every operation entry with its typed id, in catalog order. */
export function operationEntries(): readonly (readonly [
  OperationId,
  OperationDef,
])[] {
  return OPERATION_IDS.map((id) => [id, OPERATION_CATALOG[id]] as const);
}
