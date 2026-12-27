# Data dictionary

Generated from `prisma/schema.prisma`. Do not edit by hand; run `bun run generate:data-dictionary`.

## Tables

| Table (model)                       | Owner       | Columns |
| ----------------------------------- | ----------- | ------- |
| ApiKey                              | identity    | 21      |
| OperatorRedisFailure                | identity    | 2       |
| NotificationEvent                   | identity    | 8       |
| AuthIdentity                        | auth        | 8       |
| EmailDeliveryRequest                | auth        | 24      |
| ResendWebhookEvent                  | auth        | 6       |
| AuthEmailRecipientRateLimit         | auth        | 5       |
| UndeliverableRecipient              | auth        | 13      |
| AuthRegistrationAttemptCounter      | auth        | 5       |
| EmailDailySendBudget                | auth        | 7       |
| EmailVerificationToken              | auth        | 12      |
| IdempotencyRecord                   | idempotency | 14      |
| OrganizationAuditEvent              | identity    | 14      |
| OrganizationIdentityConfig          | identity    | 13      |
| OrganizationInvitation              | identity    | 11      |
| OrganizationMembership              | identity    | 8       |
| Organization                        | identity    | 22      |
| PasswordResetToken                  | auth        | 7       |
| RefreshToken                        | auth        | 9       |
| UserAccessTokenRevocation           | auth        | 3       |
| UserAccountStatusAudit              | auth        | 12      |
| UserAccountErasureWorkflow          | auth        | 8       |
| UserAccountErasureWorkflowStep      | auth        | 12      |
| EndUserErasureWorkflow              | privacy     | 15      |
| EndUserErasureStep                  | privacy     | 15      |
| SandboxDispatchReservation          | gateway     | 8       |
| SandboxAllowanceDefault             | gateway     | 2       |
| SandboxAllowanceOverride            | gateway     | 3       |
| PublicApiMajorUsage                 | metering    | 7       |
| PublicApiMajorUsageCoverage         | metering    | 7       |
| PublicApiMajorUsageDroppedInterval  | metering    | 6       |
| PublicApiMajorUnattributedUsage     | metering    | 6       |
| DispatchAttempt                     | metering    | 9       |
| OperationSuspension                 | gateway     | 5       |
| OperationSuspensionAudit            | gateway     | 11      |
| SpeakingAudioAsset                  | speaking    | 10      |
| SpeakingAudioPublicationProtocol    | speaking    | 2       |
| SpeakingAudioPublicationReservation | speaking    | 12      |
| SpeakingGradingJob                  | speaking    | 29      |
| SpeakingV2ResultOwnership           | speaking    | 7       |
| SpeakingAudioUploadIntent           | speaking    | 12      |
| WritingPracticeSessionAssignment    | gateway     | 4       |
| WritingPracticeDevControl           | gateway     | 2       |
| WritingPracticeDevAttempt           | gateway     | 2       |
| WritingChartUpload                  | writing     | 18      |
| WritingChartRevocationAudit         | writing     | 10      |
| WritingPracticeExercise             | writing     | 14      |
| WritingPracticeAttempt              | writing     | 17      |
| WritingPracticeGrade                | writing     | 14      |
| WritingEmbedConfig                  | writing     | 6       |
| WritingEmbedSession                 | writing     | 11      |
| WritingEmbedGradeReservation        | writing     | 11      |
| UsageRecord                         | metering    | 22      |
| UndeliveredResponse                 | metering    | 4       |
| UserAccount                         | auth        | 28      |
| LegalAcceptance                     | auth        | 9       |
| UserAvatar                          | avatar      | 7       |
| AvatarPendingPublication            | avatar      | 2       |
| UserAvatarUploadGrant               | avatar      | 7       |
| UserAvatarAudit                     | avatar      | 8       |
| UserMfaFactor                       | auth        | 10      |
| UserMfaRecoveryCode                 | auth        | 5       |
| WebSession                          | auth        | 9       |
| SecurityJournal                     | persistence | 7       |
| BillingAdjustment                   | metering    | 11      |
| BillingMonthClosure                 | metering    | 10      |

## ApiKey

Owner: `identity`

| Column               | Type                | Attributes                                                                                                          |
| -------------------- | ------------------- | ------------------------------------------------------------------------------------------------------------------- |
| id                   | String              | @id                                                                                                                 |
| organizationId       | String              | @map("organization_id")                                                                                             |
| keyHash              | Bytes               | @unique(map: "api_keys_hash_uq") @map("key_hash")                                                                   |
| keyPrefix            | String              | @map("key_prefix")                                                                                                  |
| name                 | String              |                                                                                                                     |
| scopes               | String[]            | @default([])                                                                                                        |
| allowedEnvironments  | String[]            | @default(["production"]) @map("allowed_environments")                                                               |
| status               | String              | @default("active")                                                                                                  |
| expiresAt            | DateTime?           | @map("expires_at") @db.Timestamptz(6)                                                                               |
| lastUsedAt           | DateTime?           | @map("last_used_at") @db.Timestamptz(6)                                                                             |
| revokedAt            | DateTime?           | @map("revoked_at") @db.Timestamptz(6)                                                                               |
| createdAt            | DateTime            | @default(now()) @map("created_at") @db.Timestamptz(6)                                                               |
| internal             | Boolean             | @default(false)                                                                                                     |
| createdBy            | String?             | @map("created_by")                                                                                                  |
| lastRotatedBy        | String?             | @map("last_rotated_by")                                                                                             |
| trialUserId          | String?             | @map("trial_user_id")                                                                                               |
| trialCallerGroup     | String?             | @map("trial_caller_group")                                                                                          |
| organization         | Organization        | @relation(fields: [organizationId], references: [id], onDelete: NoAction, onUpdate: NoAction)                       |
| createdByAccount     | UserAccount?        | @relation("ApiKeyCreatedBy", fields: [createdBy], references: [id], onDelete: Restrict, onUpdate: NoAction)         |
| lastRotatedByAccount | UserAccount?        | @relation("ApiKeyLastRotatedBy", fields: [lastRotatedBy], references: [id], onDelete: Restrict, onUpdate: NoAction) |
| notificationEvents   | NotificationEvent[] |                                                                                                                     |

## OperatorRedisFailure

Owner: `identity`

| Column | Type   | Attributes  |
| ------ | ------ | ----------- |
| seam   | String | @id         |
| total  | BigInt | @default(0) |

## NotificationEvent

Owner: `identity`

| Column           | Type         | Attributes                                                                                    |
| ---------------- | ------------ | --------------------------------------------------------------------------------------------- |
| id               | String       | @id                                                                                           |
| kind             | String       |                                                                                               |
| organizationId   | String       | @map("organization_id")                                                                       |
| apiKeyId         | String       | @map("api_key_id")                                                                            |
| subjectExpiresAt | DateTime     | @map("subject_expires_at") @db.Timestamptz(6)                                                 |
| recordedAt       | DateTime     | @map("recorded_at") @db.Timestamptz(6)                                                        |
| organization     | Organization | @relation(fields: [organizationId], references: [id], onDelete: NoAction, onUpdate: NoAction) |
| apiKey           | ApiKey       | @relation(fields: [apiKeyId], references: [id], onDelete: NoAction, onUpdate: NoAction)       |

## AuthIdentity

Owner: `auth`

| Column         | Type        | Attributes                                                               |
| -------------- | ----------- | ------------------------------------------------------------------------ |
| id             | String      | @id                                                                      |
| userAccountId  | String      | @map("user_account_id")                                                  |
| provider       | String      |                                                                          |
| canonicalEmail | String      | @map("canonical_email")                                                  |
| passwordHash   | String      | @map("password_hash")                                                    |
| createdAt      | DateTime    | @map("created_at") @db.Timestamptz(6)                                    |
| updatedAt      | DateTime    | @map("updated_at") @db.Timestamptz(6)                                    |
| userAccount    | UserAccount | @relation(fields: [userAccountId], references: [id], onUpdate: NoAction) |

## EmailDeliveryRequest

Owner: `auth`

| Column                      | Type      | Attributes                                                                                                                 |
| --------------------------- | --------- | -------------------------------------------------------------------------------------------------------------------------- |
| id                          | String    | @id                                                                                                                        |
| kind                        | String    |                                                                                                                            |
| status                      | String    | @default("queued")                                                                                                         |
| payloadCiphertext           | String?   | @map("payload_ciphertext")                                                                                                 |
| attempts                    | Int       | @default(0)                                                                                                                |
| lastAttemptAt               | DateTime? | @map("last_attempt_at") @db.Timestamptz(6)                                                                                 |
| lastErrorCode               | String?   | @map("last_error_code")                                                                                                    |
| cancelReason                | String?   | @map("cancel_reason")                                                                                                      |
| createdAt                   | DateTime  | @map("created_at") @db.Timestamptz(6)                                                                                      |
| completedAt                 | DateTime? | @map("completed_at") @db.Timestamptz(6)                                                                                    |
| leaseOwner                  | String?   | @map("lease_owner")                                                                                                        |
| leaseExpiresAt              | DateTime? | @map("lease_expires_at") @db.Timestamptz(6)                                                                                |
| failureReportedAt           | DateTime? | @map("failure_reported_at") @db.Timestamptz(6)                                                                             |
| failureNotifyLeaseExpiresAt | DateTime? | @map("failure_notify_lease_expires_at") @db.Timestamptz(6)                                                                 |
| organizationId              | String?   | @map("organization_id")                                                                                                    |
| inviterId                   | String?   | @map("inviter_id")                                                                                                         |
| credentialId                | String?   | @map("credential_id")                                                                                                      |
| userAccountId               | String?   | @map("user_account_id")                                                                                                    |
| firstProviderHandoffAt      | DateTime? | @map("first_provider_handoff_at") @db.Timestamptz(6)                                                                       |
| providerMessageId           | String?   | @unique(map: "email_delivery_requests_provider_message_id_key") @map("provider_message_id")                                |
| refundIntent                | Json?     | @map("refund_intent")                                                                                                      |
| reservationGeneration       | Int       | @default(0) @map("reservation_generation") // bounded by the three-attempt lifecycle; squawk-ignore prefer-bigint-over-int |
| refundCommittedAt           | DateTime? | @map("refund_committed_at") @db.Timestamptz(6)                                                                             |
| outcomeUnknownReason        | String?   | @map("outcome_unknown_reason")                                                                                             |

## ResendWebhookEvent

Owner: `auth`

| Column     | Type      | Attributes                             |
| ---------- | --------- | -------------------------------------- |
| svixId     | String    | @id @map("svix_id")                    |
| emailId    | String?   | @map("email_id")                       |
| eventType  | String    | @map("event_type")                     |
| bounceType | String?   | @map("bounce_type")                    |
| occurredAt | DateTime? | @map("occurred_at") @db.Timestamptz(6) |
| receivedAt | DateTime  | @map("received_at") @db.Timestamptz(6) |

## AuthEmailRecipientRateLimit

Owner: `auth`

| Column          | Type     | Attributes                                   |
| --------------- | -------- | -------------------------------------------- |
| keyVersion      | String   | @map("key_version")                          |
| addressHmac     | String   | @map("address_hmac")                         |
| windowStartedAt | DateTime | @map("window_started_at") @db.Timestamptz(6) |
| expiresAt       | DateTime | @map("expires_at") @db.Timestamptz(6)        |
| requestCount    | Int      | @map("request_count")                        |

## UndeliverableRecipient

Owner: `auth`

| Column             | Type      | Attributes                                |
| ------------------ | --------- | ----------------------------------------- |
| id                 | String    | @id                                       |
| keyVersion         | String    | @map("key_version")                       |
| addressHmac        | String    | @map("address_hmac")                      |
| addressCiphertext  | String    | @map("address_ciphertext")                |
| reason             | String    |                                           |
| firstEventAt       | DateTime  | @map("first_event_at") @db.Timestamptz(6) |
| lastEventAt        | DateTime  | @map("last_event_at") @db.Timestamptz(6)  |
| eventCount         | BigInt    | @default(1) @map("event_count")           |
| createdAt          | DateTime  | @map("created_at") @db.Timestamptz(6)     |
| removedAt          | DateTime? | @map("removed_at") @db.Timestamptz(6)     |
| removedReason      | String?   | @map("removed_reason")                    |
| removedRequestId   | String?   | @map("removed_request_id")                |
| removedActorSource | String?   | @map("removed_actor_source")              |

## AuthRegistrationAttemptCounter

Owner: `auth`

| Column          | Type     | Attributes                                   |
| --------------- | -------- | -------------------------------------------- |
| keyVersion      | String   | @map("key_version")                          |
| addressHmac     | String   | @map("address_hmac")                         |
| windowStartedAt | DateTime | @map("window_started_at") @db.Timestamptz(6) |
| expiresAt       | DateTime | @map("expires_at") @db.Timestamptz(6)        |
| attemptCount    | BigInt   | @map("attempt_count")                        |

## EmailDailySendBudget

Owner: `auth`

| Column                     | Type      | Attributes                                        |
| -------------------------- | --------- | ------------------------------------------------- |
| id                         | BigInt    | @id @default(1)                                   |
| budgetDate                 | DateTime  | @map("budget_date") @db.Date                      |
| dailyBudget                | BigInt    | @map("daily_budget")                              |
| invitationBudget           | BigInt    | @map("invitation_budget")                         |
| reservedSends              | BigInt    | @map("reserved_sends")                            |
| passwordResetBudgetDate    | DateTime? | @map("password_reset_budget_date") @db.Date       |
| passwordResetReservedSends | BigInt    | @default(0) @map("password_reset_reserved_sends") |

## EmailVerificationToken

Owner: `auth`

| Column             | Type        | Attributes                                                                                                     |
| ------------------ | ----------- | -------------------------------------------------------------------------------------------------------------- |
| id                 | String      | @id                                                                                                            |
| userAccountId      | String      | @unique(map: "email_verification_one_open_token", where: raw("(consumed_at IS NULL)")) @map("user_account_id") |
| tokenHash          | String      | @unique(map: "email_verification_tokens_token_hash_key") @map("token_hash")                                    |
| expiresAt          | DateTime    | @map("expires_at") @db.Timestamptz(6)                                                                          |
| consumedAt         | DateTime?   | @map("consumed_at") @db.Timestamptz(6)                                                                         |
| createdAt          | DateTime    | @map("created_at") @db.Timestamptz(6)                                                                          |
| consumedReason     | String?     | @map("consumed_reason")                                                                                        |
| browserBindingHash | String?     | @map("browser_binding_hash")                                                                                   |
| signedInAt         | DateTime?   | @map("signed_in_at") @db.Timestamptz(6)                                                                        |
| requiresPassword   | Boolean     | @default(false) @map("requires_password")                                                                      |
| passwordFailures   | Int         | @default(0) @map("password_failures")                                                                          |
| userAccount        | UserAccount | @relation(fields: [userAccountId], references: [id], onUpdate: NoAction)                                       |

## IdempotencyRecord

Owner: `idempotency`

| Column             | Type      | Attributes                                            |
| ------------------ | --------- | ----------------------------------------------------- |
| organizationId     | String?   | @map("organization_id")                               |
| operation          | String    |                                                       |
| idempotencyKey     | String    | @map("idempotency_key")                               |
| requestFingerprint | Bytes     | @map("request_fingerprint")                           |
| state              | String    |                                                       |
| requestId          | String    | @map("request_id")                                    |
| responseStatus     | Int?      | @map("response_status")                               |
| responseBody       | Json?     | @map("response_body")                                 |
| meteringEvidence   | Json?     | @map("metering_evidence")                             |
| createdAt          | DateTime  | @default(now()) @map("created_at") @db.Timestamptz(6) |
| completedAt        | DateTime? | @map("completed_at") @db.Timestamptz(6)               |
| expiresAt          | DateTime  | @map("expires_at") @db.Timestamptz(6)                 |
| actorScope         | String    | @default("") @map("actor_scope")                      |
| endUserId          | String?   | @map("end_user_id")                                   |

## OrganizationAuditEvent

Owner: `identity`

| Column             | Type         | Attributes                                                                    |
| ------------------ | ------------ | ----------------------------------------------------------------------------- |
| id                 | String       | @id                                                                           |
| organizationId     | String       | @map("organization_id")                                                       |
| actorUserAccountId | String       | @map("actor_user_account_id")                                                 |
| actorSource        | String       | @default("legacy_unknown") @map("actor_source")                               |
| action             | String       |                                                                               |
| outcome            | String       |                                                                               |
| targetType         | String       | @map("target_type")                                                           |
| targetId           | String       | @map("target_id")                                                             |
| targetLabel        | String?      | @map("target_label")                                                          |
| detail             | Json?        |                                                                               |
| requestId          | String       | @map("request_id")                                                            |
| occurredAt         | DateTime     | @map("occurred_at") @db.Timestamptz(6)                                        |
| actor              | UserAccount  | @relation(fields: [actorUserAccountId], references: [id], onUpdate: NoAction) |
| organization       | Organization | @relation(fields: [organizationId], references: [id], onUpdate: NoAction)     |

## OrganizationIdentityConfig

Owner: `identity`

| Column                 | Type         | Attributes                                                                                    |
| ---------------------- | ------------ | --------------------------------------------------------------------------------------------- |
| organizationId         | String       | @id @map("organization_id")                                                                   |
| issuer                 | String       |                                                                                               |
| issuerClaimed          | Boolean      | @default(true) @map("issuer_claimed")                                                         |
| jwksUrl                | String?      | @map("jwks_url")                                                                              |
| publicKeysJwks         | Json?        | @map("public_keys_jwks")                                                                      |
| allowedAlgorithms      | String[]     | @default(["RS256", "ES256"]) @map("allowed_algorithms")                                       |
| maxAssertionTtlSeconds | Int          | @default(300) @map("max_assertion_ttl_seconds")                                               |
| status                 | String       | @default("active")                                                                            |
| createdAt              | DateTime     | @default(now()) @map("created_at") @db.Timestamptz(6)                                         |
| updatedAt              | DateTime     | @default(now()) @map("updated_at") @db.Timestamptz(6)                                         |
| jwksCacheVersion       | BigInt       | @default(1) @map("jwks_cache_version")                                                        |
| revision               | BigInt       | @default(1)                                                                                   |
| organization           | Organization | @relation(fields: [organizationId], references: [id], onDelete: NoAction, onUpdate: NoAction) |

## OrganizationInvitation

Owner: `identity`

| Column         | Type         | Attributes                                                                 |
| -------------- | ------------ | -------------------------------------------------------------------------- |
| id             | String       | @id                                                                        |
| organizationId | String       | @map("organization_id")                                                    |
| email          | String       |                                                                            |
| role           | String       |                                                                            |
| invitedBy      | String       | @map("invited_by")                                                         |
| tokenHash      | String       | @unique(map: "organization_invitations_token_hash_key") @map("token_hash") |
| expiresAt      | DateTime     | @map("expires_at") @db.Timestamptz(6)                                      |
| consumedAt     | DateTime?    | @map("consumed_at") @db.Timestamptz(6)                                     |
| createdAt      | DateTime     | @map("created_at") @db.Timestamptz(6)                                      |
| invitedByUser  | UserAccount  | @relation(fields: [invitedBy], references: [id], onUpdate: NoAction)       |
| organization   | Organization | @relation(fields: [organizationId], references: [id], onUpdate: NoAction)  |

## OrganizationMembership

Owner: `identity`

| Column         | Type         | Attributes                                                                |
| -------------- | ------------ | ------------------------------------------------------------------------- |
| organizationId | String       | @map("organization_id")                                                   |
| userAccountId  | String       | @map("user_account_id")                                                   |
| role           | String       |                                                                           |
| status         | String       | @default("active")                                                        |
| createdAt      | DateTime     | @default(now()) @map("created_at") @db.Timestamptz(6)                     |
| updatedAt      | DateTime     | @default(now()) @map("updated_at") @db.Timestamptz(6)                     |
| organization   | Organization | @relation(fields: [organizationId], references: [id], onUpdate: NoAction) |
| userAccount    | UserAccount  | @relation(fields: [userAccountId], references: [id], onUpdate: NoAction)  |

## Organization

Owner: `identity`

| Column                     | Type                        | Attributes                                                                                                                       |
| -------------------------- | --------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| id                         | String                      | @id                                                                                                                              |
| name                       | String                      |                                                                                                                                  |
| status                     | String                      | @default("active")                                                                                                               |
| entitlements               | String[]                    | @default([])                                                                                                                     |
| rateLimitRpm               | Int                         | @default(600) @map("rate_limit_rpm")                                                                                             |
| maxConcurrent              | Int                         | @default(20) @map("max_concurrent")                                                                                              |
| monthlyRequestQuota        | Int?                        | @map("monthly_request_quota")                                                                                                    |
| hardStopOnQuota            | Boolean                     | @default(false) @map("hard_stop_on_quota")                                                                                       |
| createdAt                  | DateTime                    | @default(now()) @map("created_at") @db.Timestamptz(6)                                                                            |
| updatedAt                  | DateTime                    | @default(now()) @map("updated_at") @db.Timestamptz(6)                                                                            |
| createdByUserAccountId     | String?                     | @map("created_by_user_account_id")                                                                                               |
| apiKeys                    | ApiKey[]                    |                                                                                                                                  |
| auditEvents                | OrganizationAuditEvent[]    |                                                                                                                                  |
| billingAdjustments         | BillingAdjustment[]         |                                                                                                                                  |
| billingMonthClosures       | BillingMonthClosure[]       |                                                                                                                                  |
| identityConfig             | OrganizationIdentityConfig? |                                                                                                                                  |
| invitations                | OrganizationInvitation[]    |                                                                                                                                  |
| memberships                | OrganizationMembership[]    |                                                                                                                                  |
| notificationEvents         | NotificationEvent[]         |                                                                                                                                  |
| speakingV2ResultOwnerships | SpeakingV2ResultOwnership[] |                                                                                                                                  |
| createdByUserAccount       | UserAccount?                | @relation("organization_created_by", fields: [createdByUserAccountId], references: [id], onDelete: Restrict, onUpdate: NoAction) |
| legalAcceptances           | LegalAcceptance[]           |                                                                                                                                  |

## PasswordResetToken

Owner: `auth`

| Column        | Type        | Attributes                                                                                                 |
| ------------- | ----------- | ---------------------------------------------------------------------------------------------------------- |
| id            | String      | @id                                                                                                        |
| userAccountId | String      | @unique(map: "password_reset_one_open_token", where: raw("(consumed_at IS NULL)")) @map("user_account_id") |
| tokenHash     | String      | @unique(map: "password_reset_tokens_token_hash_key") @map("token_hash")                                    |
| expiresAt     | DateTime    | @map("expires_at") @db.Timestamptz(6)                                                                      |
| consumedAt    | DateTime?   | @map("consumed_at") @db.Timestamptz(6)                                                                     |
| createdAt     | DateTime    | @map("created_at") @db.Timestamptz(6)                                                                      |
| userAccount   | UserAccount | @relation(fields: [userAccountId], references: [id], onUpdate: NoAction)                                   |

## RefreshToken

Owner: `auth`

| Column        | Type        | Attributes                                                               |
| ------------- | ----------- | ------------------------------------------------------------------------ |
| id            | String      | @id                                                                      |
| familyId      | String      | @map("family_id")                                                        |
| userAccountId | String      | @map("user_account_id")                                                  |
| tokenHash     | String      | @unique(map: "refresh_tokens_token_hash_key") @map("token_hash")         |
| issuedAt      | DateTime    | @map("issued_at") @db.Timestamptz(6)                                     |
| expiresAt     | DateTime    | @map("expires_at") @db.Timestamptz(6)                                    |
| usedAt        | DateTime?   | @map("used_at") @db.Timestamptz(6)                                       |
| revokedAt     | DateTime?   | @map("revoked_at") @db.Timestamptz(6)                                    |
| userAccount   | UserAccount | @relation(fields: [userAccountId], references: [id], onUpdate: NoAction) |

## UserAccessTokenRevocation

Owner: `auth`

| Column             | Type     | Attributes                                      |
| ------------------ | -------- | ----------------------------------------------- |
| issuer             | String   |                                                 |
| jti                | String   |                                                 |
| effectiveExpiresAt | DateTime | @map("effective_expires_at") @db.Timestamptz(6) |

## UserAccountStatusAudit

Owner: `auth`

| Column             | Type         | Attributes                                                                                                               |
| ------------------ | ------------ | ------------------------------------------------------------------------------------------------------------------------ |
| id                 | String       | @id                                                                                                                      |
| userAccountId      | String?      | @map("user_account_id")                                                                                                  |
| actorUserAccountId | String       | @map("actor_user_account_id")                                                                                            |
| actorSource        | String       | @default("legacy_unknown") @map("actor_source")                                                                          |
| action             | String       |                                                                                                                          |
| reason             | String?      |                                                                                                                          |
| fromStatus         | String?      | @map("from_status")                                                                                                      |
| toStatus           | String?      | @map("to_status")                                                                                                        |
| requestId          | String       | @map("request_id")                                                                                                       |
| occurredAt         | DateTime     | @map("occurred_at") @db.Timestamptz(6)                                                                                   |
| userAccount        | UserAccount? | @relation("target_status_audits", fields: [userAccountId], references: [id], onDelete: Restrict, onUpdate: NoAction)     |
| actor              | UserAccount  | @relation("actor_status_audits", fields: [actorUserAccountId], references: [id], onDelete: Restrict, onUpdate: NoAction) |

## UserAccountErasureWorkflow

Owner: `auth`

| Column        | Type                             | Attributes                                                                                                                                     |
| ------------- | -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| operationId   | String                           | @id @map("operation_id")                                                                                                                       |
| userAccountId | String                           | @unique(map: "user_account_erasure_workflows_account_key") @map("user_account_id")                                                             |
| status        | String                           | @default("accepted")                                                                                                                           |
| createdAt     | DateTime                         | @default(now()) @map("created_at") @db.Timestamptz(6)                                                                                          |
| updatedAt     | DateTime                         | @default(now()) @map("updated_at") @db.Timestamptz(6)                                                                                          |
| completedAt   | DateTime?                        | @map("completed_at") @db.Timestamptz(6)                                                                                                        |
| userAccount   | UserAccount                      | @relation(fields: [userAccountId], references: [id], onDelete: Restrict, onUpdate: NoAction, map: "user_account_erasure_workflows_account_fk") |
| steps         | UserAccountErasureWorkflowStep[] |                                                                                                                                                |

## UserAccountErasureWorkflowStep

Owner: `auth`

| Column             | Type                       | Attributes                                                                                                                                        |
| ------------------ | -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| operationId        | String                     | @map("operation_id")                                                                                                                              |
| stepName           | String                     | @map("step_name")                                                                                                                                 |
| status             | String                     | @default("pending")                                                                                                                               |
| attempts           | Int                        | @default(0)                                                                                                                                       |
| lastErrorCode      | String?                    | @map("last_error_code")                                                                                                                           |
| completionEvidence | Json?                      | @map("completion_evidence")                                                                                                                       |
| claimToken         | BigInt                     | @default(0) @map("claim_token")                                                                                                                   |
| claimedBy          | String?                    | @map("claimed_by")                                                                                                                                |
| leaseExpiresAt     | DateTime?                  | @map("lease_expires_at") @db.Timestamptz(6)                                                                                                       |
| createdAt          | DateTime                   | @default(now()) @map("created_at") @db.Timestamptz(6)                                                                                             |
| updatedAt          | DateTime                   | @default(now()) @map("updated_at") @db.Timestamptz(6)                                                                                             |
| workflow           | UserAccountErasureWorkflow | @relation(fields: [operationId], references: [operationId], onDelete: Cascade, onUpdate: NoAction, map: "user_account_erasure_steps_workflow_fk") |

## EndUserErasureWorkflow

Owner: `privacy`

| Column         | Type                 | Attributes                                                  |
| -------------- | -------------------- | ----------------------------------------------------------- |
| operationId    | String               | @id @map("operation_id")                                    |
| organizationId | String               | @map("organization_id")                                     |
| endUserId      | String               | @map("end_user_id")                                         |
| status         | String               | @default("in_progress")                                     |
| reason         | String               |                                                             |
| requestedBy    | String               | @map("requested_by")                                        |
| fenceStartedAt | DateTime             | @default(now()) @map("fence_started_at") @db.Timestamptz(6) |
| createdAt      | DateTime             | @default(now()) @map("created_at") @db.Timestamptz(6)       |
| updatedAt      | DateTime             | @default(now()) @map("updated_at") @db.Timestamptz(6)       |
| completedAt    | DateTime?            | @map("completed_at") @db.Timestamptz(6)                     |
| abandonActor   | String?              | @map("abandon_actor")                                       |
| abandonReason  | String?              | @map("abandon_reason")                                      |
| resumeActor    | String?              | @map("resume_actor")                                        |
| resumeReason   | String?              | @map("resume_reason")                                       |
| steps          | EndUserErasureStep[] |                                                             |

## EndUserErasureStep

Owner: `privacy`

| Column             | Type                   | Attributes                                                                                                                                    |
| ------------------ | ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| operationId        | String                 | @map("operation_id")                                                                                                                          |
| environment        | String                 |                                                                                                                                               |
| stepName           | String                 | @map("step_name")                                                                                                                             |
| status             | String                 | @default("pending")                                                                                                                           |
| attempts           | Int                    | @default(0)                                                                                                                                   |
| lastErrorCode      | String?                | @map("last_error_code")                                                                                                                       |
| completionEvidence | Json?                  | @map("completion_evidence")                                                                                                                   |
| cursor             | Json?                  |                                                                                                                                               |
| claimToken         | BigInt                 | @default(0) @map("claim_token")                                                                                                               |
| claimedBy          | String?                | @map("claimed_by")                                                                                                                            |
| leaseExpiresAt     | DateTime?              | @map("lease_expires_at") @db.Timestamptz(6)                                                                                                   |
| notBefore          | DateTime?              | @map("not_before") @db.Timestamptz(6)                                                                                                         |
| createdAt          | DateTime               | @default(now()) @map("created_at") @db.Timestamptz(6)                                                                                         |
| updatedAt          | DateTime               | @default(now()) @map("updated_at") @db.Timestamptz(6)                                                                                         |
| workflow           | EndUserErasureWorkflow | @relation(fields: [operationId], references: [operationId], onDelete: Cascade, onUpdate: NoAction, map: "end_user_erasure_steps_workflow_fk") |

## SandboxDispatchReservation

Owner: `gateway`

| Column         | Type      | Attributes                                            |
| -------------- | --------- | ----------------------------------------------------- |
| requestId      | String    | @id @map("request_id")                                |
| apiKeyId       | String?   | @map("api_key_id")                                    |
| organizationId | String    | @map("organization_id")                               |
| pool           | String    | @default("customer")                                  |
| monthStart     | DateTime  | @map("month_start") @db.Date                          |
| status         | String    | @default("reserved")                                  |
| createdAt      | DateTime  | @default(now()) @map("created_at") @db.Timestamptz(6) |
| releasedAt     | DateTime? | @map("released_at") @db.Timestamptz(6)                |

## SandboxAllowanceDefault

Owner: `gateway`

| Column     | Type     | Attributes                       |
| ---------- | -------- | -------------------------------- |
| monthStart | DateTime | @id @map("month_start") @db.Date |
| allowance  | Int      | @map("allowance")                |

## SandboxAllowanceOverride

Owner: `gateway`

| Column         | Type     | Attributes                   |
| -------------- | -------- | ---------------------------- |
| organizationId | String   | @map("organization_id")      |
| monthStart     | DateTime | @map("month_start") @db.Date |
| allowance      | Int      | @map("allowance")            |

## PublicApiMajorUsage

Owner: `metering`

| Column         | Type     | Attributes                              |
| -------------- | -------- | --------------------------------------- |
| usageDay       | DateTime | @map("usage_day") @db.Date              |
| environment    | String   |                                         |
| major          | Int      |                                         |
| organizationId | String   | @default("") @map("organization_id")    |
| requestCount   | BigInt   | @default(0) @map("request_count")       |
| failureCount   | BigInt   | @default(0) @map("failure_count")       |
| lastSeenAt     | DateTime | @map("last_seen_at") @db.Timestamptz(6) |

## PublicApiMajorUsageCoverage

Owner: `metering`

| Column           | Type                                 | Attributes                                    |
| ---------------- | ------------------------------------ | --------------------------------------------- |
| processId        | String                               | @id @map("process_id") @db.Uuid               |
| environment      | String                               |                                               |
| startedAt        | DateTime                             | @map("started_at") @db.Timestamptz(6)         |
| coveredThrough   | DateTime                             | @map("covered_through") @db.Timestamptz(6)    |
| stoppedCleanlyAt | DateTime?                            | @map("stopped_cleanly_at") @db.Timestamptz(6) |
| appliedBatch     | BigInt                               | @default(0) @map("applied_batch")             |
| droppedIntervals | PublicApiMajorUsageDroppedInterval[] |                                               |

## PublicApiMajorUsageDroppedInterval

Owner: `metering`

| Column         | Type                        | Attributes                                                                                                                                                |
| -------------- | --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| processId      | String                      | @map("process_id") @db.Uuid                                                                                                                               |
| batch          | BigInt                      |                                                                                                                                                           |
| environment    | String                      |                                                                                                                                                           |
| droppedFrom    | DateTime                    | @map("dropped_from") @db.Timestamptz(6)                                                                                                                   |
| droppedThrough | DateTime                    | @map("dropped_through") @db.Timestamptz(6)                                                                                                                |
| coverage       | PublicApiMajorUsageCoverage | @relation(fields: [processId], references: [processId], onDelete: Cascade, onUpdate: NoAction, map: "public_api_major_usage_dropped_interval_process_fk") |

## PublicApiMajorUnattributedUsage

Owner: `metering`

| Column       | Type     | Attributes                        |
| ------------ | -------- | --------------------------------- |
| usageDay     | DateTime | @map("usage_day") @db.Date        |
| environment  | String   |                                   |
| major        | Int      |                                   |
| callerKind   | String   | @map("caller_kind")               |
| requestCount | BigInt   | @default(0) @map("request_count") |
| failureCount | BigInt   | @default(0) @map("failure_count") |

## DispatchAttempt

Owner: `metering`

| Column         | Type      | Attributes                               |
| -------------- | --------- | ---------------------------------------- |
| attemptId      | String    | @id @map("attempt_id") @db.Uuid          |
| requestId      | String    | @map("request_id")                       |
| organizationId | String    | @map("organization_id")                  |
| operation      | String    |                                          |
| environment    | String    | @default("production")                   |
| createdAt      | DateTime  | @map("created_at") @db.Timestamptz(6)    |
| unknownAfter   | DateTime  | @map("unknown_after") @db.Timestamptz(6) |
| outcome        | String?   |                                          |
| settledAt      | DateTime? | @map("settled_at") @db.Timestamptz(6)    |

## OperationSuspension

Owner: `gateway`

| Column      | Type     | Attributes                            |
| ----------- | -------- | ------------------------------------- |
| operation   | String   |                                       |
| environment | String   |                                       |
| suspended   | Boolean  | @default(false)                       |
| revision    | BigInt   | @default(1)                           |
| updatedAt   | DateTime | @map("updated_at") @db.Timestamptz(6) |

## OperationSuspensionAudit

Owner: `gateway`

| Column             | Type        | Attributes                                                                                        |
| ------------------ | ----------- | ------------------------------------------------------------------------------------------------- |
| id                 | String      | @id @db.Uuid                                                                                      |
| operation          | String      |                                                                                                   |
| environment        | String      |                                                                                                   |
| previousState      | String      | @map("previous_state")                                                                            |
| newState           | String      | @map("new_state")                                                                                 |
| reason             | String      |                                                                                                   |
| actorUserAccountId | String      | @map("actor_user_account_id")                                                                     |
| actorSource        | String      | @map("actor_source")                                                                              |
| requestId          | String      | @map("request_id")                                                                                |
| occurredAt         | DateTime    | @map("occurred_at") @db.Timestamptz(6)                                                            |
| actor              | UserAccount | @relation(fields: [actorUserAccountId], references: [id], onDelete: Restrict, onUpdate: NoAction) |

## SpeakingAudioAsset

Owner: `speaking`

| Column                | Type     | Attributes                                                              |
| --------------------- | -------- | ----------------------------------------------------------------------- |
| id                    | String   | @id                                                                     |
| organizationId        | String   | @map("organization_id")                                                 |
| endUserId             | String   | @map("end_user_id")                                                     |
| environment           | String   |                                                                         |
| objectKey             | String   | @unique(map: "speaking_audio_assets_object_key_key") @map("object_key") |
| contentType           | String   | @map("content_type")                                                    |
| byteSize              | Int      | @map("byte_size")                                                       |
| acceptedAt            | DateTime | @map("accepted_at") @db.Timestamptz(6)                                  |
| retentionExpiresAt    | DateTime | @map("retention_expires_at") @db.Timestamptz(6)                         |
| stagingCleanupPending | Boolean  | @default(false) @map("staging_cleanup_pending")                         |

## SpeakingAudioPublicationProtocol

Owner: `speaking`

| Column      | Type      | Attributes                              |
| ----------- | --------- | --------------------------------------- |
| id          | Boolean   | @id @default(true)                      |
| activatedAt | DateTime? | @map("activated_at") @db.Timestamptz(6) |

## SpeakingAudioPublicationReservation

Owner: `speaking`

| Column                | Type      | Attributes                                                                                |
| --------------------- | --------- | ----------------------------------------------------------------------------------------- |
| id                    | String    | @id                                                                                       |
| assetId               | String    | @map("asset_id")                                                                          |
| organizationId        | String    | @map("organization_id")                                                                   |
| endUserId             | String    | @map("end_user_id")                                                                       |
| environment           | String    |                                                                                           |
| objectKey             | String    | @unique(map: "speaking_audio_publication_reservations_object_key_key") @map("object_key") |
| status                | String    | @default("active")                                                                        |
| createdAt             | DateTime  | @map("created_at") @db.Timestamptz(6)                                                     |
| expiresAt             | DateTime  | @map("expires_at") @db.Timestamptz(6)                                                     |
| cleanupClaimId        | String?   | @map("cleanup_claim_id")                                                                  |
| cleanupClaimExpiresAt | DateTime? | @map("cleanup_claim_expires_at") @db.Timestamptz(6)                                       |
| lastCleanedAt         | DateTime? | @map("last_cleaned_at") @db.Timestamptz(6)                                                |

## SpeakingGradingJob

Owner: `speaking`

| Column                 | Type      | Attributes                                            |
| ---------------------- | --------- | ----------------------------------------------------- |
| jobId                  | String    | @id @map("job_id")                                    |
| organizationId         | String    | @map("organization_id")                               |
| endUserId              | String    | @map("end_user_id")                                   |
| environment            | String    |                                                       |
| identityMode           | String    | @map("identity_mode")                                 |
| apiKeyId               | String    | @map("api_key_id")                                    |
| maxConcurrent          | Int       | @map("max_concurrent")                                |
| quotaTracked           | Boolean   | @map("quota_tracked")                                 |
| quotaUnverified        | Boolean   | @map("quota_unverified")                              |
| quotaReservationActive | Boolean   | @default(false) @map("quota_reservation_active")      |
| audioAssetId           | String    | @map("audio_asset_id")                                |
| part                   | Int       |                                                       |
| questionId             | String    | @map("question_id")                                   |
| promptText             | String?   | @map("prompt_text")                                   |
| testType               | String?   | @map("test_type")                                     |
| testCode               | String?   | @map("test_code")                                     |
| partResultId           | String?   | @map("part_result_id")                                |
| idempotencyKey         | String?   | @map("idempotency_key")                               |
| idempotencyFingerprint | Bytes?    | @map("idempotency_fingerprint")                       |
| status                 | String    | @default("queued")                                    |
| leaseExpiresAt         | DateTime? | @map("lease_expires_at") @db.Timestamptz(6)           |
| dispatchStartedAt      | DateTime? | @map("dispatch_started_at") @db.Timestamptz(6)        |
| result                 | Json?     | @db.JsonB                                             |
| meteringEvidence       | Json?     | @db.JsonB @map("metering_evidence")                   |
| errorCode              | String?   | @map("error_code")                                    |
| errorMessage           | String?   | @map("error_message")                                 |
| errorRetryable         | Boolean?  | @map("error_retryable")                               |
| createdAt              | DateTime  | @default(now()) @map("created_at") @db.Timestamptz(6) |
| completedAt            | DateTime? | @map("completed_at") @db.Timestamptz(6)               |

## SpeakingV2ResultOwnership

Owner: `speaking`

| Column         | Type         | Attributes                                                                                    |
| -------------- | ------------ | --------------------------------------------------------------------------------------------- |
| organizationId | String       | @map("organization_id")                                                                       |
| environment    | String       |                                                                                               |
| endUserId      | String       | @map("end_user_id")                                                                           |
| kind           | String       |                                                                                               |
| id             | String       |                                                                                               |
| recordedAt     | DateTime     | @default(now()) @map("recorded_at") @db.Timestamptz(6)                                        |
| organization   | Organization | @relation(fields: [organizationId], references: [id], onDelete: Restrict, onUpdate: NoAction) |

## SpeakingAudioUploadIntent

Owner: `speaking`

| Column                | Type      | Attributes                                                                      |
| --------------------- | --------- | ------------------------------------------------------------------------------- |
| id                    | String    | @id                                                                             |
| organizationId        | String    | @map("organization_id")                                                         |
| endUserId             | String    | @map("end_user_id")                                                             |
| environment           | String    |                                                                                 |
| objectKey             | String    | @unique(map: "speaking_audio_upload_intents_object_key_key") @map("object_key") |
| contentType           | String    | @map("content_type")                                                            |
| byteSize              | Int       | @map("byte_size")                                                               |
| status                | String    | @default("open")                                                                |
| createdAt             | DateTime  | @map("created_at") @db.Timestamptz(6)                                           |
| expiresAt             | DateTime  | @map("expires_at") @db.Timestamptz(6)                                           |
| cleanupClaimId        | String?   | @map("cleanup_claim_id")                                                        |
| cleanupClaimExpiresAt | DateTime? | @map("cleanup_claim_expires_at") @db.Timestamptz(6)                             |

## WritingPracticeSessionAssignment

Owner: `gateway`

| Column         | Type    | Attributes              |
| -------------- | ------- | ----------------------- |
| sessionKey     | String  | @id @map("session_key") |
| organizationId | String  | @map("organization_id") |
| endUserId      | String  | @map("end_user_id")     |
| useDev         | Boolean | @map("use_dev")         |

## WritingPracticeDevControl

Owner: `gateway`

| Column | Type    | Attributes |
| ------ | ------- | ---------- |
| id     | BigInt  | @id        |
| paused | Boolean |            |

## WritingPracticeDevAttempt

Owner: `gateway`

| Column    | Type     | Attributes                                            |
| --------- | -------- | ----------------------------------------------------- |
| id        | String   | @id @db.Uuid                                          |
| createdAt | DateTime | @default(now()) @map("created_at") @db.Timestamptz(6) |

## WritingChartUpload

Owner: `writing`

| Column                         | Type      | Attributes                                                                    |
| ------------------------------ | --------- | ----------------------------------------------------------------------------- |
| id                             | String    | @id                                                                           |
| organizationId                 | String    | @map("organization_id")                                                       |
| endUserId                      | String    | @map("end_user_id")                                                           |
| environment                    | String    |                                                                               |
| stagingKey                     | String    | @unique(map: "writing_chart_uploads_staging_key_key") @map("staging_key")     |
| publishedKey                   | String    | @unique(map: "writing_chart_uploads_published_key_key") @map("published_key") |
| contentType                    | String    | @map("content_type")                                                          |
| byteSize                       | Int       | @map("byte_size")                                                             |
| status                         | String    | @default("open")                                                              |
| imageUrl                       | String?   | @map("image_url")                                                             |
| createdAt                      | DateTime  | @map("created_at") @db.Timestamptz(6)                                         |
| expiresAt                      | DateTime  | @map("expires_at") @db.Timestamptz(6)                                         |
| publishedAt                    | DateTime? | @map("published_at") @db.Timestamptz(6)                                       |
| retentionExpiresAt             | DateTime? | @map("retention_expires_at") @db.Timestamptz(6)                               |
| publicationStartedAt           | DateTime? | @map("publication_started_at") @db.Timestamptz(6)                             |
| publicationUnresolvedAt        | DateTime? | @map("publication_unresolved_at") @db.Timestamptz(6)                          |
| publicationUnresolvedAttemptAt | DateTime? | @map("publication_unresolved_attempt_at") @db.Timestamptz(6)                  |
| generationKey                  | String?   | @map("generation_key")                                                        |

## WritingChartRevocationAudit

Owner: `writing`

| Column             | Type        | Attributes                                                                                        |
| ------------------ | ----------- | ------------------------------------------------------------------------------------------------- |
| id                 | String      | @id                                                                                               |
| assetId            | String      | @map("asset_id")                                                                                  |
| actorUserAccountId | String      | @map("actor_user_account_id")                                                                     |
| actorSource        | String      | @default("legacy_unknown") @map("actor_source")                                                   |
| occurredAt         | DateTime    | @map("occurred_at") @db.Timestamptz(6)                                                            |
| phase              | String      |                                                                                                   |
| originOutcome      | String?     | @map("origin_outcome")                                                                            |
| edgeOutcome        | String?     | @map("edge_outcome")                                                                              |
| edgeStatus         | Int?        | @map("edge_status")                                                                               |
| actor              | UserAccount | @relation(fields: [actorUserAccountId], references: [id], onDelete: Restrict, onUpdate: NoAction) |

## WritingPracticeExercise

Owner: `writing`

| Column                 | Type                           | Attributes                                            |
| ---------------------- | ------------------------------ | ----------------------------------------------------- |
| exerciseId             | String                         | @id @map("exercise_id")                               |
| environment            | String                         |                                                       |
| organizationId         | String                         | @map("organization_id")                               |
| endUserId              | String                         | @map("end_user_id")                                   |
| sessionId              | String?                        | @map("session_id")                                    |
| exerciseIndex          | Int?                           | @map("exercise_index")                                |
| meta                   | Json                           |                                                       |
| exercise               | Json                           |                                                       |
| plannedTypes           | Json                           | @map("planned_types")                                 |
| createdAt              | DateTime                       | @default(now()) @map("created_at") @db.Timestamptz(6) |
| attempts               | WritingPracticeAttempt[]       |                                                       |
| grades                 | WritingPracticeGrade[]         |                                                       |
| embedSessions          | WritingEmbedSession[]          |                                                       |
| embedGradeReservations | WritingEmbedGradeReservation[] |                                                       |

## WritingPracticeAttempt

Owner: `writing`

| Column            | Type                    | Attributes                                                                                       |
| ----------------- | ----------------------- | ------------------------------------------------------------------------------------------------ |
| attemptId         | String                  | @id @map("attempt_id")                                                                           |
| exerciseId        | String                  | @map("exercise_id")                                                                              |
| exercise          | WritingPracticeExercise | @relation(fields: [exerciseId], references: [exerciseId], onDelete: Cascade, onUpdate: NoAction) |
| environment       | String                  |                                                                                                  |
| organizationId    | String                  | @map("organization_id")                                                                          |
| endUserId         | String                  | @map("end_user_id")                                                                              |
| answersFormat     | String                  | @map("answers_format")                                                                           |
| answers           | Json                    |                                                                                                  |
| reportedScore     | Json?                   | @map("reported_score")                                                                           |
| verifiedScore     | Json?                   | @map("verified_score")                                                                           |
| aggregateTenths   | Int?                    | @map("aggregate_tenths")                                                                         |
| gradeVerification | Json?                   | @map("grade_verification")                                                                       |
| durationMs        | Int?                    | @map("duration_ms")                                                                              |
| completedAt       | String?                 | @map("completed_at")                                                                             |
| serverReceiptTime | DateTime                | @map("server_receipt_time") @db.Timestamptz(6)                                                   |
| status            | String                  |                                                                                                  |
| fromEmbedSession  | Boolean                 | @default(false) @map("from_embed_session")                                                       |

## WritingPracticeGrade

Owner: `writing`

| Column         | Type                    | Attributes                                                                                       |
| -------------- | ----------------------- | ------------------------------------------------------------------------------------------------ |
| gradeId        | String                  | @id @map("grade_id")                                                                             |
| exerciseId     | String                  | @map("exercise_id")                                                                              |
| exercise       | WritingPracticeExercise | @relation(fields: [exerciseId], references: [exerciseId], onDelete: Cascade, onUpdate: NoAction) |
| environment    | String                  |                                                                                                  |
| organizationId | String                  | @map("organization_id")                                                                          |
| endUserId      | String                  | @map("end_user_id")                                                                              |
| questionNo     | Int                     | @map("question_no")                                                                              |
| answerSha256   | String                  | @map("answer_sha256")                                                                            |
| outcome        | String                  |                                                                                                  |
| score          | Int?                    |                                                                                                  |
| feedback       | String?                 |                                                                                                  |
| errorCode      | String?                 | @map("error_code")                                                                               |
| errorRetryable | Boolean?                | @map("error_retryable")                                                                          |
| createdAt      | DateTime                | @map("created_at") @db.Timestamptz(6)                                                            |

## WritingEmbedConfig

Owner: `writing`

| Column         | Type     | Attributes                                            |
| -------------- | -------- | ----------------------------------------------------- |
| embedId        | String   | @id @map("embed_id")                                  |
| organizationId | String   | @map("organization_id")                               |
| environment    | String   |                                                       |
| origins        | String[] |                                                       |
| createdAt      | DateTime | @default(now()) @map("created_at") @db.Timestamptz(6) |
| updatedAt      | DateTime | @default(now()) @map("updated_at") @db.Timestamptz(6) |

## WritingEmbedSession

Owner: `writing`

| Column         | Type                    | Attributes                                                                                       |
| -------------- | ----------------------- | ------------------------------------------------------------------------------------------------ |
| tokenHash      | String                  | @id @map("token_hash")                                                                           |
| apiKeyHash     | String                  | @map("api_key_hash")                                                                             |
| environment    | String                  |                                                                                                  |
| organizationId | String                  | @map("organization_id")                                                                          |
| endUserId      | String                  | @map("end_user_id")                                                                              |
| exerciseId     | String                  | @map("exercise_id")                                                                              |
| exercise       | WritingPracticeExercise | @relation(fields: [exerciseId], references: [exerciseId], onDelete: Cascade, onUpdate: NoAction) |
| embedId        | String                  | @map("embed_id")                                                                                 |
| parentOrigin   | String                  | @map("parent_origin")                                                                            |
| expiresAt      | DateTime                | @map("expires_at") @db.Timestamptz(6)                                                            |
| createdAt      | DateTime                | @default(now()) @map("created_at") @db.Timestamptz(6)                                            |

## WritingEmbedGradeReservation

Owner: `writing`

| Column         | Type                    | Attributes                                                                                       |
| -------------- | ----------------------- | ------------------------------------------------------------------------------------------------ |
| reservationId  | String                  | @id @map("reservation_id")                                                                       |
| exerciseId     | String                  | @map("exercise_id")                                                                              |
| exercise       | WritingPracticeExercise | @relation(fields: [exerciseId], references: [exerciseId], onDelete: Cascade, onUpdate: NoAction) |
| environment    | String                  |                                                                                                  |
| organizationId | String                  | @map("organization_id")                                                                          |
| endUserId      | String                  | @map("end_user_id")                                                                              |
| questionNo     | Int                     | @map("question_no")                                                                              |
| state          | String                  |                                                                                                  |
| reservedAt     | DateTime                | @map("reserved_at") @db.Timestamptz(6)                                                           |
| expiresAt      | DateTime                | @map("expires_at") @db.Timestamptz(6)                                                            |
| consumedAt     | DateTime?               | @map("consumed_at") @db.Timestamptz(6)                                                           |

## UsageRecord

Owner: `metering`

| Column           | Type      | Attributes                                            |
| ---------------- | --------- | ----------------------------------------------------- |
| requestId        | String    | @id @map("request_id")                                |
| organizationId   | String    | @map("organization_id")                               |
| apiKeyId         | String    | @map("api_key_id")                                    |
| actorId          | String?   | @map("actor_id")                                      |
| service          | String    |                                                       |
| operation        | String    |                                                       |
| environment      | String    |                                                       |
| outcome          | String    |                                                       |
| httpStatus       | Int       | @map("http_status")                                   |
| errorCode        | String?   | @map("error_code")                                    |
| billableRequests | Int       | @default(0) @map("billable_requests")                 |
| inputTokens      | Int?      | @map("input_tokens")                                  |
| outputTokens     | Int?      | @map("output_tokens")                                 |
| totalTokens      | Int?      | @map("total_tokens")                                  |
| models           | Json?     |                                                       |
| meteringStatus   | String    | @map("metering_status")                               |
| totalMs          | Int       | @map("total_ms")                                      |
| downstreamMs     | Int?      | @map("downstream_ms")                                 |
| aiProcessingMs   | Int?      | @map("ai_processing_ms")                              |
| createdAt        | DateTime  | @default(now()) @map("created_at") @db.Timestamptz(6) |
| billingBasis     | String    | @default("response") @map("billing_basis")            |
| recoveredAt      | DateTime? | @map("recovered_at") @db.Timestamptz(6)               |

## UndeliveredResponse

Owner: `metering`

| Column         | Type     | Attributes                                            |
| -------------- | -------- | ----------------------------------------------------- |
| requestId      | String   | @id @map("request_id")                                |
| organizationId | String   | @map("organization_id")                               |
| operation      | String   |                                                       |
| createdAt      | DateTime | @default(now()) @map("created_at") @db.Timestamptz(6) |

## UserAccount

Owner: `auth`

| Column                           | Type                          | Attributes                                   |
| -------------------------------- | ----------------------------- | -------------------------------------------- |
| id                               | String                        | @id                                          |
| username                         | String                        | @unique(map: "user_accounts_username_key")   |
| status                           | String                        |                                              |
| emailVerifiedAt                  | DateTime?                     | @map("email_verified_at") @db.Timestamptz(6) |
| createdAt                        | DateTime                      | @map("created_at") @db.Timestamptz(6)        |
| updatedAt                        | DateTime                      | @map("updated_at") @db.Timestamptz(6)        |
| authIdentities                   | AuthIdentity[]                |                                              |
| createdOrganizations             | Organization[]                | @relation("organization_created_by")         |
| auditEvents                      | OrganizationAuditEvent[]      |                                              |
| emailVerificationTokens          | EmailVerificationToken?       |                                              |
| invitations                      | OrganizationInvitation[]      |                                              |
| memberships                      | OrganizationMembership[]      |                                              |
| passwordResetTokens              | PasswordResetToken?           |                                              |
| refreshTokens                    | RefreshToken[]                |                                              |
| avatar                           | UserAvatar?                   |                                              |
| avatarUploadGrants               | UserAvatarUploadGrant[]       |                                              |
| avatarAudits                     | UserAvatarAudit[]             |                                              |
| mfaFactor                        | UserMfaFactor?                |                                              |
| mfaRecoveryCodes                 | UserMfaRecoveryCode[]         |                                              |
| webSessions                      | WebSession[]                  |                                              |
| erasureWorkflows                 | UserAccountErasureWorkflow[]  |                                              |
| writingChartRevocationAudits     | WritingChartRevocationAudit[] |                                              |
| operationSuspensionAuditsAsActor | OperationSuspensionAudit[]    |                                              |
| statusAuditsAsTarget             | UserAccountStatusAudit[]      | @relation("target_status_audits")            |
| statusAuditsAsActor              | UserAccountStatusAudit[]      | @relation("actor_status_audits")             |
| apiKeysCreated                   | ApiKey[]                      | @relation("ApiKeyCreatedBy")                 |
| apiKeysLastRotated               | ApiKey[]                      | @relation("ApiKeyLastRotatedBy")             |
| legalAcceptances                 | LegalAcceptance[]             |                                              |

## LegalAcceptance

Owner: `auth`

| Column          | Type          | Attributes                                                                                    |
| --------------- | ------------- | --------------------------------------------------------------------------------------------- |
| id              | String        | @id                                                                                           |
| userAccountId   | String        | @map("user_account_id")                                                                       |
| organizationId  | String?       | @map("organization_id")                                                                       |
| scope           | String        |                                                                                               |
| documentKind    | String        | @map("document_kind")                                                                         |
| documentVersion | String        | @map("document_version")                                                                      |
| acceptedAt      | DateTime      | @map("accepted_at") @db.Timestamptz(6)                                                        |
| userAccount     | UserAccount   | @relation(fields: [userAccountId], references: [id], onDelete: Restrict, onUpdate: NoAction)  |
| organization    | Organization? | @relation(fields: [organizationId], references: [id], onDelete: Restrict, onUpdate: NoAction) |

## UserAvatar

Owner: `avatar`

| Column        | Type        | Attributes                                                               |
| ------------- | ----------- | ------------------------------------------------------------------------ |
| id            | String      | @id                                                                      |
| userAccountId | String      | @unique(map: "user_avatars_one_per_account") @map("user_account_id")     |
| objectKey     | String      | @unique(map: "user_avatars_object_key_key") @map("object_key")           |
| contentType   | String      | @map("content_type")                                                     |
| byteSize      | Int         | @map("byte_size")                                                        |
| acceptedAt    | DateTime    | @map("accepted_at") @db.Timestamptz(6)                                   |
| userAccount   | UserAccount | @relation(fields: [userAccountId], references: [id], onUpdate: NoAction) |

## AvatarPendingPublication

Owner: `avatar`

| Column    | Type     | Attributes                                            |
| --------- | -------- | ----------------------------------------------------- |
| objectKey | String   | @id @map("object_key")                                |
| startedAt | DateTime | @default(now()) @map("started_at") @db.Timestamptz(6) |

## UserAvatarUploadGrant

Owner: `avatar`

| Column        | Type        | Attributes                                                                                  |
| ------------- | ----------- | ------------------------------------------------------------------------------------------- |
| id            | String      | @id                                                                                         |
| userAccountId | String      | @map("user_account_id")                                                                     |
| objectKey     | String      | @unique(map: "user_avatar_upload_grants_object_key_key") @map("object_key")                 |
| status        | String      | @default("open")                                                                            |
| createdAt     | DateTime    | @map("created_at") @db.Timestamptz(6)                                                       |
| expiresAt     | DateTime    | @map("expires_at") @db.Timestamptz(6)                                                       |
| userAccount   | UserAccount | @relation(fields: [userAccountId], references: [id], onDelete: Cascade, onUpdate: NoAction) |

## UserAvatarAudit

Owner: `avatar`

| Column        | Type        | Attributes                                                                                   |
| ------------- | ----------- | -------------------------------------------------------------------------------------------- |
| id            | String      | @id                                                                                          |
| userAccountId | String      | @map("user_account_id")                                                                      |
| actorSource   | String      | @map("actor_source")                                                                         |
| action        | String      |                                                                                              |
| assetId       | String      | @map("asset_id")                                                                             |
| requestId     | String      | @map("request_id")                                                                           |
| occurredAt    | DateTime    | @map("occurred_at") @db.Timestamptz(6)                                                       |
| userAccount   | UserAccount | @relation(fields: [userAccountId], references: [id], onDelete: Restrict, onUpdate: NoAction) |

## UserMfaFactor

Owner: `auth`

| Column                | Type        | Attributes                                                                   |
| --------------------- | ----------- | ---------------------------------------------------------------------------- |
| factorId              | String      | @id @map("factor_id")                                                        |
| userAccountId         | String      | @unique(map: "user_mfa_factors_user_account_id_key") @map("user_account_id") |
| secretKeyId           | String      | @map("secret_key_id")                                                        |
| secretCiphertext      | String      | @map("secret_ciphertext")                                                    |
| status                | String      |                                                                              |
| lastTotpStep          | BigInt?     | @map("last_totp_step")                                                       |
| recoveryCodesRevision | BigInt      | @default(0) @map("recovery_codes_revision")                                  |
| createdAt             | DateTime    | @map("created_at") @db.Timestamptz(6)                                        |
| updatedAt             | DateTime    | @map("updated_at") @db.Timestamptz(6)                                        |
| userAccount           | UserAccount | @relation(fields: [userAccountId], references: [id], onUpdate: NoAction)     |

## UserMfaRecoveryCode

Owner: `auth`

| Column        | Type        | Attributes                                                               |
| ------------- | ----------- | ------------------------------------------------------------------------ |
| userAccountId | String      | @map("user_account_id")                                                  |
| codeHash      | String      | @map("code_hash")                                                        |
| createdAt     | DateTime    | @map("created_at") @db.Timestamptz(6)                                    |
| consumedAt    | DateTime?   | @map("consumed_at") @db.Timestamptz(6)                                   |
| userAccount   | UserAccount | @relation(fields: [userAccountId], references: [id], onUpdate: NoAction) |

## WebSession

Owner: `auth`

| Column        | Type        | Attributes                                                               |
| ------------- | ----------- | ------------------------------------------------------------------------ |
| id            | String      | @id                                                                      |
| userAccountId | String      | @map("user_account_id")                                                  |
| tokenHash     | String      | @unique(map: "web_sessions_token_hash_key") @map("token_hash")           |
| createdAt     | DateTime    | @map("created_at") @db.Timestamptz(6)                                    |
| expiresAt     | DateTime    | @map("expires_at") @db.Timestamptz(6)                                    |
| lastRenewedAt | DateTime    | @map("last_renewed_at") @db.Timestamptz(6)                               |
| revokedAt     | DateTime?   | @map("revoked_at") @db.Timestamptz(6)                                    |
| proofKeyJkt   | String?     | @map("proof_key_jkt")                                                    |
| userAccount   | UserAccount | @relation(fields: [userAccountId], references: [id], onUpdate: NoAction) |

## SecurityJournal

Owner: `persistence`

| Column         | Type      | Attributes                                                                        |
| -------------- | --------- | --------------------------------------------------------------------------------- |
| id             | String    | @id                                                                               |
| act            | String    |                                                                                   |
| organizationId | String?   | @map("organization_id")                                                           |
| userAccountId  | String?   | @map("user_account_id")                                                           |
| recordedAt     | DateTime  | @default(dbgenerated("clock_timestamp()")) @map("recorded_at") @db.Timestamptz(6) |
| state          | Json      |                                                                                   |
| shippedAt      | DateTime? | @map("shipped_at") @db.Timestamptz(6)                                             |

## BillingAdjustment

Owner: `metering`

| Column         | Type         | Attributes                                                                                    |
| -------------- | ------------ | --------------------------------------------------------------------------------------------- |
| id             | String       | @id                                                                                           |
| organizationId | String       | @map("organization_id")                                                                       |
| billingMonth   | DateTime     | @map("billing_month") @db.Date                                                                |
| operation      | String       |                                                                                               |
| requests       | Int          |                                                                                               |
| reason         | String       |                                                                                               |
| corrects       | Json         |                                                                                               |
| actor          | String       |                                                                                               |
| actorSource    | String       | @default("legacy_unknown") @map("actor_source")                                               |
| createdAt      | DateTime     | @default(now()) @map("created_at") @db.Timestamptz(6)                                         |
| organization   | Organization | @relation(fields: [organizationId], references: [id], onDelete: NoAction, onUpdate: NoAction) |

## BillingMonthClosure

Owner: `metering`

| Column             | Type         | Attributes                                                                                    |
| ------------------ | ------------ | --------------------------------------------------------------------------------------------- |
| organizationId     | String       | @map("organization_id")                                                                       |
| billingMonth       | DateTime     | @map("billing_month") @db.Date                                                                |
| operation          | String       |                                                                                               |
| billableRequests   | Int          | @map("billable_requests")                                                                     |
| adjustmentRequests | Int          | @map("adjustment_requests")                                                                   |
| totalRequests      | Int          | @map("total_requests")                                                                        |
| closedBy           | String       | @map("closed_by")                                                                             |
| actorSource        | String       | @default("legacy_unknown") @map("actor_source")                                               |
| closedAt           | DateTime     | @default(now()) @map("closed_at") @db.Timestamptz(6)                                          |
| organization       | Organization | @relation(fields: [organizationId], references: [id], onDelete: NoAction, onUpdate: NoAction) |
