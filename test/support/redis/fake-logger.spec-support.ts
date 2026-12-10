export class FakeLogger {
  readonly warnings: Record<string, unknown>[] = [];
  readonly logs: Record<string, unknown>[] = [];

  warn(fields: Record<string, unknown>): void {
    this.warnings.push(fields);
  }

  log(fields: Record<string, unknown>): void {
    this.logs.push(fields);
  }
}
