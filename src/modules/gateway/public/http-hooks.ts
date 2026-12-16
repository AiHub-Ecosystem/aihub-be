export { registerSheddingGuard } from '@/modules/gateway/admission/presentation/shedding.hook';
export { registerProcessPressureGuard } from '@/modules/gateway/admission/presentation/process-pressure.hook';
export { recordTierOutcome } from '@/modules/gateway/admission/presentation/shedding-metrics';
export type { RequestTier } from '@/modules/gateway/admission/application/shedding/request-tier';
