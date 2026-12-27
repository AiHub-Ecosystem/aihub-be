/**
 * Ids of the API keys Identity marks internal, resolved on the caller's
 * transaction client inside the statement snapshot, so a key deleted since
 * the usage was recorded reclassifies as not internal (#899, #2656).
 */
export type ListInternalApiKeyIds<Client> = (
  client: Client,
) => Promise<readonly string[]>;
