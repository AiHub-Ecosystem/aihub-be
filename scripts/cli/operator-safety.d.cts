export type OperatorDeployment = 'production' | 'sandbox' | 'test' | 'unknown';
export type MaintenanceClockSource = 'process' | 'database';

export interface MaintenanceClock {
  readonly now: Date;
  readonly source: MaintenanceClockSource;
}

export interface OperatorMutationPreview {
  readonly command: string;
  readonly action: string;
  readonly inputs: Readonly<Record<string, string>>;
  readonly target?: string;
}

export interface OperatorTargetDisplay {
  readonly host: string;
  readonly port: number;
  readonly database: string;
  readonly deployment: OperatorDeployment;
}

export const COMMAND_OPTIONS: Readonly<Record<string, readonly string[]>>;
export const CONTROL_PLANE_COMMANDS: ReadonlySet<string>;
export const MUTATING_COMMANDS: ReadonlySet<string>;
export const MUTATION_ACTIONS: Readonly<
  Record<string, readonly [string, (string | undefined)?]>
>;
export const MUTATION_PREVIEW_OPTIONS: Readonly<
  Record<string, readonly string[]>
>;
export const NATIVE_DRY_RUN_COMMANDS: ReadonlySet<string>;

export function classifyDatabase(databaseName: string): OperatorDeployment;
export function effectiveMaintenanceTime(
  processNow: Date,
  databaseNow: Date,
): MaintenanceClock;
export function formatOperatorTarget(target: OperatorTargetDisplay): string;
export function isMutatingCommand(
  command: string | undefined,
  options: ReadonlyMap<string, string>,
): boolean;
export function previewOperatorMutation(
  command: string,
  options: ReadonlyMap<string, string>,
): OperatorMutationPreview;
export function requireControlPlaneDatabase(
  deployment: OperatorDeployment,
): void;
export function requireStorageDeployment(
  deployment: OperatorDeployment,
  runtimeScope: string,
): void;
export function requireTargetConfirmation(
  deployment: OperatorDeployment,
  requestedTarget: string | undefined,
  explicitTargetEverywhere?: boolean,
): void;
