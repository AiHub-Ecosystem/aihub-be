import { Gauge, type Registry } from '@prometheus-io/client';

const NAME = 'aihub_email_outbox_undeliverable_key_held';
const CHECK = 'keyring';

/**
 * 1 while an active Undeliverable Recipient listing depends on a key version
 * this instance does not hold, 0 otherwise. Set from the same read-only check
 * the poller runs before spending capacity, so the alert stays firing for as
 * long as mail is held even when no dispatch is attempted.
 *
 * The constant label exists because prom-client writes a labelless gauge at 0
 * when it is constructed, which would report "not held" before the first read
 * or after a failed one. With a label set the series is absent until a read
 * succeeds; the version and address stay out of it, since both are unbounded.
 */
export function registerEmailOutboxUndeliverableKeyHeldMetric(
  registry: Registry,
): {
  setSource(next: (() => Promise<boolean>) | undefined): void;
} {
  let source: (() => Promise<boolean>) | undefined;
  let pending: Promise<void> | undefined;
  async function collect(): Promise<void> {
    if (source === undefined) return Promise.resolve();
    pending ??= (async () => {
      try {
        held.set({ check: CHECK }, (await source?.()) ? 1 : 0);
      } catch {
        // Keep the last observed value once read: a failed read must not
        // report "not held" (0) nor restart the alert's for-window.
      } finally {
        pending = undefined;
      }
    })();
    return pending;
  }
  const held = new Gauge({
    name: NAME,
    help: '1 while an active Undeliverable Recipient listing depends on a key version this instance does not hold.',
    labelNames: ['check'],
    registers: [registry],
    collect,
  });

  return {
    setSource(next: typeof source): void {
      source = next;
      // An unwired or stopped process must expose no series rather than a 0
      // that reads as "nothing is held".
      if (next === undefined) held.reset();
    },
  };
}
