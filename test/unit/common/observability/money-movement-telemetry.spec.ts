import {
  MoneyMovementTelemetry,
  MovementCounter,
  MovementTiming,
} from '@src/common/observability/money-movement-telemetry';

describe('MoneyMovementTelemetry', () => {
  it('aggregates timings in milliseconds with cumulative inclusive buckets', () => {
    const telemetry = new MoneyMovementTelemetry();
    telemetry.increment('attempts');
    telemetry.increment('attempts');
    for (const value of [0, 2, 10, 15]) telemetry.observe('account_lock_query', value);

    const snapshot = telemetry.snapshot();
    expect(snapshot.counters).toEqual({ attempts: 2 });
    expect(snapshot.bucketUpperBoundsMs).toEqual([1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10000]);
    expect(snapshot.timings.account_lock_query).toEqual({
      count: 4, sumMs: 27, maxMs: 15,
      buckets: [1, 2, 2, 3, 4, 4, 4, 4, 4, 4, 4, 4, 4],
    });
  });

  it('ignores unknown names and non-finite values; overflow remains in count and max', () => {
    const telemetry = new MoneyMovementTelemetry();
    telemetry.increment('private-account-id' as MovementCounter);
    telemetry.observe('private-account-id' as MovementTiming, 5);
    for (const value of [NaN, Infinity, -Infinity]) telemetry.observe('account_lock_query', value);
    expect(telemetry.snapshot().counters).toEqual({});
    expect(telemetry.snapshot().timings).toEqual({});

    telemetry.observe('account_lock_query', -1);
    telemetry.observe('account_lock_query', 15000);
    expect(telemetry.snapshot().timings.account_lock_query).toEqual({
      count: 2, sumMs: 15000, maxMs: 15000, buckets: Array(13).fill(1),
    });
  });

  it('returns detached snapshots and resets without changing earlier snapshots', () => {
    const telemetry = new MoneyMovementTelemetry();
    telemetry.increment('committed');
    telemetry.observe('transaction_attempt', 5);
    const saved = telemetry.snapshot();
    const edited = telemetry.snapshot();
    edited.counters.committed = 999;
    edited.timings.transaction_attempt!.buckets[0] = 999;
    edited.bucketUpperBoundsMs[0] = 999;
    expect(telemetry.snapshot()).toEqual(saved);

    telemetry.reset();
    expect(telemetry.snapshot().counters).toEqual({});
    expect(telemetry.snapshot().timings).toEqual({});
    expect(saved.counters.committed).toBe(1);
    expect(saved.timings.transaction_attempt?.count).toBe(1);
  });
});
