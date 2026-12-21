import { billingAdjustmentTarget } from './restore-baseline-fields';

describe('billingAdjustmentTarget', () => {
  it('accepts a non-empty request id list', () => {
    expect(
      billingAdjustmentTarget({ request_ids: ['req_1', 'req_2'] }),
    ).toEqual({ request_ids: ['req_1', 'req_2'] });
  });

  it('accepts an ordered ISO period', () => {
    expect(
      billingAdjustmentTarget({
        period: {
          from: '2026-12-01T00:00:00.000Z',
          to: '2026-12-02T00:00:00.000Z',
        },
      }),
    ).toEqual({
      period: {
        from: '2026-12-01T00:00:00.000Z',
        to: '2026-12-02T00:00:00.000Z',
      },
    });
  });

  it('accepts and preserves ordered period bounds with timezone offsets', () => {
    expect(
      billingAdjustmentTarget({
        period: {
          from: '2026-11-01T00:00:00+07:00',
          to: '2026-11-02T00:00:00+07:00',
        },
      }),
    ).toEqual({
      period: {
        from: '2026-11-01T00:00:00+07:00',
        to: '2026-11-02T00:00:00+07:00',
      },
    });
  });

  it.each([
    ['an empty id list', { request_ids: [] }],
    [
      'a reversed period',
      {
        period: {
          from: '2026-12-02T00:00:00.000Z',
          to: '2026-12-01T00:00:00.000Z',
        },
      },
    ],
    [
      'an invalid period bound',
      { period: { from: 'not-a-timestamp', to: '2026-12-02T00:00:00.000Z' } },
    ],
    ['an unknown shape', { requests: 3 }],
  ])('refuses %s', (_name, value) => {
    let code: string | undefined;
    try {
      billingAdjustmentTarget(value);
    } catch (error) {
      code =
        typeof error === 'object' && error !== null && 'code' in error
          ? String(error.code)
          : undefined;
    }
    expect(code).toBe('RESTORE_BASELINE_INVALID');
  });
});
