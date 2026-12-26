import type { AihubEnvironment } from '../../src/common/request-context/aihub-environment';

export class CliUsageError extends Error {}

export function usageError(): never;
export function quotaOption(
  options: ReadonlyMap<string, string>,
  name: string,
): number | null;
export function booleanOption(
  options: ReadonlyMap<string, string>,
  name: string,
  fallback?: boolean,
): boolean;
export function listOption(
  options: ReadonlyMap<string, string>,
  name: string,
  fallback: string,
): string[];
export function positiveIntegerOption(
  options: ReadonlyMap<string, string>,
  name: string,
  fallback: string,
): number;
export interface OrganizationTermsOptions {
  readonly entitlements?: readonly string[];
  readonly rateLimitRpm?: number;
  readonly maxConcurrent?: number;
  readonly monthlyRequestQuota?: number | null;
  readonly hardStopOnQuota?: boolean;
}
export function organizationTermsOptions(
  options: ReadonlyMap<string, string>,
): OrganizationTermsOptions;
export function environmentValue(
  value: string,
  source: string,
): AihubEnvironment;
export function environmentOption(
  options: ReadonlyMap<string, string>,
  name: string,
): AihubEnvironment;
export function environmentRequiredMessage(name: string): string;
