interface EndUserOwned {
  readonly organizationId: string;
  readonly endUserId: string;
}

/** Counts the in-memory rows one Organization and End-User ID pair owns. */
export function countRowsByEndUser(
  rows: Iterable<EndUserOwned>,
  subject: EndUserOwned,
): number {
  return [...rows].filter(
    (row) =>
      row.organizationId === subject.organizationId &&
      row.endUserId === subject.endUserId,
  ).length;
}
