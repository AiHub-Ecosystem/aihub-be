export interface AiSpeakingRuntimeSecrets {
  readonly clientId: string;
  readonly secretKey: string;
}

export interface AiWritingRuntimeSecrets {
  /** Retired by ADR-0289; read only for the Sandbox Writing Dev preview. */
  readonly token?: string;
}

export interface SeaweedFsRuntimeSecrets {
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
}

export interface ResendRuntimeSecrets {
  readonly apiKey: string;
  readonly webhookSecret?: string;
}

export interface EmailOutboxRuntimeSecrets {
  readonly currentKeyId: string;
  readonly keys: Readonly<Record<string, string>>;
}

export interface UserAccessJwtRuntimeSecrets {
  readonly privateKeyPem: string;
  readonly keyId: string;
}

/**
 * The Customer Web BFF client secret. Absent in a local environment that never
 * provisioned one, which is not the same as "no caller": the Web Session routes
 * read the absence and refuse rather than serve an open route.
 */
export interface WebSessionRuntimeSecrets {
  readonly clientSecret: string;
}

/**
 * The shared key AIHUB presents to the Legacy Content Backend. Optional in
 * every environment: without it the content routes still call upstream, with
 * no key, rather than stopping the whole application from booting.
 */
export interface LegacyContentBackendRuntimeSecrets {
  readonly internalKey: string;
}

export interface RuntimeSecretSnapshot {
  readonly aiSpeaking: AiSpeakingRuntimeSecrets;
  readonly aiWriting: AiWritingRuntimeSecrets;
  readonly writingPracticePreviewToken?: string;
  readonly resend: ResendRuntimeSecrets;
  readonly userAccessJwt: UserAccessJwtRuntimeSecrets;
  readonly seaweedfs?: SeaweedFsRuntimeSecrets;
  readonly emailOutbox: EmailOutboxRuntimeSecrets;
  readonly webSession?: WebSessionRuntimeSecrets;
  readonly legacyContentBackend?: LegacyContentBackendRuntimeSecrets;
}

export interface RuntimeSecretProvider {
  getSnapshot(): RuntimeSecretSnapshot;
}

export const RUNTIME_SECRET_PROVIDER = Symbol('RUNTIME_SECRET_PROVIDER');
