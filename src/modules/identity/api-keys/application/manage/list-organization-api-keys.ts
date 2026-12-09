import type { RequestContext } from '@/common/request-context/request-context';

import {
  type OrganizationApiKeyView,
  organizationApiKeyView,
} from '@/modules/identity/api-keys/application/organization-api-key-view';

import type { OrganizationApiKeyPort } from '@/modules/identity/api-keys/application/organization-api-key.port';
import type { OrganizationMembershipPort } from '@/modules/identity/membership/application/organization-membership.port';
import { admitOrganizationApiKey } from '@/modules/identity/membership/public/organization-admission';

export interface ListOrganizationApiKeysCommand {
  readonly context: RequestContext;
  readonly userId: string;
  readonly organizationId: string;
  /** Keyset position from a previous page's `next`; absent reads the first page. */
  readonly after?: {
    readonly createdAt: Date;
    readonly id: string;
  };
  readonly limit: number;
}

export interface OrganizationApiKeyCursorPosition {
  readonly createdAt: string;
  readonly id: string;
}

export interface OrganizationApiKeyPage {
  readonly keys: readonly OrganizationApiKeyView[];
  /** Present only when a further page exists; its last row is this page's last key. */
  readonly next?: OrganizationApiKeyCursorPosition;
}

/**
 * Reads one page of an Organization's live API-key inventory for an
 * authorized owner or admin (ADR-0248).
 *
 * A suspended Organization is denied, matching the open-invitation listing
 * rather than the self-roster: both are organization-scoped management lists
 * behind this authority, while the roster is a caller's own view across every
 * Organization and is a different shape. Pagination changes only the
 * response size: admission is re-evaluated on every page by the caller
 * surface, and the store's newest-first order is projected unchanged.
 */
export class ListOrganizationApiKeys {
  constructor(
    private readonly membership: Pick<
      OrganizationMembershipPort,
      'resolveMembership'
    >,
    private readonly apiKeys: Pick<OrganizationApiKeyPort, 'listApiKeys'>,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async list(
    input: ListOrganizationApiKeysCommand,
  ): Promise<OrganizationApiKeyPage> {
    const admission = await admitOrganizationApiKey(this.membership, {
      context: input.context,
      userId: input.userId,
      organizationId: input.organizationId,
      surface: 'api_key_list',
    });
    if (!admission.admitted) {
      throw admission.refusal;
    }

    const records = await this.apiKeys.listApiKeys({
      context: input.context,
      organizationId: input.organizationId,
      ...(input.after === undefined ? {} : { after: input.after }),
      limit: input.limit + 1,
    });

    const hasNext = records.length > input.limit;
    const pageRecords = hasNext ? records.slice(0, input.limit) : records;

    // The store settles which keys and in what order; this only projects the
    // published lifecycle onto each one.
    const now = this.now();
    const keys = pageRecords.map((key) => organizationApiKeyView(key, now));

    if (!hasNext) {
      return { keys };
    }

    const last = pageRecords[pageRecords.length - 1];
    return last === undefined
      ? { keys }
      : {
          keys,
          next: {
            createdAt: last.createdAt.toISOString(),
            id: last.apiKeyId,
          },
        };
  }
}
