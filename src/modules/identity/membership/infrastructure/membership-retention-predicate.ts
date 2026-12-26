import type { MembershipRetentionPredicate } from '@/modules/auth/accounts/application/pending-registration-membership.port';

/**
 * The Identity-owned retention test for pending-registration expiry (#2631):
 * an account a Membership holds (its first owner, ADR-0045) is retained, not
 * expired. Bound into Auth's single expiry statement by the Operator CLI
 * composition root, so check and delete stay atomic (#1041).
 */
export const membershipRetentionPredicate: MembershipRetentionPredicate = (
  accountAlias,
) => `EXISTS (
        SELECT 1 FROM organization_members member
        WHERE member.user_account_id = ${accountAlias}.id
      )`;
