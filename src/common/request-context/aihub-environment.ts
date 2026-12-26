/**
 * The closed set of AIHUB request environments. Single source of truth for
 * runtime declarations and the `usage_records.environment` CHECK constraint.
 */
export const AIHUB_ENVIRONMENTS = [
  'development',
  'staging',
  'production',
  'sandbox',
] as const;

export type AihubEnvironment = (typeof AIHUB_ENVIRONMENTS)[number];

/** Adding a value to `AIHUB_ENVIRONMENTS` requires a named constant here too. */
export const AIHUB_ENVIRONMENT = {
  development: AIHUB_ENVIRONMENTS[0],
  staging: AIHUB_ENVIRONMENTS[1],
  production: AIHUB_ENVIRONMENTS[2],
  sandbox: AIHUB_ENVIRONMENTS[3],
} as const satisfies Record<AihubEnvironment, AihubEnvironment>;

export function isAihubEnvironment(value: unknown): value is AihubEnvironment {
  return (
    typeof value === 'string' &&
    (AIHUB_ENVIRONMENTS as readonly string[]).includes(value)
  );
}
