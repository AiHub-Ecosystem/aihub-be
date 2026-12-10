/**
 * The sandbox-trial allowance decisions api-key authentication consults
 * (#1528). Ownership stays with sandbox-trial; this facade is the seam
 * cross-feature consumers import.
 */
export {
  sandboxTrialApprovedForMonth,
  sandboxTrialDenied,
} from '@/modules/identity/sandbox-trial/application/sandbox-trial-policy';
