import { OPERATION_CATALOG, type OperationDef } from './operation-catalog';

export const OPERATION_IDS: readonly OperationId[] = Object.keys(
  OPERATION_CATALOG,
).filter((id): id is OperationId => isOperationId(id));

export type OperationId = keyof typeof OPERATION_CATALOG;

export function isOperationId(value: string): value is OperationId {
  return Object.hasOwn(OPERATION_CATALOG, value);
}

/** Every operation entry with its typed id, in catalog order. */
export function operationEntries(): readonly (readonly [
  OperationId,
  OperationDef,
])[] {
  return OPERATION_IDS.map((id) => [id, OPERATION_CATALOG[id]] as const);
}
