import {
  Logger,
  type OnApplicationShutdown,
  type OnModuleInit,
} from '@nestjs/common';

import {
  backgroundWorkSettled,
  backgroundWorkStarted,
} from '@/common/http/runtime/background-work-tracker';
import { JitteredTimer } from '@/common/time/jittered-timer';
import {
  UNMETERED_RESULT_RECOVERY_INTERVAL_MS,
  type UnmeteredResultRecoveryService,
} from '@/modules/metering/usage-recording/application/recovery/unmetered-result-recovery';

/** Runs the Unmetered result recovery sweep every five minutes, jittered (#510, ADR-0257). */
export class UnmeteredResultRecoveryScheduler
  implements OnModuleInit, OnApplicationShutdown
{
  private readonly logger = new Logger(UnmeteredResultRecoveryScheduler.name);
  private readonly timer: JitteredTimer;
  private running: Promise<void> | undefined;
  private stopping = false;

  constructor(
    private readonly recovery: Pick<UnmeteredResultRecoveryService, 'recover'>,
    private readonly enabled: boolean,
    private readonly now: () => Date = () => new Date(),
    intervalMs: number = UNMETERED_RESULT_RECOVERY_INTERVAL_MS,
  ) {
    this.timer = new JitteredTimer(() => this.runPass(), intervalMs);
  }

  onModuleInit(): void {
    if (!this.enabled) return;
    this.timer.start();
  }

  async onApplicationShutdown(): Promise<void> {
    this.stopping = true;
    this.timer.stop();
    await this.running;
  }

  private runPass(): void {
    if (this.stopping || this.running !== undefined) return;
    backgroundWorkStarted();
    this.running = this.recovery
      .recover(this.now())
      .then(() => undefined)
      .catch(() => {
        this.logger.error({ event: 'unmetered_result_recovery_failed' });
      })
      .finally(() => {
        this.running = undefined;
        backgroundWorkSettled();
      });
  }
}
