import type {
  ReserveEmbedGradeResult,
  WritingEmbedGradeReservationRepositoryPort,
} from '@/modules/writing/grading/application/embed-session/writing-embed-grade-reservation.port';
import type { WritingPracticeExerciseOwner } from '@/modules/writing/grading/domain/writing-practice-exercise';

interface StoredReservation {
  readonly reservationId: string;
  readonly owner: WritingPracticeExerciseOwner;
  readonly exerciseId: string;
  readonly questionNo: number;
  state: 'reserved' | 'consumed';
  readonly reservedAt: Date;
  expiresAt: Date;
  consumedAt: Date | null;
}

/** Test double that mirrors the Postgres locking, lease, and 24-hour window rules. */
export class InMemoryWritingEmbedGradeReservationRepository
  implements WritingEmbedGradeReservationRepositoryPort
{
  private readonly rows = new Map<string, StoredReservation>();
  private readonly missingExercises = new Set<string>();
  private clock = new Date('2026-12-27T01:00:00.000Z');
  private readonly locks = new Map<string, Promise<void>>();

  setNow(now: Date): void {
    this.clock = now;
  }

  now(): Date {
    return this.clock;
  }

  markExerciseMissing(exerciseId: string): void {
    this.missingExercises.add(exerciseId);
  }

  get reservationCount(): number {
    return this.rows.size;
  }

  stateOf(reservationId: string): 'reserved' | 'consumed' | undefined {
    return this.rows.get(reservationId)?.state;
  }

  all(): readonly StoredReservation[] {
    return [...this.rows.values()].map((row) => ({ ...row }));
  }

  async reserve(input: {
    readonly reservationId: string;
    readonly owner: WritingPracticeExerciseOwner;
    readonly exerciseId: string;
    readonly questionNo: number;
    readonly limit: number;
    readonly windowMs: number;
    readonly leaseMs: number;
  }): Promise<ReserveEmbedGradeResult> {
    const previous = this.locks.get(input.exerciseId) ?? Promise.resolve();
    let unlock: (() => void) | undefined;
    const current = new Promise<void>((resolve) => {
      unlock = resolve;
    });
    this.locks.set(
      input.exerciseId,
      previous.then(() => current),
    );
    await previous;
    try {
      if (this.missingExercises.has(input.exerciseId)) {
        return { kind: 'not_found' };
      }
      const now = this.clock;
      const windowStart = now.getTime() - input.windowMs;
      const recent = [...this.rows.values()]
        .filter(
          (row) =>
            row.exerciseId === input.exerciseId &&
            row.questionNo === input.questionNo &&
            row.reservedAt.getTime() > windowStart &&
            row.expiresAt.getTime() > now.getTime(),
        )
        .sort((a, b) => b.reservedAt.getTime() - a.reservedAt.getTime())
        .slice(0, input.limit);
      if (recent.length >= input.limit) {
        const earliestFreeAt = Math.min(
          ...recent.map((row) => row.expiresAt.getTime()),
        );
        return {
          kind: 'limit_exceeded',
          retryAfterMs: Math.max(1, Math.ceil(earliestFreeAt - now.getTime())),
        };
      }
      this.rows.set(input.reservationId, {
        reservationId: input.reservationId,
        owner: input.owner,
        exerciseId: input.exerciseId,
        questionNo: input.questionNo,
        state: 'reserved',
        reservedAt: new Date(now.getTime()),
        expiresAt: new Date(now.getTime() + input.leaseMs),
        consumedAt: null,
      });
      return { kind: 'reserved', reservationId: input.reservationId };
    } finally {
      unlock?.();
    }
  }

  async consume(_transaction: unknown, reservationId: string): Promise<void> {
    const row = this.rows.get(reservationId);
    if (row?.state !== 'reserved') return;
    row.state = 'consumed';
    row.consumedAt = new Date(this.clock.getTime());
    row.expiresAt = new Date(row.reservedAt.getTime() + 24 * 60 * 60 * 1_000);
  }

  async release(reservationId: string): Promise<void> {
    const row = this.rows.get(reservationId);
    if (row?.state === 'reserved') {
      this.rows.delete(reservationId);
    }
  }

  async deleteExpired(cutoff: Date, limit: number): Promise<number> {
    const expired = [...this.rows.values()]
      .filter((row) => row.expiresAt.getTime() <= cutoff.getTime())
      .sort((a, b) => a.expiresAt.getTime() - b.expiresAt.getTime())
      .slice(0, limit);
    for (const row of expired) {
      this.rows.delete(row.reservationId);
    }
    return expired.length;
  }
}
