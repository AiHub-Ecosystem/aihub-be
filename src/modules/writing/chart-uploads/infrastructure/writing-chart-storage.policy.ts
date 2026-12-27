import type { WritingChartEnvironment } from '@/modules/writing/chart-uploads/domain/writing-chart-upload';

export const WRITING_CHART_BUCKETS: Record<
  WritingChartEnvironment,
  { readonly staging: string; readonly public: string }
> = {
  production: {
    staging: 'aihub-writing-chart-staging',
    public: 'aihub-writing-charts',
  },
  sandbox: {
    staging: 'aihub-sandbox-writing-chart-staging',
    public: 'aihub-sandbox-writing-charts',
  },
};

// WISPACE-owned public bucket holding content-addressed Task 1 charts (ADR-0060, ADR-0283).
export const SHARED_TASK1_CHART_BUCKET = 'ielts-task1';
