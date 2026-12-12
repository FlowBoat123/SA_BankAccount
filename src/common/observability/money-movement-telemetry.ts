import { Injectable } from '@nestjs/common';

const COUNTERS = [
  'attempts', 'committed', 'rejected', 'retries', 'retry_exhausted',
  // Transfer admission outcomes, one per request while admission is enabled.
  'queue_admitted', 'queue_full', 'queue_timeout', 'queue_cancelled',
] as const;
const TIMINGS = [
  'transaction_start', 'transaction_callback', 'transaction_finish',
  'transaction_attempt', 'account_lock_query',
  // One observation per transfer write statement: three in batch mode, one compact.
  'transfer_write',
  // Time each request spent in the admission queue, whatever the outcome
  // (0 when it started at once or found the queue full).
  'transfer_queue_wait',
] as const;
const COUNTER_NAMES = new Set<string>(COUNTERS);
const TIMING_NAMES = new Set<string>(TIMINGS);
const BUCKETS_MS = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10000];

export type MovementCounter = typeof COUNTERS[number];
export type MovementTiming = typeof TIMINGS[number];

interface TimingAggregate {
  count: number;
  sumMs: number;
  maxMs: number;
  /** Cumulative counts at each inclusive upper bound; count includes overflow. */
  buckets: number[];
}

/** Process-local aggregates with fixed metric names and no per-request samples. */
@Injectable()
export class MoneyMovementTelemetry {
  private counters: Partial<Record<MovementCounter, number>> = {};
  private timings: Partial<Record<MovementTiming, TimingAggregate>> = {};

  increment(name: MovementCounter): void {
    if (!COUNTER_NAMES.has(name)) return;
    this.counters[name] = (this.counters[name] ?? 0) + 1;
  }

  observe(name: MovementTiming, milliseconds: number): void {
    if (!TIMING_NAMES.has(name) || !Number.isFinite(milliseconds)) return;
    const value = Math.max(0, milliseconds);
    const metric = this.timings[name] ??= {
      count: 0, sumMs: 0, maxMs: 0, buckets: BUCKETS_MS.map(() => 0),
    };
    metric.count++;
    metric.sumMs += value;
    metric.maxMs = Math.max(metric.maxMs, value);
    for (let i = 0; i < BUCKETS_MS.length; i++) {
      if (value <= BUCKETS_MS[i]) metric.buckets[i]++;
    }
  }

  snapshot() {
    return structuredClone({
      counters: this.counters,
      timings: this.timings,
      bucketUpperBoundsMs: BUCKETS_MS,
    });
  }

  reset(): void {
    this.counters = {};
    this.timings = {};
  }
}
