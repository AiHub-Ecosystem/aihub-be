import {
  ProcessPressureSampler,
  eventLoopSampleMs,
  heapSampleRatio,
  processCpuSampleCores,
} from './process-pressure-sampler';

function delayUsage(heapUsed: number, heapLimit: number) {
  return { heapUsed, heapLimit };
}

describe('process pressure sampling', () => {
  it('reads the window p99 of its own event-loop monitor in milliseconds', () => {
    const monitor = {
      percentile: jest.fn(() => 250_000_000),
      reset: jest.fn(),
      enable: jest.fn(),
      disable: jest.fn(),
    };

    expect(eventLoopSampleMs(monitor)).toBe(250);
    expect(monitor.reset).not.toHaveBeenCalled();
  });

  it('reads heap use as a ratio of the V8 heap limit', () => {
    expect(heapSampleRatio(delayUsage(900, 1_000))).toBeCloseTo(0.9);
  });

  it('reports no heap ratio without a positive limit', () => {
    expect(heapSampleRatio(delayUsage(900, 0))).toBe(0);
  });

  it('measures process CPU against the wall time of each sample interval', () => {
    let cpuUsage = { user: 0, system: 0 };
    let nowNanoseconds = 0n;
    const monitor = {
      percentile: jest.fn(() => 0),
      reset: jest.fn(),
      enable: jest.fn(),
      disable: jest.fn(),
    };
    const sampler = new ProcessPressureSampler(
      () => monitor,
      () => delayUsage(1, 2),
      () => cpuUsage,
      () => nowNanoseconds,
    );

    cpuUsage = { user: 10_000, system: 0 };
    nowNanoseconds = 1_000_000_000n;
    expect(sampler.sample().processCpuCores).toBeCloseTo(0.01);

    cpuUsage = { user: 20_000, system: 0 };
    nowNanoseconds = 3_000_000_000n;
    expect(sampler.sample().processCpuCores).toBeCloseTo(0.005);
    expect(processCpuSampleCores(cpuUsage, cpuUsage, 0n)).toBe(0);
  });

  it('keeps one monitor of its own across reads and resets each window', () => {
    const monitor = {
      percentile: jest.fn(() => 0),
      reset: jest.fn(),
      enable: jest.fn(),
      disable: jest.fn(),
    };
    const sampler = new ProcessPressureSampler(
      () => monitor,
      () => delayUsage(1, 2),
    );

    sampler.sample();
    sampler.sample();

    expect(monitor.enable).toHaveBeenCalledTimes(1);
    expect(monitor.reset).toHaveBeenCalledTimes(2);
  });

  it('does not share the metrics monitor, so a scrape cannot clear it', () => {
    // The metrics histogram resets on every scrape; the pressure source is a
    // separate monitor, so reading one leaves the other's window untouched.
    const pressureMonitor = {
      percentile: jest.fn(() => 300_000_000),
      reset: jest.fn(),
      enable: jest.fn(),
      disable: jest.fn(),
    };
    const scrapeMonitor = {
      percentile: jest.fn(() => 0),
      reset: jest.fn(),
      enable: jest.fn(),
      disable: jest.fn(),
    };
    const sampler = new ProcessPressureSampler(
      () => pressureMonitor,
      () => delayUsage(1, 2),
    );

    const beforeScrape = sampler.sample();
    scrapeMonitor.reset();
    const afterScrape = sampler.sample();

    expect(scrapeMonitor.enable).not.toHaveBeenCalled();
    expect(afterScrape.eventLoopMs).toBe(beforeScrape.eventLoopMs);
  });
});
