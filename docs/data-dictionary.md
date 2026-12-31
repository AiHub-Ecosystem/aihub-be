# Data dictionary

Generated from `prisma/schema.prisma`. Do not edit by hand; run `bun run generate:data-dictionary`.

## Tables

| Table (model)                       | Owner       | Columns |
| ----------------------------------- | ----------- | ------- |
| UserAccount                         | auth        | 28      |
| Organization                        | identity    | 21      |
| ApiKey                              | identity    | 21      |
| AuthEmailRecipientRateLimit         | auth        | 5       |
| AuthIdentity                        | auth        | 8       |
| AuthRegistrationAttemptCounter      | auth        | 5       |
| AvatarPendingPublication            | avatar      | 2       |
| BillingAdjustment                   | metering    | 11      |
| BillingMonthClosure                 | metering    | 10      |
| DispatchAttempt                     | metering    | 9       |
| EmailDailySendBudget                | auth        | 7       |
| EmailDeliveryRequest                | auth        | 24      |
| EmailVerificationToken              | auth        | 12      |
| EndUserErasureWorkflow              | privacy     | 15      |
| EndUserErasureStep                  | privacy     | 15      |
| IdempotencyRecord                   | idempotency | 14      |
| LegalAcceptance                     | auth        | 9       |
| NotificationEvent                   | identity    | 8       |
| OperationSuspensionAudit            | gateway     | 11      |
| OperationSuspension                 | gateway     | 5       |
| OperatorRedisFailure                | identity    | 2       |
| OrganizationAuditEvent              | identity    | 14      |
| OrganizationIdentityConfig          | identity    | 13      |
| OrganizationInvitation              | identity    | 11      |
| OrganizationMembership              | identity    | 8       |
| PasswordResetToken                  | auth        | 7       |
| PublicApiMajorUnattributedUsage     | metering    | 6       |
| PublicApiMajorUsage                 | metering    | 7       |
| PublicApiMajorUsageCoverage         | metering    | 7       |
| PublicApiMajorUsageDroppedInterval  | metering    | 6       |
| RefreshToken                        | auth        | 9       |
| ResendWebhookEvent                  | auth        | 6       |
| SandboxAllowanceDefault             | gateway     | 2       |
| SandboxAllowanceOverride            | gateway     | 3       |
| SandboxDispatchReservation          | gateway     | 8       |
| SchemaMigrations                    | persistence | 2       |
| SecurityJournal                     | persistence | 7       |
| SpeakingAudioAsset                  | speaking    | 12      |
| SpeakingAudioPublicationProtocol    | speaking    | 2       |
| SpeakingAudioPublicationReservation | speaking    | 12      |
| SpeakingAudioUploadIntent           | speaking    | 12      |
| SpeakingGradingJob                  | speaking    | 29      |
| SpeakingV2ResultOwnership           | speaking    | 6       |
| UndeliverableRecipient              | auth        | 13      |
| UndeliveredResponse                 | metering    | 4       |
| UsageRecord                         | metering    | 22      |
| UserAccessTokenRevocation           | auth        | 3       |
| UserAccountErasureWorkflow          | auth        | 8       |
| UserAccountErasureWorkflowStep      | auth        | 12      |
| UserAccountStatusAudit              | auth        | 12      |
| UserAvatarAudit                     | avatar      | 8       |
| UserAvatarUploadGrant               | avatar      | 7       |
| UserAvatar                          | avatar      | 7       |
| UserMfaFactor                       | auth        | 10      |
| UserMfaRecoveryCode                 | auth        | 5       |
| WebSession                          | auth        | 9       |
| WritingChartRevocationAudit         | writing     | 10      |
| WritingChartUpload                  | writing     | 18      |
| WritingEmbedConfig                  | writing     | 6       |
| WritingPracticeExercise             | writing     | 14      |
| WritingEmbedGradeReservation        | writing     | 11      |
| WritingEmbedSession                 | writing     | 11      |
| WritingPracticeAttempt              | writing     | 17      |
| WritingPracticeDevAttempt           | gateway     | 2       |
| WritingPracticeDevControl           | gateway     | 2       |
| WritingPracticeGrade                | writing     | 14      |
| WritingPracticeSessionAssignment    | gateway     | 4       |

## UserAccount

Owner: `auth`

| Column                                         | Type                          | Attributes                                                               |
| ---------------------------------------------- | ----------------------------- | ------------------------------------------------------------------------ |
| id                                             | String                        | @id(map: "user_accounts_pkey")                                           |
| username                                       | String                        | @unique(map: "user_accounts_username_key")                               |
| status                                         | String                        |                                                                          |
| createdAt                                      | DateTime(precision:           | 6) @map("created_at")                                                    |
| updatedAt                                      | DateTime(precision:           | 6) @map("updated_at")                                                    |
| emailVerifiedAt                                | DateTime(precision:           | 6)? @map("email_verified_at")                                            |
| authIdentities                                 | AuthIdentity[]                |                                                                          |
| emailVerificationTokens                        | EmailVerificationToken[]      |                                                                          |
| legalAcceptances                               | LegalAcceptance[]             |                                                                          |
| operationSuspensionAudits                      | OperationSuspensionAudit[]    |                                                                          |
| organizationAuditEvents                        | OrganizationAuditEvent[]      |                                                                          |
| organizationInvitations                        | OrganizationInvitation[]      |                                                                          |
| organizationMembers                            | OrganizationMembership[]      |                                                                          |
| organizations                                  | Organization[]                |                                                                          |
| passwordResetTokens                            | PasswordResetToken[]          |                                                                          |
| refreshTokens                                  | RefreshToken[]                |                                                                          |
| userAccountErasureWorkflows                    | UserAccountErasureWorkflow?   |                                                                          |
| userAvatarAudits                               | UserAvatarAudit[]             |                                                                          |
| userAvatarUploadGrants                         | UserAvatarUploadGrant[]       |                                                                          |
| userAvatars                                    | UserAvatar?                   |                                                                          |
| userMfaFactors                                 | UserMfaFactor?                |                                                                          |
| userMfaRecoveryCodes                           | UserMfaRecoveryCode[]         |                                                                          |
| webSessions                                    | WebSession[]                  |                                                                          |
| writingChartRevocationAudits                   | WritingChartRevocationAudit[] |                                                                          |
| apiKeys                                        | ApiKey[]                      | @relation(name: "api_keys_created_by_fkey")                              |
| apiKeysApiKeys                                 | ApiKey[]                      | @relation(name: "api_keys_last_rotated_by_fkey")                         |
| userAccountStatusAudits                        | UserAccountStatusAudit[]      | @relation(name: "user_account_status_audits_actor_user_account_id_fkey") |
| userAccountStatusAuditsUserAccountStatusAudits | UserAccountStatusAudit[]      | @relation(name: "user_account_status_audits_user_account_id_fkey")       |

## Organization

Owner: `identity`

| Column                      | Type                        | Attributes                                                                                                                                            |
| --------------------------- | --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| id                          | String                      | @id(map: "organizations_pkey")                                                                                                                        |
| name                        | String                      |                                                                                                                                                       |
| status                      | String                      | @default("active")                                                                                                                                    |
| entitlements                | String?[]                   | @default([])                                                                                                                                          |
| rateLimitRpm                | Int                         | @default(600) @map("rate_limit_rpm")                                                                                                                  |
| maxConcurrent               | Int                         | @default(20) @map("max_concurrent")                                                                                                                   |
| monthlyRequestQuota         | Int?                        | @map("monthly_request_quota")                                                                                                                         |
| hardStopOnQuota             | Boolean                     | @default(false) @map("hard_stop_on_quota")                                                                                                            |
| createdAt                   | DateTime(precision:         | 6) @default(now()) @map("created_at")                                                                                                                 |
| updatedAt                   | DateTime(precision:         | 6) @default(now()) @map("updated_at")                                                                                                                 |
| createdByUserAccountId      | String?                     | @map("created_by_user_account_id")                                                                                                                    |
| apiKeys                     | ApiKey[]                    |                                                                                                                                                       |
| billingAdjustments          | BillingAdjustment[]         |                                                                                                                                                       |
| billingMonthClosures        | BillingMonthClosure[]       |                                                                                                                                                       |
| legalAcceptances            | LegalAcceptance[]           |                                                                                                                                                       |
| notificationEvents          | NotificationEvent[]         |                                                                                                                                                       |
| organizationAuditEvents     | OrganizationAuditEvent[]    |                                                                                                                                                       |
| organizationIdentityConfigs | OrganizationIdentityConfig? |                                                                                                                                                       |
| organizationInvitations     | OrganizationInvitation[]    |                                                                                                                                                       |
| organizationMembers         | OrganizationMembership[]    |                                                                                                                                                       |
| createdByUserAccount        | UserAccount?                | @relation(fields: [createdByUserAccountId], references: [id], onDelete: Restrict, map: "organizations_created_by_user_account_id_fkey", index: false) |

## ApiKey

Owner: `identity`

| Column                   | Type                | Attributes                                                                                                                                            |
| ------------------------ | ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| id                       | String              | @id(map: "api_keys_pkey")                                                                                                                             |
| organizationId           | String              | @map("organization_id")                                                                                                                               |
| keyHash                  | Bytes               | @map("key_hash")                                                                                                                                      |
| keyPrefix                | String              | @map("key_prefix")                                                                                                                                    |
| name                     | String              |                                                                                                                                                       |
| scopes                   | String?[]           | @default([])                                                                                                                                          |
| allowedEnvironments      | String?[]           | @default(["production"]) @map("allowed_environments")                                                                                                 |
| status                   | String              | @default("active")                                                                                                                                    |
| expiresAt                | DateTime(precision: | 6)? @map("expires_at")                                                                                                                                |
| lastUsedAt               | DateTime(precision: | 6)? @map("last_used_at")                                                                                                                              |
| revokedAt                | DateTime(precision: | 6)? @map("revoked_at")                                                                                                                                |
| createdAt                | DateTime(precision: | 6) @default(now()) @map("created_at")                                                                                                                 |
| internal                 | Boolean             | @default(false)                                                                                                                                       |
| createdBy                | String?             | @map("created_by")                                                                                                                                    |
| lastRotatedBy            | String?             | @map("last_rotated_by")                                                                                                                               |
| trialUserId              | String?             | @map("trial_user_id")                                                                                                                                 |
| trialCallerGroup         | String?             | @map("trial_caller_group")                                                                                                                            |
| notificationEvents       | NotificationEvent[] |                                                                                                                                                       |
| userAccounts             | UserAccount?        | @relation(name: "api_keys_created_by_fkey", fields: [createdBy], references: [id], onDelete: Restrict, map: "api_keys_created_by_fkey")               |
| userAccountsUserAccounts | UserAccount?        | @relation(name: "api_keys_last_rotated_by_fkey", fields: [lastRotatedBy], references: [id], onDelete: Restrict, map: "api_keys_last_rotated_by_fkey") |
| organization             | Organization        | @relation(fields: [organizationId], references: [id], map: "api_keys_organization_id_fkey")                                                           |

## AuthEmailRecipientRateLimit

Owner: `auth`

| Column          | Type                | Attributes                   |
| --------------- | ------------------- | ---------------------------- |
| keyVersion      | String              | @map("key_version")          |
| addressHmac     | String              | @map("address_hmac")         |
| windowStartedAt | DateTime(precision: | 6) @map("window_started_at") |
| expiresAt       | DateTime(precision: | 6) @map("expires_at")        |
| requestCount    | Int                 | @map("request_count")        |

## AuthIdentity

Owner: `auth`

| Column         | Type                | Attributes                                                                                                            |
| -------------- | ------------------- | --------------------------------------------------------------------------------------------------------------------- |
| id             | String              | @id(map: "auth_identities_pkey")                                                                                      |
| userAccountId  | String              | @map("user_account_id")                                                                                               |
| provider       | String              |                                                                                                                       |
| canonicalEmail | String              | @map("canonical_email")                                                                                               |
| passwordHash   | String              | @map("password_hash")                                                                                                 |
| createdAt      | DateTime(precision: | 6) @map("created_at")                                                                                                 |
| updatedAt      | DateTime(precision: | 6) @map("updated_at")                                                                                                 |
| userAccount    | UserAccount         | @relation(fields: [userAccountId], references: [id], onDelete: Restrict, map: "auth_identities_user_account_id_fkey") |

## AuthRegistrationAttemptCounter

Owner: `auth`

| Column          | Type                | Attributes                   |
| --------------- | ------------------- | ---------------------------- |
| keyVersion      | String              | @map("key_version")          |
| addressHmac     | String              | @map("address_hmac")         |
| windowStartedAt | DateTime(precision: | 6) @map("window_started_at") |
| expiresAt       | DateTime(precision: | 6) @map("expires_at")        |
| attemptCount    | BigInt              | @map("attempt_count")        |

## AvatarPendingPublication

Owner: `avatar`

| Column    | Type                | Attributes                                                      |
| --------- | ------------------- | --------------------------------------------------------------- |
| objectKey | String              | @id(map: "avatar_pending_publications_pkey") @map("object_key") |
| startedAt | DateTime(precision: | 6) @default(now()) @map("started_at")                           |

## BillingAdjustment

Owner: `metering`

| Column         | Type                | Attributes                                                                                                                                         |
| -------------- | ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| id             | String              | @id(map: "billing_adjustments_pkey")                                                                                                               |
| organizationId | String              | @map("organization_id")                                                                                                                            |
| billingMonth   | Date                | @map("billing_month")                                                                                                                              |
| operation      | String              |                                                                                                                                                    |
| requests       | Int                 |                                                                                                                                                    |
| reason         | String              |                                                                                                                                                    |
| corrects       | Json(storage:       | jsonb)                                                                                                                                             |
| actor          | String              |                                                                                                                                                    |
| createdAt      | DateTime(precision: | 6) @default(now()) @map("created_at")                                                                                                              |
| actorSource    | String              | @default("legacy_unknown") @map("actor_source")                                                                                                    |
| organization   | Organization        | @relation(fields: [organizationId], references: [id], map: "billing_adjustments_organization_id_fkey", index: "billing_adjustments_org_month_idx") |

## BillingMonthClosure

Owner: `metering`

| Column             | Type                | Attributes                                                                                                                                      |
| ------------------ | ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| organizationId     | String              | @map("organization_id")                                                                                                                         |
| billingMonth       | Date                | @map("billing_month")                                                                                                                           |
| operation          | String              |                                                                                                                                                 |
| billableRequests   | Int                 | @map("billable_requests")                                                                                                                       |
| adjustmentRequests | Int                 | @map("adjustment_requests")                                                                                                                     |
| totalRequests      | Int                 | @map("total_requests")                                                                                                                          |
| closedBy           | String              | @map("closed_by")                                                                                                                               |
| closedAt           | DateTime(precision: | 6) @default(now()) @map("closed_at")                                                                                                            |
| actorSource        | String              | @default("legacy_unknown") @map("actor_source")                                                                                                 |
| organization       | Organization        | @relation(fields: [organizationId], references: [id], map: "billing_month_closures_organization_id_fkey", index: "billing_month_closures_pkey") |

## DispatchAttempt

Owner: `metering`

| Column         | Type                | Attributes                                            |
| -------------- | ------------------- | ----------------------------------------------------- |
| attemptId      | Uuid                | @id(map: "dispatch_attempts_pkey") @map("attempt_id") |
| requestId      | String              | @map("request_id")                                    |
| organizationId | String              | @map("organization_id")                               |
| operation      | String              |                                                       |
| createdAt      | DateTime(precision: | 6) @map("created_at")                                 |
| unknownAfter   | DateTime(precision: | 6) @map("unknown_after")                              |
| outcome        | String?             |                                                       |
| environment    | String              | @default("production")                                |
| settledAt      | DateTime(precision: | 6)? @map("settled_at")                                |

## EmailDailySendBudget

Owner: `auth`

| Column                     | Type   | Attributes                                            |
| -------------------------- | ------ | ----------------------------------------------------- |
| id                         | BigInt | @id(map: "email_daily_send_budgets_pkey") @default(1) |
| budgetDate                 | Date   | @map("budget_date")                                   |
| dailyBudget                | BigInt | @map("daily_budget")                                  |
| invitationBudget           | BigInt | @map("invitation_budget")                             |
| reservedSends              | BigInt | @map("reserved_sends")                                |
| passwordResetBudgetDate    | Date?  | @map("password_reset_budget_date")                    |
| passwordResetReservedSends | BigInt | @default(0) @map("password_reset_reserved_sends")     |

## EmailDeliveryRequest

Owner: `auth`

| Column                      | Type                | Attributes                                  |
| --------------------------- | ------------------- | ------------------------------------------- |
| id                          | String              | @id(map: "email_delivery_requests_pkey")    |
| kind                        | String              |                                             |
| status                      | String              | @default("queued")                          |
| payloadCiphertext           | String?             | @map("payload_ciphertext")                  |
| attempts                    | Int                 | @default(0)                                 |
| lastAttemptAt               | DateTime(precision: | 6)? @map("last_attempt_at")                 |
| lastErrorCode               | String?             | @map("last_error_code")                     |
| cancelReason                | String?             | @map("cancel_reason")                       |
| createdAt                   | DateTime(precision: | 6) @map("created_at")                       |
| completedAt                 | DateTime(precision: | 6)? @map("completed_at")                    |
| leaseOwner                  | String?             | @map("lease_owner")                         |
| leaseExpiresAt              | DateTime(precision: | 6)? @map("lease_expires_at")                |
| failureReportedAt           | DateTime(precision: | 6)? @map("failure_reported_at")             |
| failureNotifyLeaseExpiresAt | DateTime(precision: | 6)? @map("failure_notify_lease_expires_at") |
| organizationId              | String?             | @map("organization_id")                     |
| inviterId                   | String?             | @map("inviter_id")                          |
| credentialId                | String?             | @map("credential_id")                       |
| firstProviderHandoffAt      | DateTime(precision: | 6)? @map("first_provider_handoff_at")       |
| providerMessageId           | String?             | @map("provider_message_id")                 |
| refundIntent                | Json(storage:       | jsonb)? @map("refund_intent")               |
| reservationGeneration       | Int                 | @default(0) @map("reservation_generation")  |
| refundCommittedAt           | DateTime(precision: | 6)? @map("refund_committed_at")             |
| outcomeUnknownReason        | String?             | @map("outcome_unknown_reason")              |
| userAccountId               | String?             | @map("user_account_id")                     |

## EmailVerificationToken

Owner: `auth`

| Column             | Type                | Attributes                                                                                                                                    |
| ------------------ | ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| id                 | String              | @id(map: "email_verification_tokens_pkey")                                                                                                    |
| userAccountId      | String              | @map("user_account_id")                                                                                                                       |
| tokenHash          | String              | @unique(map: "email_verification_tokens_token_hash_key") @map("token_hash")                                                                   |
| expiresAt          | DateTime(precision: | 6) @map("expires_at")                                                                                                                         |
| consumedAt         | DateTime(precision: | 6)? @map("consumed_at")                                                                                                                       |
| createdAt          | DateTime(precision: | 6) @map("created_at")                                                                                                                         |
| consumedReason     | String?             | @map("consumed_reason")                                                                                                                       |
| browserBindingHash | String?             | @map("browser_binding_hash")                                                                                                                  |
| signedInAt         | DateTime(precision: | 6)? @map("signed_in_at")                                                                                                                      |
| requiresPassword   | Boolean             | @default(false) @map("requires_password")                                                                                                     |
| passwordFailures   | Int                 | @default(0) @map("password_failures")                                                                                                         |
| userAccount        | UserAccount         | @relation(fields: [userAccountId], references: [id], onDelete: Restrict, map: "email_verification_tokens_user_account_id_fkey", index: false) |

## EndUserErasureWorkflow

Owner: `privacy`

| Column              | Type                 | Attributes                                                       |
| ------------------- | -------------------- | ---------------------------------------------------------------- |
| operationId         | String               | @id(map: "end_user_erasure_workflows_pkey") @map("operation_id") |
| organizationId      | String               | @map("organization_id")                                          |
| endUserId           | String               | @map("end_user_id")                                              |
| status              | String               | @default("in_progress")                                          |
| reason              | String               |                                                                  |
| requestedBy         | String               | @map("requested_by")                                             |
| fenceStartedAt      | DateTime(precision:  | 6) @default(now()) @map("fence_started_at")                      |
| createdAt           | DateTime(precision:  | 6) @default(now()) @map("created_at")                            |
| updatedAt           | DateTime(precision:  | 6) @default(now()) @map("updated_at")                            |
| completedAt         | DateTime(precision:  | 6)? @map("completed_at")                                         |
| abandonActor        | String?              | @map("abandon_actor")                                            |
| abandonReason       | String?              | @map("abandon_reason")                                           |
| resumeActor         | String?              | @map("resume_actor")                                             |
| resumeReason        | String?              | @map("resume_reason")                                            |
| endUserErasureSteps | EndUserErasureStep[] |                                                                  |

## EndUserErasureStep

Owner: `privacy`

| Column             | Type                   | Attributes                                                                                                                                                      |
| ------------------ | ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| operationId        | String                 | @map("operation_id")                                                                                                                                            |
| environment        | String                 |                                                                                                                                                                 |
| stepName           | String                 | @map("step_name")                                                                                                                                               |
| status             | String                 | @default("pending")                                                                                                                                             |
| attempts           | Int                    | @default(0)                                                                                                                                                     |
| lastErrorCode      | String?                | @map("last_error_code")                                                                                                                                         |
| completionEvidence | Json(storage:          | jsonb)? @map("completion_evidence")                                                                                                                             |
| cursor             | Json(storage:          | jsonb)?                                                                                                                                                         |
| claimToken         | BigInt                 | @default(0) @map("claim_token")                                                                                                                                 |
| claimedBy          | String?                | @map("claimed_by")                                                                                                                                              |
| leaseExpiresAt     | DateTime(precision:    | 6)? @map("lease_expires_at")                                                                                                                                    |
| notBefore          | DateTime(precision:    | 6)? @map("not_before")                                                                                                                                          |
| createdAt          | DateTime(precision:    | 6) @default(now()) @map("created_at")                                                                                                                           |
| updatedAt          | DateTime(precision:    | 6) @default(now()) @map("updated_at")                                                                                                                           |
| operation          | EndUserErasureWorkflow | @relation(fields: [operationId], references: [operationId], onDelete: Cascade, map: "end_user_erasure_steps_workflow_fk", index: "end_user_erasure_steps_pkey") |

## IdempotencyRecord

Owner: `idempotency`

| Column             | Type                | Attributes                            |
| ------------------ | ------------------- | ------------------------------------- |
| organizationId     | String?             | @map("organization_id")               |
| operation          | String              |                                       |
| idempotencyKey     | String              | @map("idempotency_key")               |
| requestFingerprint | Bytes               | @map("request_fingerprint")           |
| state              | String              |                                       |
| requestId          | String              | @map("request_id")                    |
| responseStatus     | Int?                | @map("response_status")               |
| responseBody       | Json(storage:       | jsonb)? @map("response_body")         |
| createdAt          | DateTime(precision: | 6) @default(now()) @map("created_at") |
| completedAt        | DateTime(precision: | 6)? @map("completed_at")              |
| expiresAt          | DateTime(precision: | 6) @map("expires_at")                 |
| actorScope         | String              | @default("") @map("actor_scope")      |
| meteringEvidence   | Json(storage:       | jsonb)? @map("metering_evidence")     |
| endUserId          | String?             | @map("end_user_id")                   |

## LegalAcceptance

Owner: `auth`

| Column          | Type                | Attributes                                                                                                                                                      |
| --------------- | ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| id              | String              | @id(map: "legal_acceptances_pkey")                                                                                                                              |
| userAccountId   | String              | @map("user_account_id")                                                                                                                                         |
| organizationId  | String?             | @map("organization_id")                                                                                                                                         |
| scope           | String              |                                                                                                                                                                 |
| documentKind    | String              | @map("document_kind")                                                                                                                                           |
| documentVersion | String              | @map("document_version")                                                                                                                                        |
| acceptedAt      | DateTime(precision: | 6) @map("accepted_at")                                                                                                                                          |
| organization    | Organization?       | @relation(fields: [organizationId], references: [id], onDelete: Restrict, map: "legal_acceptances_organization_id_fkey", index: false)                          |
| userAccount     | UserAccount         | @relation(fields: [userAccountId], references: [id], onDelete: Restrict, map: "legal_acceptances_user_account_id_fkey", index: "legal_acceptances_account_idx") |

## NotificationEvent

Owner: `identity`

| Column           | Type                | Attributes                                                                                                                            |
| ---------------- | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| id               | String              | @id(map: "notification_events_pkey")                                                                                                  |
| kind             | String              |                                                                                                                                       |
| organizationId   | String              | @map("organization_id")                                                                                                               |
| apiKeyId         | String              | @map("api_key_id")                                                                                                                    |
| subjectExpiresAt | DateTime(precision: | 6) @map("subject_expires_at")                                                                                                         |
| recordedAt       | DateTime(precision: | 6) @map("recorded_at")                                                                                                                |
| apiKey           | ApiKey              | @relation(fields: [apiKeyId], references: [id], map: "notification_events_api_key_id_fkey", index: "notification_events_subject_key") |
| organization     | Organization        | @relation(fields: [organizationId], references: [id], map: "notification_events_organization_id_fkey")                                |

## OperationSuspensionAudit

Owner: `gateway`

| Column             | Type                | Attributes                                                                                                                                   |
| ------------------ | ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| id                 | Uuid                | @id(map: "operation_suspension_audits_pkey")                                                                                                 |
| operation          | String              |                                                                                                                                              |
| environment        | String              |                                                                                                                                              |
| previousState      | String              | @map("previous_state")                                                                                                                       |
| newState           | String              | @map("new_state")                                                                                                                            |
| reason             | String              |                                                                                                                                              |
| actorUserAccountId | String              | @map("actor_user_account_id")                                                                                                                |
| actorSource        | String              | @map("actor_source")                                                                                                                         |
| requestId          | String              | @map("request_id")                                                                                                                           |
| occurredAt         | DateTime(precision: | 6) @map("occurred_at")                                                                                                                       |
| actorUserAccount   | UserAccount         | @relation(fields: [actorUserAccountId], references: [id], onDelete: Restrict, map: "operation_suspension_audits_actor_user_account_id_fkey") |

## OperationSuspension

Owner: `gateway`

| Column      | Type                | Attributes            |
| ----------- | ------------------- | --------------------- |
| operation   | String              |                       |
| environment | String              |                       |
| suspended   | Boolean             | @default(false)       |
| revision    | BigInt              | @default(1)           |
| updatedAt   | DateTime(precision: | 6) @map("updated_at") |

## OperatorRedisFailure

Owner: `identity`

| Column | Type   | Attributes                               |
| ------ | ------ | ---------------------------------------- |
| seam   | String | @id(map: "operator_redis_failures_pkey") |
| total  | BigInt | @default(0)                              |

## OrganizationAuditEvent

Owner: `identity`

| Column             | Type                | Attributes                                                                                                                                                                        |
| ------------------ | ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| id                 | String              | @id(map: "organization_audit_events_pkey")                                                                                                                                        |
| organizationId     | String              | @map("organization_id")                                                                                                                                                           |
| actorUserAccountId | String              | @map("actor_user_account_id")                                                                                                                                                     |
| action             | String              |                                                                                                                                                                                   |
| outcome            | String              |                                                                                                                                                                                   |
| targetType         | String              | @map("target_type")                                                                                                                                                               |
| targetId           | String              | @map("target_id")                                                                                                                                                                 |
| targetLabel        | String?             | @map("target_label")                                                                                                                                                              |
| detail             | Json(storage:       | jsonb)?                                                                                                                                                                           |
| requestId          | String              | @map("request_id")                                                                                                                                                                |
| occurredAt         | DateTime(precision: | 6) @map("occurred_at")                                                                                                                                                            |
| actorSource        | String              | @default("legacy_unknown") @map("actor_source")                                                                                                                                   |
| actorUserAccount   | UserAccount         | @relation(fields: [actorUserAccountId], references: [id], onDelete: Restrict, map: "organization_audit_events_actor_user_account_id_fkey")                                        |
| organization       | Organization        | @relation(fields: [organizationId], references: [id], onDelete: Restrict, map: "organization_audit_events_organization_id_fkey", index: "organization_audit_events_org_time_idx") |

## OrganizationIdentityConfig

Owner: `identity`

| Column                 | Type                | Attributes                                                                                                       |
| ---------------------- | ------------------- | ---------------------------------------------------------------------------------------------------------------- |
| organizationId         | String              | @id(map: "organization_identity_configs_pkey") @map("organization_id")                                           |
| issuer                 | String              |                                                                                                                  |
| jwksUrl                | String?             | @map("jwks_url")                                                                                                 |
| publicKeysJwks         | Json(storage:       | jsonb)? @map("public_keys_jwks")                                                                                 |
| allowedAlgorithms      | String?[]           | @default(["RS256", "ES256"]) @map("allowed_algorithms")                                                          |
| maxAssertionTtlSeconds | Int                 | @default(300) @map("max_assertion_ttl_seconds")                                                                  |
| status                 | String              | @default("active")                                                                                               |
| createdAt              | DateTime(precision: | 6) @default(now()) @map("created_at")                                                                            |
| updatedAt              | DateTime(precision: | 6) @default(now()) @map("updated_at")                                                                            |
| jwksCacheVersion       | BigInt              | @default(1) @map("jwks_cache_version")                                                                           |
| revision               | BigInt              | @default(1)                                                                                                      |
| issuerClaimed          | Boolean             | @default(true) @map("issuer_claimed")                                                                            |
| organization           | Organization        | @relation(fields: [organizationId], references: [id], map: "organization_identity_configs_organization_id_fkey") |

## OrganizationInvitation

Owner: `identity`

| Column         | Type                | Attributes                                                                                                                      |
| -------------- | ------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| id             | String              | @id(map: "organization_invitations_pkey")                                                                                       |
| organizationId | String              | @map("organization_id")                                                                                                         |
| email          | String              |                                                                                                                                 |
| role           | String              |                                                                                                                                 |
| invitedBy      | String              | @map("invited_by")                                                                                                              |
| tokenHash      | String              | @unique(map: "organization_invitations_token_hash_key") @map("token_hash")                                                      |
| expiresAt      | DateTime(precision: | 6) @map("expires_at")                                                                                                           |
| consumedAt     | DateTime(precision: | 6)? @map("consumed_at")                                                                                                         |
| createdAt      | DateTime(precision: | 6) @map("created_at")                                                                                                           |
| userAccounts   | UserAccount         | @relation(fields: [invitedBy], references: [id], onDelete: Restrict, map: "organization_invitations_invited_by_fkey")           |
| organization   | Organization        | @relation(fields: [organizationId], references: [id], onDelete: Restrict, map: "organization_invitations_organization_id_fkey") |

## OrganizationMembership

Owner: `identity`

| Column         | Type                | Attributes                                                                                                                                                      |
| -------------- | ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| organizationId | String              | @map("organization_id")                                                                                                                                         |
| userAccountId  | String              | @map("user_account_id")                                                                                                                                         |
| role           | String              |                                                                                                                                                                 |
| status         | String              | @default("active")                                                                                                                                              |
| createdAt      | DateTime(precision: | 6) @default(now()) @map("created_at")                                                                                                                           |
| updatedAt      | DateTime(precision: | 6) @default(now()) @map("updated_at")                                                                                                                           |
| organization   | Organization        | @relation(fields: [organizationId], references: [id], onDelete: Restrict, map: "organization_members_organization_id_fkey", index: "organization_members_pkey") |
| userAccount    | UserAccount         | @relation(fields: [userAccountId], references: [id], onDelete: Restrict, map: "organization_members_user_account_id_fkey")                                      |

## PasswordResetToken

Owner: `auth`

| Column        | Type                | Attributes                                                                                                                  |
| ------------- | ------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| id            | String              | @id(map: "password_reset_tokens_pkey")                                                                                      |
| userAccountId | String              | @map("user_account_id")                                                                                                     |
| tokenHash     | String              | @unique(map: "password_reset_tokens_token_hash_key") @map("token_hash")                                                     |
| expiresAt     | DateTime(precision: | 6) @map("expires_at")                                                                                                       |
| consumedAt    | DateTime(precision: | 6)? @map("consumed_at")                                                                                                     |
| createdAt     | DateTime(precision: | 6) @map("created_at")                                                                                                       |
| userAccount   | UserAccount         | @relation(fields: [userAccountId], references: [id], onDelete: Restrict, map: "password_reset_tokens_user_account_id_fkey") |

## PublicApiMajorUnattributedUsage

Owner: `metering`

| Column       | Type   | Attributes                        |
| ------------ | ------ | --------------------------------- |
| usageDay     | Date   | @map("usage_day")                 |
| environment  | String |                                   |
| major        | Int    |                                   |
| callerKind   | String | @map("caller_kind")               |
| requestCount | BigInt | @default(0) @map("request_count") |
| failureCount | BigInt | @default(0) @map("failure_count") |

## PublicApiMajorUsage

Owner: `metering`

| Column         | Type                | Attributes                           |
| -------------- | ------------------- | ------------------------------------ |
| usageDay       | Date                | @map("usage_day")                    |
| environment    | String              |                                      |
| major          | Int                 |                                      |
| organizationId | String              | @default("") @map("organization_id") |
| requestCount   | BigInt              | @default(0) @map("request_count")    |
| failureCount   | BigInt              | @default(0) @map("failure_count")    |
| lastSeenAt     | DateTime(precision: | 6) @map("last_seen_at")              |

## PublicApiMajorUsageCoverage

Owner: `metering`

| Column                              | Type                                 | Attributes                                                          |
| ----------------------------------- | ------------------------------------ | ------------------------------------------------------------------- |
| processId                           | Uuid                                 | @id(map: "public_api_major_usage_coverage_pkey") @map("process_id") |
| environment                         | String                               |                                                                     |
| startedAt                           | DateTime(precision:                  | 6) @map("started_at")                                               |
| coveredThrough                      | DateTime(precision:                  | 6) @map("covered_through")                                          |
| stoppedCleanlyAt                    | DateTime(precision:                  | 6)? @map("stopped_cleanly_at")                                      |
| appliedBatch                        | BigInt                               | @default(0) @map("applied_batch")                                   |
| publicApiMajorUsageDroppedIntervals | PublicApiMajorUsageDroppedInterval[] |                                                                     |

## PublicApiMajorUsageDroppedInterval

Owner: `metering`

| Column         | Type                        | Attributes                                                                                                                                                                                   |
| -------------- | --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| processId      | Uuid                        | @map("process_id")                                                                                                                                                                           |
| batch          | BigInt                      |                                                                                                                                                                                              |
| environment    | String                      |                                                                                                                                                                                              |
| droppedFrom    | DateTime(precision:         | 6) @map("dropped_from")                                                                                                                                                                      |
| droppedThrough | DateTime(precision:         | 6) @map("dropped_through")                                                                                                                                                                   |
| process        | PublicApiMajorUsageCoverage | @relation(fields: [processId], references: [processId], onDelete: Cascade, map: "public_api_major_usage_dropped_interval_process_fk", index: "public_api_major_usage_dropped_interval_pkey") |

## RefreshToken

Owner: `auth`

| Column        | Type                | Attributes                                                                                                           |
| ------------- | ------------------- | -------------------------------------------------------------------------------------------------------------------- |
| id            | String              | @id(map: "refresh_tokens_pkey")                                                                                      |
| familyId      | String              | @map("family_id")                                                                                                    |
| userAccountId | String              | @map("user_account_id")                                                                                              |
| tokenHash     | String              | @unique(map: "refresh_tokens_token_hash_key") @map("token_hash")                                                     |
| issuedAt      | DateTime(precision: | 6) @map("issued_at")                                                                                                 |
| expiresAt     | DateTime(precision: | 6) @map("expires_at")                                                                                                |
| usedAt        | DateTime(precision: | 6)? @map("used_at")                                                                                                  |
| revokedAt     | DateTime(precision: | 6)? @map("revoked_at")                                                                                               |
| userAccount   | UserAccount         | @relation(fields: [userAccountId], references: [id], onDelete: Restrict, map: "refresh_tokens_user_account_id_fkey") |

## ResendWebhookEvent

Owner: `auth`

| Column     | Type                | Attributes                                             |
| ---------- | ------------------- | ------------------------------------------------------ |
| svixId     | String              | @id(map: "resend_webhook_events_pkey") @map("svix_id") |
| emailId    | String?             | @map("email_id")                                       |
| eventType  | String              | @map("event_type")                                     |
| bounceType | String?             | @map("bounce_type")                                    |
| occurredAt | DateTime(precision: | 6)? @map("occurred_at")                                |
| receivedAt | DateTime(precision: | 6) @map("received_at")                                 |

## SandboxAllowanceDefault

Owner: `gateway`

| Column     | Type | Attributes                                                      |
| ---------- | ---- | --------------------------------------------------------------- |
| monthStart | Date | @id(map: "sandbox_allowance_defaults_pkey") @map("month_start") |
| allowance  | Int  |                                                                 |

## SandboxAllowanceOverride

Owner: `gateway`

| Column         | Type   | Attributes              |
| -------------- | ------ | ----------------------- |
| organizationId | String | @map("organization_id") |
| monthStart     | Date   | @map("month_start")     |
| allowance      | Int    |                         |

## SandboxDispatchReservation

Owner: `gateway`

| Column         | Type                | Attributes                                                        |
| -------------- | ------------------- | ----------------------------------------------------------------- |
| requestId      | String              | @id(map: "sandbox_dispatch_reservations_pkey") @map("request_id") |
| organizationId | String              | @map("organization_id")                                           |
| monthStart     | Date                | @map("month_start")                                               |
| status         | String              | @default("reserved")                                              |
| createdAt      | DateTime(precision: | 6) @default(now()) @map("created_at")                             |
| releasedAt     | DateTime(precision: | 6)? @map("released_at")                                           |
| apiKeyId       | String?             | @map("api_key_id")                                                |
| pool           | String              | @default("customer")                                              |

## SchemaMigrations

Owner: `persistence`

| Column    | Type                | Attributes                            |
| --------- | ------------------- | ------------------------------------- |
| filename  | String              | @id(map: "schema_migrations_pkey")    |
| appliedAt | DateTime(precision: | 6) @default(now()) @map("applied_at") |

## SecurityJournal

Owner: `persistence`

| Column         | Type                | Attributes                                              |
| -------------- | ------------------- | ------------------------------------------------------- |
| id             | String              | @id(map: "security_journal_pkey")                       |
| act            | String              |                                                         |
| organizationId | String?             | @map("organization_id")                                 |
| userAccountId  | String?             | @map("user_account_id")                                 |
| recordedAt     | DateTime(precision: | 6) @default(sql`clock_timestamp()`) @map("recorded_at") |
| state          | Json(storage:       | jsonb)                                                  |
| shippedAt      | DateTime(precision: | 6)? @map("shipped_at")                                  |

## SpeakingAudioAsset

Owner: `speaking`

| Column                | Type                | Attributes                                                              |
| --------------------- | ------------------- | ----------------------------------------------------------------------- |
| id                    | String              | @id(map: "speaking_audio_assets_pkey")                                  |
| organizationId        | String              | @map("organization_id")                                                 |
| endUserId             | String              | @map("end_user_id")                                                     |
| environment           | String              |                                                                         |
| objectKey             | String              | @unique(map: "speaking_audio_assets_object_key_key") @map("object_key") |
| contentType           | String              | @map("content_type")                                                    |
| byteSize              | Int                 | @map("byte_size")                                                       |
| acceptedAt            | DateTime(precision: | 6) @map("accepted_at")                                                  |
| retentionExpiresAt    | DateTime(precision: | 6) @map("retention_expires_at")                                         |
| stagingCleanupPending | Boolean             | @default(false) @map("staging_cleanup_pending")                         |
| cleanupClaimId        | String?             | @map("cleanup_claim_id")                                                |
| cleanupClaimExpiresAt | DateTime(precision: | 6)? @map("cleanup_claim_expires_at")                                    |

## SpeakingAudioPublicationProtocol

Owner: `speaking`

| Column      | Type                | Attributes                                                          |
| ----------- | ------------------- | ------------------------------------------------------------------- |
| id          | Boolean             | @id(map: "speaking_audio_publication_protocol_pkey") @default(true) |
| activatedAt | DateTime(precision: | 6)? @map("activated_at")                                            |

## SpeakingAudioPublicationReservation

Owner: `speaking`

| Column                | Type                | Attributes                                                                                |
| --------------------- | ------------------- | ----------------------------------------------------------------------------------------- |
| id                    | String              | @id(map: "speaking_audio_publication_reservations_pkey")                                  |
| assetId               | String              | @map("asset_id")                                                                          |
| organizationId        | String              | @map("organization_id")                                                                   |
| endUserId             | String              | @map("end_user_id")                                                                       |
| environment           | String              |                                                                                           |
| objectKey             | String              | @unique(map: "speaking_audio_publication_reservations_object_key_key") @map("object_key") |
| status                | String              | @default("active")                                                                        |
| createdAt             | DateTime(precision: | 6) @map("created_at")                                                                     |
| expiresAt             | DateTime(precision: | 6) @map("expires_at")                                                                     |
| cleanupClaimId        | String?             | @map("cleanup_claim_id")                                                                  |
| cleanupClaimExpiresAt | DateTime(precision: | 6)? @map("cleanup_claim_expires_at")                                                      |
| lastCleanedAt         | DateTime(precision: | 6)? @map("last_cleaned_at")                                                               |

## SpeakingAudioUploadIntent

Owner: `speaking`

| Column                | Type                | Attributes                                                                      |
| --------------------- | ------------------- | ------------------------------------------------------------------------------- |
| id                    | String              | @id(map: "speaking_audio_upload_intents_pkey")                                  |
| organizationId        | String              | @map("organization_id")                                                         |
| endUserId             | String              | @map("end_user_id")                                                             |
| environment           | String              |                                                                                 |
| objectKey             | String              | @unique(map: "speaking_audio_upload_intents_object_key_key") @map("object_key") |
| contentType           | String              | @map("content_type")                                                            |
| byteSize              | Int                 | @map("byte_size")                                                               |
| status                | String              | @default("open")                                                                |
| createdAt             | DateTime(precision: | 6) @map("created_at")                                                           |
| expiresAt             | DateTime(precision: | 6) @map("expires_at")                                                           |
| cleanupClaimId        | String?             | @map("cleanup_claim_id")                                                        |
| cleanupClaimExpiresAt | DateTime(precision: | 6)? @map("cleanup_claim_expires_at")                                            |

## SpeakingGradingJob

Owner: `speaking`

| Column                 | Type                | Attributes                                            |
| ---------------------- | ------------------- | ----------------------------------------------------- |
| jobId                  | String              | @id(map: "speaking_grading_jobs_pkey") @map("job_id") |
| organizationId         | String              | @map("organization_id")                               |
| endUserId              | String              | @map("end_user_id")                                   |
| environment            | String              |                                                       |
| identityMode           | String              | @map("identity_mode")                                 |
| apiKeyId               | String              | @map("api_key_id")                                    |
| maxConcurrent          | Int                 | @map("max_concurrent")                                |
| quotaTracked           | Boolean             | @map("quota_tracked")                                 |
| quotaUnverified        | Boolean             | @map("quota_unverified")                              |
| quotaReservationActive | Boolean             | @default(false) @map("quota_reservation_active")      |
| audioAssetId           | String              | @map("audio_asset_id")                                |
| part                   | Int                 |                                                       |
| questionId             | String              | @map("question_id")                                   |
| promptText             | String?             | @map("prompt_text")                                   |
| testType               | String?             | @map("test_type")                                     |
| testCode               | String?             | @map("test_code")                                     |
| partResultId           | String?             | @map("part_result_id")                                |
| idempotencyKey         | String?             | @map("idempotency_key")                               |
| status                 | String              | @default("queued")                                    |
| leaseExpiresAt         | DateTime(precision: | 6)? @map("lease_expires_at")                          |
| dispatchStartedAt      | DateTime(precision: | 6)? @map("dispatch_started_at")                       |
| result                 | Json(storage:       | jsonb)?                                               |
| errorCode              | String?             | @map("error_code")                                    |
| errorMessage           | String?             | @map("error_message")                                 |
| errorRetryable         | Boolean?            | @map("error_retryable")                               |
| createdAt              | DateTime(precision: | 6) @default(now()) @map("created_at")                 |
| completedAt            | DateTime(precision: | 6)? @map("completed_at")                              |
| meteringEvidence       | Json(storage:       | jsonb)? @map("metering_evidence")                     |
| idempotencyFingerprint | Bytes?              | @map("idempotency_fingerprint")                       |

## SpeakingV2ResultOwnership

Owner: `speaking`

| Column         | Type                | Attributes                             |
| -------------- | ------------------- | -------------------------------------- |
| organizationId | String              | @map("organization_id")                |
| environment    | String              |                                        |
| endUserId      | String              | @map("end_user_id")                    |
| kind           | String              |                                        |
| id             | String              |                                        |
| recordedAt     | DateTime(precision: | 6) @default(now()) @map("recorded_at") |

## UndeliverableRecipient

Owner: `auth`

| Column             | Type                | Attributes                                |
| ------------------ | ------------------- | ----------------------------------------- |
| id                 | String              | @id(map: "undeliverable_recipients_pkey") |
| keyVersion         | String              | @map("key_version")                       |
| addressHmac        | String              | @map("address_hmac")                      |
| addressCiphertext  | String              | @map("address_ciphertext")                |
| reason             | String              |                                           |
| firstEventAt       | DateTime(precision: | 6) @map("first_event_at")                 |
| lastEventAt        | DateTime(precision: | 6) @map("last_event_at")                  |
| eventCount         | BigInt              | @default(1) @map("event_count")           |
| createdAt          | DateTime(precision: | 6) @map("created_at")                     |
| removedAt          | DateTime(precision: | 6)? @map("removed_at")                    |
| removedReason      | String?             | @map("removed_reason")                    |
| removedRequestId   | String?             | @map("removed_request_id")                |
| removedActorSource | String?             | @map("removed_actor_source")              |

## UndeliveredResponse

Owner: `metering`

| Column         | Type                | Attributes                                                |
| -------------- | ------------------- | --------------------------------------------------------- |
| requestId      | String              | @id(map: "undelivered_responses_pkey") @map("request_id") |
| organizationId | String              | @map("organization_id")                                   |
| operation      | String              |                                                           |
| createdAt      | DateTime(precision: | 6) @default(now()) @map("created_at")                     |

## UsageRecord

Owner: `metering`

| Column           | Type                | Attributes                                        |
| ---------------- | ------------------- | ------------------------------------------------- |
| requestId        | String              | @id(map: "usage_records_pkey") @map("request_id") |
| organizationId   | String              | @map("organization_id")                           |
| apiKeyId         | String              | @map("api_key_id")                                |
| actorId          | String?             | @map("actor_id")                                  |
| service          | String              |                                                   |
| operation        | String              |                                                   |
| environment      | String              |                                                   |
| outcome          | String              |                                                   |
| httpStatus       | Int                 | @map("http_status")                               |
| errorCode        | String?             | @map("error_code")                                |
| billableRequests | Int                 | @default(0) @map("billable_requests")             |
| inputTokens      | Int?                | @map("input_tokens")                              |
| outputTokens     | Int?                | @map("output_tokens")                             |
| totalTokens      | Int?                | @map("total_tokens")                              |
| models           | Json(storage:       | jsonb)?                                           |
| meteringStatus   | String              | @map("metering_status")                           |
| totalMs          | Int                 | @map("total_ms")                                  |
| downstreamMs     | Int?                | @map("downstream_ms")                             |
| aiProcessingMs   | Int?                | @map("ai_processing_ms")                          |
| createdAt        | DateTime(precision: | 6) @default(now()) @map("created_at")             |
| billingBasis     | String              | @default("response") @map("billing_basis")        |
| recoveredAt      | DateTime(precision: | 6)? @map("recovered_at")                          |

## UserAccessTokenRevocation

Owner: `auth`

| Column             | Type                | Attributes                      |
| ------------------ | ------------------- | ------------------------------- |
| issuer             | String              |                                 |
| jti                | String              |                                 |
| effectiveExpiresAt | DateTime(precision: | 6) @map("effective_expires_at") |

## UserAccountErasureWorkflow

Owner: `auth`

| Column                  | Type                             | Attributes                                                                                                                 |
| ----------------------- | -------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| operationId             | String                           | @id(map: "user_account_erasure_workflows_pkey") @map("operation_id")                                                       |
| userAccountId           | String                           | @unique(map: "user_account_erasure_workflows_account_key") @map("user_account_id")                                         |
| status                  | String                           | @default("accepted")                                                                                                       |
| createdAt               | DateTime(precision:              | 6) @default(now()) @map("created_at")                                                                                      |
| updatedAt               | DateTime(precision:              | 6) @default(now()) @map("updated_at")                                                                                      |
| completedAt             | DateTime(precision:              | 6)? @map("completed_at")                                                                                                   |
| userAccountErasureSteps | UserAccountErasureWorkflowStep[] |                                                                                                                            |
| userAccount             | UserAccount                      | @relation(fields: [userAccountId], references: [id], onDelete: Restrict, map: "user_account_erasure_workflows_account_fk") |

## UserAccountErasureWorkflowStep

Owner: `auth`

| Column             | Type                       | Attributes                                                                                                                                                              |
| ------------------ | -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| operationId        | String                     | @map("operation_id")                                                                                                                                                    |
| stepName           | String                     | @map("step_name")                                                                                                                                                       |
| status             | String                     | @default("pending")                                                                                                                                                     |
| attempts           | Int                        | @default(0)                                                                                                                                                             |
| lastErrorCode      | String?                    | @map("last_error_code")                                                                                                                                                 |
| completionEvidence | Json(storage:              | jsonb)? @map("completion_evidence")                                                                                                                                     |
| claimToken         | BigInt                     | @default(0) @map("claim_token")                                                                                                                                         |
| claimedBy          | String?                    | @map("claimed_by")                                                                                                                                                      |
| leaseExpiresAt     | DateTime(precision:        | 6)? @map("lease_expires_at")                                                                                                                                            |
| createdAt          | DateTime(precision:        | 6) @default(now()) @map("created_at")                                                                                                                                   |
| updatedAt          | DateTime(precision:        | 6) @default(now()) @map("updated_at")                                                                                                                                   |
| operation          | UserAccountErasureWorkflow | @relation(fields: [operationId], references: [operationId], onDelete: Cascade, map: "user_account_erasure_steps_workflow_fk", index: "user_account_erasure_steps_pkey") |

## UserAccountStatusAudit

Owner: `auth`

| Column             | Type                | Attributes                                                                                                                                                                                                 |
| ------------------ | ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| id                 | String              | @id(map: "user_account_status_audits_pkey")                                                                                                                                                                |
| userAccountId      | String?             | @map("user_account_id")                                                                                                                                                                                    |
| actorUserAccountId | String              | @map("actor_user_account_id")                                                                                                                                                                              |
| actorSource        | String              | @default("legacy_unknown") @map("actor_source")                                                                                                                                                            |
| action             | String              |                                                                                                                                                                                                            |
| requestId          | String              | @map("request_id")                                                                                                                                                                                         |
| occurredAt         | DateTime(precision: | 6) @map("occurred_at")                                                                                                                                                                                     |
| reason             | String?             |                                                                                                                                                                                                            |
| fromStatus         | String?             | @map("from_status")                                                                                                                                                                                        |
| toStatus           | String?             | @map("to_status")                                                                                                                                                                                          |
| actorUserAccount   | UserAccount         | @relation(name: "user_account_status_audits_actor_user_account_id_fkey", fields: [actorUserAccountId], references: [id], onDelete: Restrict, map: "user_account_status_audits_actor_user_account_id_fkey") |
| userAccount        | UserAccount?        | @relation(name: "user_account_status_audits_user_account_id_fkey", fields: [userAccountId], references: [id], onDelete: Restrict, map: "user_account_status_audits_user_account_id_fkey")                  |

## UserAvatarAudit

Owner: `avatar`

| Column        | Type                | Attributes                                                                                                                                                        |
| ------------- | ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| id            | String              | @id(map: "user_avatar_audits_pkey")                                                                                                                               |
| userAccountId | String              | @map("user_account_id")                                                                                                                                           |
| actorSource   | String              | @map("actor_source")                                                                                                                                              |
| action        | String              |                                                                                                                                                                   |
| assetId       | String              | @map("asset_id")                                                                                                                                                  |
| requestId     | String              | @map("request_id")                                                                                                                                                |
| occurredAt    | DateTime(precision: | 6) @map("occurred_at")                                                                                                                                            |
| userAccount   | UserAccount         | @relation(fields: [userAccountId], references: [id], onDelete: Restrict, map: "user_avatar_audits_user_account_id_fkey", index: "user_avatar_audits_account_idx") |

## UserAvatarUploadGrant

Owner: `avatar`

| Column        | Type                | Attributes                                                                                                                                                                      |
| ------------- | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| id            | String              | @id(map: "user_avatar_upload_grants_pkey")                                                                                                                                      |
| userAccountId | String              | @map("user_account_id")                                                                                                                                                         |
| objectKey     | String              | @unique(map: "user_avatar_upload_grants_object_key_key") @map("object_key")                                                                                                     |
| status        | String              | @default("open")                                                                                                                                                                |
| createdAt     | DateTime(precision: | 6) @map("created_at")                                                                                                                                                           |
| expiresAt     | DateTime(precision: | 6) @map("expires_at")                                                                                                                                                           |
| userAccount   | UserAccount         | @relation(fields: [userAccountId], references: [id], onDelete: Cascade, map: "user_avatar_upload_grants_user_account_id_fkey", index: "user_avatar_upload_grants_issuance_idx") |

## UserAvatar

Owner: `avatar`

| Column        | Type                | Attributes                                                                                                         |
| ------------- | ------------------- | ------------------------------------------------------------------------------------------------------------------ |
| id            | String              | @id(map: "user_avatars_pkey")                                                                                      |
| userAccountId | String              | @unique(map: "user_avatars_one_per_account") @map("user_account_id")                                               |
| objectKey     | String              | @unique(map: "user_avatars_object_key_key") @map("object_key")                                                     |
| contentType   | String              | @map("content_type")                                                                                               |
| byteSize      | Int                 | @map("byte_size")                                                                                                  |
| acceptedAt    | DateTime(precision: | 6) @map("accepted_at")                                                                                             |
| userAccount   | UserAccount         | @relation(fields: [userAccountId], references: [id], onDelete: Restrict, map: "user_avatars_user_account_id_fkey") |

## UserMfaFactor

Owner: `auth`

| Column                | Type                | Attributes                                                                                                             |
| --------------------- | ------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| factorId              | String              | @id(map: "user_mfa_factors_pkey") @map("factor_id")                                                                    |
| userAccountId         | String              | @unique(map: "user_mfa_factors_user_account_id_key") @map("user_account_id")                                           |
| secretKeyId           | String              | @map("secret_key_id")                                                                                                  |
| secretCiphertext      | String              | @map("secret_ciphertext")                                                                                              |
| status                | String              |                                                                                                                        |
| createdAt             | DateTime(precision: | 6) @map("created_at")                                                                                                  |
| updatedAt             | DateTime(precision: | 6) @map("updated_at")                                                                                                  |
| lastTotpStep          | BigInt?             | @map("last_totp_step")                                                                                                 |
| recoveryCodesRevision | BigInt              | @default(0) @map("recovery_codes_revision")                                                                            |
| userAccount           | UserAccount         | @relation(fields: [userAccountId], references: [id], onDelete: Restrict, map: "user_mfa_factors_user_account_id_fkey") |

## UserMfaRecoveryCode

Owner: `auth`

| Column        | Type                | Attributes                                                                                                                                                           |
| ------------- | ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| userAccountId | String              | @map("user_account_id")                                                                                                                                              |
| codeHash      | String              | @map("code_hash")                                                                                                                                                    |
| createdAt     | DateTime(precision: | 6) @map("created_at")                                                                                                                                                |
| consumedAt    | DateTime(precision: | 6)? @map("consumed_at")                                                                                                                                              |
| userAccount   | UserAccount         | @relation(fields: [userAccountId], references: [id], onDelete: Restrict, map: "user_mfa_recovery_codes_user_account_id_fkey", index: "user_mfa_recovery_codes_pkey") |

## WebSession

Owner: `auth`

| Column        | Type                | Attributes                                                                                                         |
| ------------- | ------------------- | ------------------------------------------------------------------------------------------------------------------ |
| id            | String              | @id(map: "web_sessions_pkey")                                                                                      |
| userAccountId | String              | @map("user_account_id")                                                                                            |
| tokenHash     | String              | @unique(map: "web_sessions_token_hash_key") @map("token_hash")                                                     |
| createdAt     | DateTime(precision: | 6) @map("created_at")                                                                                              |
| expiresAt     | DateTime(precision: | 6) @map("expires_at")                                                                                              |
| lastRenewedAt | DateTime(precision: | 6) @map("last_renewed_at")                                                                                         |
| revokedAt     | DateTime(precision: | 6)? @map("revoked_at")                                                                                             |
| proofKeyJkt   | String?             | @map("proof_key_jkt")                                                                                              |
| userAccount   | UserAccount         | @relation(fields: [userAccountId], references: [id], onDelete: Restrict, map: "web_sessions_user_account_id_fkey") |

## WritingChartRevocationAudit

Owner: `writing`

| Column             | Type                | Attributes                                                                                                                                       |
| ------------------ | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| id                 | String              | @id(map: "writing_chart_revocation_audits_pkey")                                                                                                 |
| assetId            | String              | @map("asset_id")                                                                                                                                 |
| actorUserAccountId | String              | @map("actor_user_account_id")                                                                                                                    |
| occurredAt         | DateTime(precision: | 6) @map("occurred_at")                                                                                                                           |
| phase              | String              |                                                                                                                                                  |
| originOutcome      | String?             | @map("origin_outcome")                                                                                                                           |
| edgeOutcome        | String?             | @map("edge_outcome")                                                                                                                             |
| edgeStatus         | Int?                | @map("edge_status")                                                                                                                              |
| actorSource        | String              | @default("legacy_unknown") @map("actor_source")                                                                                                  |
| actorUserAccount   | UserAccount         | @relation(fields: [actorUserAccountId], references: [id], onDelete: Restrict, map: "writing_chart_revocation_audits_actor_user_account_id_fkey") |

## WritingChartUpload

Owner: `writing`

| Column                         | Type                | Attributes                                                                    |
| ------------------------------ | ------------------- | ----------------------------------------------------------------------------- |
| id                             | String              | @id(map: "writing_chart_uploads_pkey")                                        |
| organizationId                 | String              | @map("organization_id")                                                       |
| endUserId                      | String              | @map("end_user_id")                                                           |
| environment                    | String              |                                                                               |
| stagingKey                     | String              | @unique(map: "writing_chart_uploads_staging_key_key") @map("staging_key")     |
| publishedKey                   | String              | @unique(map: "writing_chart_uploads_published_key_key") @map("published_key") |
| contentType                    | String              | @map("content_type")                                                          |
| byteSize                       | Int                 | @map("byte_size")                                                             |
| status                         | String              | @default("open")                                                              |
| imageUrl                       | String?             | @map("image_url")                                                             |
| createdAt                      | DateTime(precision: | 6) @map("created_at")                                                         |
| expiresAt                      | DateTime(precision: | 6) @map("expires_at")                                                         |
| publishedAt                    | DateTime(precision: | 6)? @map("published_at")                                                      |
| retentionExpiresAt             | DateTime(precision: | 6)? @map("retention_expires_at")                                              |
| publicationStartedAt           | DateTime(precision: | 6)? @map("publication_started_at")                                            |
| publicationUnresolvedAt        | DateTime(precision: | 6)? @map("publication_unresolved_at")                                         |
| publicationUnresolvedAttemptAt | DateTime(precision: | 6)? @map("publication_unresolved_attempt_at")                                 |
| generationKey                  | String?             | @map("generation_key")                                                        |

## WritingEmbedConfig

Owner: `writing`

| Column         | Type                | Attributes                                              |
| -------------- | ------------------- | ------------------------------------------------------- |
| embedId        | String              | @id(map: "writing_embed_configs_pkey") @map("embed_id") |
| organizationId | String              | @map("organization_id")                                 |
| environment    | String              |                                                         |
| origins        | String?[]           |                                                         |
| createdAt      | DateTime(precision: | 6) @default(now()) @map("created_at")                   |
| updatedAt      | DateTime(precision: | 6) @default(now()) @map("updated_at")                   |

## WritingPracticeExercise

Owner: `writing`

| Column                        | Type                           | Attributes                                                      |
| ----------------------------- | ------------------------------ | --------------------------------------------------------------- |
| exerciseId                    | String                         | @id(map: "writing_practice_exercises_pkey") @map("exercise_id") |
| environment                   | String                         |                                                                 |
| organizationId                | String                         | @map("organization_id")                                         |
| endUserId                     | String                         | @map("end_user_id")                                             |
| sessionId                     | String?                        | @map("session_id")                                              |
| exerciseIndex                 | Int?                           | @map("exercise_index")                                          |
| meta                          | Json(storage:                  | jsonb)                                                          |
| exercise                      | Json(storage:                  | jsonb)                                                          |
| plannedTypes                  | Json(storage:                  | jsonb) @map("planned_types")                                    |
| createdAt                     | DateTime(precision:            | 6) @default(now()) @map("created_at")                           |
| writingEmbedGradeReservations | WritingEmbedGradeReservation[] |                                                                 |
| writingEmbedSessions          | WritingEmbedSession[]          |                                                                 |
| writingPracticeAttempts       | WritingPracticeAttempt[]       |                                                                 |
| writingPracticeGrades         | WritingPracticeGrade[]         |                                                                 |

## WritingEmbedGradeReservation

Owner: `writing`

| Column         | Type                    | Attributes                                                                                                                                                                                   |
| -------------- | ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| reservationId  | String                  | @id(map: "writing_embed_grade_reservations_pkey") @map("reservation_id")                                                                                                                     |
| exerciseId     | String                  | @map("exercise_id")                                                                                                                                                                          |
| environment    | String                  |                                                                                                                                                                                              |
| organizationId | String                  | @map("organization_id")                                                                                                                                                                      |
| endUserId      | String                  | @map("end_user_id")                                                                                                                                                                          |
| questionNo     | Int                     | @map("question_no")                                                                                                                                                                          |
| state          | String                  |                                                                                                                                                                                              |
| reservedAt     | DateTime(precision:     | 6) @map("reserved_at")                                                                                                                                                                       |
| expiresAt      | DateTime(precision:     | 6) @map("expires_at")                                                                                                                                                                        |
| consumedAt     | DateTime(precision:     | 6)? @map("consumed_at")                                                                                                                                                                      |
| exercise       | WritingPracticeExercise | @relation(fields: [exerciseId], references: [exerciseId], onDelete: Cascade, map: "writing_embed_grade_reservations_exercise_id_fkey", index: "writing_embed_grade_reservations_window_idx") |

## WritingEmbedSession

Owner: `writing`

| Column         | Type                    | Attributes                                                                                                                   |
| -------------- | ----------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| tokenHash      | String                  | @id(map: "writing_embed_sessions_pkey") @map("token_hash")                                                                   |
| apiKeyHash     | String                  | @map("api_key_hash")                                                                                                         |
| environment    | String                  |                                                                                                                              |
| organizationId | String                  | @map("organization_id")                                                                                                      |
| endUserId      | String                  | @map("end_user_id")                                                                                                          |
| exerciseId     | String                  | @map("exercise_id")                                                                                                          |
| embedId        | String                  | @map("embed_id")                                                                                                             |
| parentOrigin   | String                  | @map("parent_origin")                                                                                                        |
| expiresAt      | DateTime(precision:     | 6) @map("expires_at")                                                                                                        |
| createdAt      | DateTime(precision:     | 6) @default(now()) @map("created_at")                                                                                        |
| exercise       | WritingPracticeExercise | @relation(fields: [exerciseId], references: [exerciseId], onDelete: Cascade, map: "writing_embed_sessions_exercise_id_fkey") |

## WritingPracticeAttempt

Owner: `writing`

| Column            | Type                    | Attributes                                                                                                                                                                       |
| ----------------- | ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| attemptId         | String                  | @id(map: "writing_practice_attempts_pkey") @map("attempt_id")                                                                                                                    |
| exerciseId        | String                  | @map("exercise_id")                                                                                                                                                              |
| environment       | String                  |                                                                                                                                                                                  |
| organizationId    | String                  | @map("organization_id")                                                                                                                                                          |
| endUserId         | String                  | @map("end_user_id")                                                                                                                                                              |
| answersFormat     | String                  | @map("answers_format")                                                                                                                                                           |
| answers           | Json(storage:           | jsonb)                                                                                                                                                                           |
| reportedScore     | Json(storage:           | jsonb)? @map("reported_score")                                                                                                                                                   |
| verifiedScore     | Json(storage:           | jsonb)? @map("verified_score")                                                                                                                                                   |
| durationMs        | Int?                    | @map("duration_ms")                                                                                                                                                              |
| completedAt       | String?                 | @map("completed_at")                                                                                                                                                             |
| serverReceiptTime | DateTime(precision:     | 6) @map("server_receipt_time")                                                                                                                                                   |
| status            | String                  |                                                                                                                                                                                  |
| aggregateTenths   | Int?                    | @map("aggregate_tenths")                                                                                                                                                         |
| gradeVerification | Json(storage:           | jsonb)? @map("grade_verification")                                                                                                                                               |
| fromEmbedSession  | Boolean                 | @default(false) @map("from_embed_session")                                                                                                                                       |
| exercise          | WritingPracticeExercise | @relation(fields: [exerciseId], references: [exerciseId], onDelete: Cascade, map: "writing_practice_attempts_exercise_id_fkey", index: "writing_practice_attempts_exercise_idx") |

## WritingPracticeDevAttempt

Owner: `gateway`

| Column    | Type                | Attributes                                     |
| --------- | ------------------- | ---------------------------------------------- |
| id        | Uuid                | @id(map: "writing_practice_dev_attempts_pkey") |
| createdAt | DateTime(precision: | 6) @default(now()) @map("created_at")          |

## WritingPracticeDevControl

Owner: `gateway`

| Column | Type    | Attributes                                    |
| ------ | ------- | --------------------------------------------- |
| id     | BigInt  | @id(map: "writing_practice_dev_control_pkey") |
| paused | Boolean |                                               |

## WritingPracticeGrade

Owner: `writing`

| Column         | Type                    | Attributes                                                                                                                    |
| -------------- | ----------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| gradeId        | String                  | @id(map: "writing_practice_grades_pkey") @map("grade_id")                                                                     |
| exerciseId     | String                  | @map("exercise_id")                                                                                                           |
| environment    | String                  |                                                                                                                               |
| organizationId | String                  | @map("organization_id")                                                                                                       |
| endUserId      | String                  | @map("end_user_id")                                                                                                           |
| questionNo     | Int                     | @map("question_no")                                                                                                           |
| answerSha256   | String                  | @map("answer_sha256")                                                                                                         |
| outcome        | String                  |                                                                                                                               |
| score          | Int?                    |                                                                                                                               |
| feedback       | String?                 |                                                                                                                               |
| errorCode      | String?                 | @map("error_code")                                                                                                            |
| errorRetryable | Boolean?                | @map("error_retryable")                                                                                                       |
| createdAt      | DateTime(precision:     | 6) @map("created_at")                                                                                                         |
| exercise       | WritingPracticeExercise | @relation(fields: [exerciseId], references: [exerciseId], onDelete: Cascade, map: "writing_practice_grades_exercise_id_fkey") |

## WritingPracticeSessionAssignment

Owner: `gateway`

| Column         | Type    | Attributes                                                                |
| -------------- | ------- | ------------------------------------------------------------------------- |
| sessionKey     | String  | @id(map: "writing_practice_session_assignments_pkey") @map("session_key") |
| organizationId | String  | @map("organization_id")                                                   |
| endUserId      | String  | @map("end_user_id")                                                       |
| useDev         | Boolean | @map("use_dev")                                                           |
