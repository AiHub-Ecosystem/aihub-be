export interface UnexpectedFaultInput {
  readonly exception: Error;
  readonly requestId?: string | undefined;
  readonly routeTemplate?: string | undefined;
  readonly requestEnvironment?: string | undefined;
}

export interface UnexpectedFaultCapturePort {
  captureUnexpectedFault(input: UnexpectedFaultInput): void;
  flushUnexpectedFaults(timeoutMs: number): Promise<boolean>;
}

export const UNEXPECTED_FAULT_CAPTURE = Symbol('UNEXPECTED_FAULT_CAPTURE');

export const noopUnexpectedFaultCapture: UnexpectedFaultCapturePort = {
  captureUnexpectedFault(): void {
    return undefined;
  },
  async flushUnexpectedFaults(): Promise<boolean> {
    return true;
  },
};
