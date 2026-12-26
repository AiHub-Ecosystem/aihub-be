export const LOCK_ORGANIZATION_FOR_MUTATION_SQL = `
  SELECT id, status
  FROM organizations
  WHERE id = $1
  FOR UPDATE
`;
