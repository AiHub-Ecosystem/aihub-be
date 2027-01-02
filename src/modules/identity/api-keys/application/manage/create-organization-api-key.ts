import { publishedScopes } from '@/catalog/operations/operation-catalog';
import { invalidRequest } from '@/common/errors/invalid-request';
import { AIHUB_ENVIRONMENT } from '@/common/request-context/aihub-environment';
import type { RequestContext } from '@/common/request-context/request-context';
import { generateOrganizationApiKey } from '@/modules/identity/api-keys/application/organization-api-key-generator';
import type {
  MintedOrganizationApiKey,
  OrganizationApiKeyCreationRecordPort,
} from '@/modules/identity/api-keys/application/organization-api-key.port';
import {
  type KeyEnvironment,
  entitlementOfScope,
  isAiServiceScope,
} from '@/modules/identity/api-keys/domain/api-key';
import type { OrganizationMembershipPort } from '@/modules/identity/membership/application/organization-membership.port';
import {
  ORGANIZATION_API_KEY_ADMISSION,
  admitOrganizationApiKey,
  forbidden,
} from '@/modules/identity/membership/public/organization-admission';
import { isDisplayText } from '@/modules/identity/shared/domain/display-text';

/** Only the two public customer environments have an issued key prefix. */
type CustomerKeyEnvironment = Exclude<KeyEnvironment, 'staging'>;
const MAX_KEY_LIFETIME_MS = 365 * 24 * 60 * 60 * 1000;

/**
 * An Organization cannot hold an unbounded number of live credentials, so one
 * compromised owner session cannot mint keys without limit. Enforced inside the
 * creating transaction rather than by a constraint: this slice adds no schema
 * change.
 */
export const ACTIVE_API_KEY_LIMIT = 50;

export interface CreateOrganizationApiKeyInput {
  readonly context: RequestContext;
  readonly userId: string;
  readonly organizationId: string;
  readonly name: string;
  readonly scopes: readonly string[];
  readonly allowedEnvironments?: readonly string[];
  readonly expiresAt?: string;
}

export interface CreatedOrganizationApiKey extends MintedOrganizationApiKey {
  /** A new key has no rotation history yet. */
  readonly lastRotatedByUsername: null;
}

function validatedName(name: string): string {
  if (name.trim().length === 0 || !isDisplayText(name)) {
    throw invalidRequest();
  }
  return name;
}

// Held back from customer key creation until this release runs on both
// Production slots and the provider supplies a capture with a non-empty
// weaknesses[] array (ADR-0128, ADR-0293). Remove the entry to open the scope.
const WITHHELD_SCOPES: ReadonlySet<string> = new Set(['writing.progress']);

function validatedScopes(scopes: readonly string[]): readonly string[] {
  const published = new Set(publishedScopes());
  const requested = [...new Set(scopes)];

  if (
    requested.length === 0 ||
    requested.some(
      (scope) => !published.has(scope) || WITHHELD_SCOPES.has(scope),
    )
  ) {
    throw invalidRequest();
  }

  return requested;
}

/**
 * New customer key requests support only the public Sandbox and Production
 * tiers, and the caller must state which one: the environment is part of the
 * credential's authority, so a request without one is refused rather than
 * defaulted (ADR-0027 as amended, #447).
 */
function validatedEnvironments(
  environments: readonly string[] | undefined,
): readonly CustomerKeyEnvironment[] {
  if (environments === undefined) {
    throw invalidRequest();
  }
  const requested = [...new Set(environments)];

  if (requested.length !== 1) {
    throw invalidRequest();
  }

  const environment = requested[0];
  if (
    environment !== AIHUB_ENVIRONMENT.production &&
    environment !== AIHUB_ENVIRONMENT.sandbox
  ) {
    throw invalidRequest();
  }
  return [environment];
}

function validateSandboxKey(
  scopes: readonly string[],
  environments: readonly string[],
): void {
  if (
    environments.includes('sandbox') &&
    scopes.some((scope) => !isAiServiceScope(scope))
  ) {
    throw invalidRequest();
  }
}

function validatedExpiry(
  expiresAt: string | undefined,
  now: Date,
): Date | null {
  if (expiresAt === undefined) {
    return null;
  }

  const parsed = new Date(expiresAt);
  if (Number.isNaN(parsed.getTime())) {
    throw invalidRequest();
  }

  const lifetimeMs = parsed.getTime() - now.getTime();
  // A cap is what makes the expiry field mean something; without it an expiry
  // far enough out is indistinguishable from no expiry at all.
  if (lifetimeMs <= 0 || lifetimeMs > MAX_KEY_LIFETIME_MS) {
    throw invalidRequest();
  }

  return parsed;
}

/**
 * Creates an Organization-owned API key for an authorized owner or admin and
 * discloses the raw credential exactly once.
 *
 * Authorization is settled before a credential is generated at all, so an
 * unauthorized caller never causes one to exist.
 */
export class CreateOrganizationApiKey {
  constructor(
    private readonly membership: Pick<
      OrganizationMembershipPort,
      'resolveMembership'
    >,
    private readonly apiKeys: OrganizationApiKeyCreationRecordPort,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async authorize(input: CreateOrganizationApiKeyInput): Promise<void> {
    await this.admit(input);
  }

  private async admit(input: CreateOrganizationApiKeyInput) {
    const admission = await admitOrganizationApiKey(this.membership, {
      context: input.context,
      userId: input.userId,
      organizationId: input.organizationId,
      surface: 'api_key_create',
    });
    if (!admission.admitted) {
      throw admission.refusal;
    }
    return admission.caller;
  }

  async create(
    input: CreateOrganizationApiKeyInput,
  ): Promise<CreatedOrganizationApiKey> {
    const caller = await this.admit(input);

    const now = this.now();
    const name = validatedName(input.name);
    const scopes = validatedScopes(input.scopes);
    const allowedEnvironments = validatedEnvironments(
      input.allowedEnvironments,
    );
    validateSandboxKey(scopes, allowedEnvironments);
    const expiresAt = validatedExpiry(input.expiresAt, now);

    const requiredEntitlements = [
      ...new Set(
        scopes.map((scope) => {
          const entitlement = entitlementOfScope(scope);
          if (entitlement === undefined) {
            throw invalidRequest();
          }
          return entitlement;
        }),
      ),
    ];

    const generated = generateOrganizationApiKey(now, allowedEnvironments[0]);
    const result = await this.apiKeys.createApiKey({
      context: input.context,
      organizationId: input.organizationId,
      actorUserId: input.userId,
      apiKeyId: generated.id,
      keyHash: generated.hash,
      keyPrefix: generated.prefix,
      name,
      scopes,
      allowedEnvironments,
      expiresAt,
      requiredEntitlements,
      activeKeyLimit: ACTIVE_API_KEY_LIMIT,
      now: this.now,
    });

    if (result.kind === 'expiry_elapsed') {
      throw invalidRequest();
    }
    if (result.kind === 'entitlements_missing') {
      throw forbidden('Organization is not entitled to the requested scopes');
    }
    if (result.kind === 'limit_reached') {
      throw forbidden('Organization has reached its active API key limit');
    }
    if (result.kind === 'organization_unavailable') {
      throw forbidden(ORGANIZATION_API_KEY_ADMISSION.api_key_create.refusal);
    }
    if (result.kind === 'caller_not_authorized') {
      // The caller's Membership changed while this request waited for its
      // locks; it is the same refusal a fresh request would receive.
      throw forbidden(ORGANIZATION_API_KEY_ADMISSION.api_key_create.refusal);
    }

    return {
      createdByUsername: caller.username ?? null,
      lastRotatedByUsername: null,
      apiKey: generated.raw,
      id: generated.id,
      organizationId: input.organizationId,
      name: input.name,
      keyPrefix: generated.prefix,
      scopes,
      allowedEnvironments,
      expiresAt,
      createdAt: result.createdAt,
    };
  }
}
