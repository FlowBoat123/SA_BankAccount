import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { performance } from 'node:perf_hooks';
import { MoneyMovementTelemetry } from '@src/common/observability/money-movement-telemetry';
import { TransferOverloadedError } from '../domain/errors';

export type TransferAdmissionMode = 'off' | 'global' | 'account';

interface Waiter {
  keys: readonly string[];
  admit: () => void;
}

/**
 * Bounds how many transfers this API process runs at once. A request takes a
 * slot before it asks the pool for a connection or opens a transaction, so
 * requests over the limit wait here instead of holding a connection while they
 * wait for a row lock in PostgreSQL.
 *
 * - off: no limit; row locks in PostgreSQL alone order the transfers.
 * - global: at most TRANSFER_ACTIVE_LIMIT transfers run and up to
 *   TRANSFER_QUEUE_LIMIT more wait in arrival order, each for at most
 *   TRANSFER_QUEUE_WAIT_MS. A request that finds the queue full, or waits too
 *   long, fails with TransferOverloadedError and never reaches the database,
 *   so the client can retry with the same Idempotency-Key.
 * - account: the same limits, and a transfer also waits while an earlier one
 *   with the same source account ID or the same recipient account number is
 *   running or queued, so those keep their order. A transfer that shares no
 *   key with the ones ahead of it may pass them.
 *
 * Account keys come from the request as sent: the source ID and the recipient
 * number. A→B and B→A therefore get different keys and do not queue behind
 * each other although they lock the same rows; looking up the recipient's ID
 * first would cost a query before admission. Money stays correct either way,
 * since the row locks in PostgreSQL still order those transfers.
 *
 * A queued request whose signal aborts (the client disconnected) leaves the
 * queue at once. A transfer that has started is never interrupted: it commits
 * or rolls back as usual, and the client reads the result by sending the same
 * Idempotency-Key again.
 *
 * Limits are per process. Row locks still protect the balances; admission only
 * bounds the load.
 */
@Injectable()
export class TransferAdmission {
  private readonly mode: TransferAdmissionMode;
  private readonly activeLimit: number;
  private readonly queueLimit: number;
  private readonly waitMs: number;
  private readonly queue: Waiter[] = [];
  /** Keys of the transfers that are running (account mode). */
  private readonly held = new Set<string>();
  private active = 0;

  constructor(config: ConfigService, private readonly telemetry: MoneyMovementTelemetry) {
    this.mode = config.getOrThrow('TRANSFER_ADMISSION');
    this.activeLimit = config.getOrThrow('TRANSFER_ACTIVE_LIMIT');
    this.queueLimit = config.getOrThrow('TRANSFER_QUEUE_LIMIT');
    this.waitMs = config.getOrThrow('TRANSFER_QUEUE_WAIT_MS');
  }

  /**
   * Runs work once a slot is free (and, in account mode, its accounts). If
   * signal aborts before that, rejects with signal.reason and never runs work.
   */
  async run<T>(
    sourceAccountId: string,
    destinationAccountNumber: string,
    work: () => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    if (this.mode === 'off') return work();
    signal?.throwIfAborted();
    const keys = this.mode === 'account'
      ? [`source:${sourceAccountId}`, `recipient:${destinationAccountNumber}`]
      : [];
    await this.acquire(keys, signal);
    try {
      return await work();
    } finally {
      this.release(keys);
    }
  }

  private acquire(keys: readonly string[], signal?: AbortSignal): Promise<void> {
    const enqueuedAt = performance.now();
    if (this.canStartNow(keys)) {
      this.start(keys, enqueuedAt);
      return Promise.resolve();
    }
    if (this.queue.length >= this.queueLimit) {
      this.telemetry.increment('queue_full');
      this.telemetry.observe('transfer_queue_wait', 0);
      return Promise.reject(new TransferOverloadedError());
    }
    return new Promise<void>((resolve, reject) => {
      const waiter: Waiter = {
        keys,
        admit: () => {
          stopWaiting();
          this.start(keys, enqueuedAt);
          resolve();
        },
      };
      const leave = (outcome: 'queue_timeout' | 'queue_cancelled', error: unknown) => {
        const index = this.queue.indexOf(waiter);
        if (index < 0) return; // already admitted
        this.queue.splice(index, 1);
        stopWaiting();
        this.telemetry.increment(outcome);
        this.telemetry.observe('transfer_queue_wait', performance.now() - enqueuedAt);
        reject(error);
        // In account mode this waiter may have kept later ones waiting.
        this.admitWaiting();
      };
      const onAbort = () => leave('queue_cancelled', signal!.reason);
      const timer = setTimeout(() => leave('queue_timeout', new TransferOverloadedError()), this.waitMs);
      const stopWaiting = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      };
      this.queue.push(waiter);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  /** A new transfer may not pass a queued one that shares a key with it. */
  private canStartNow(keys: readonly string[]): boolean {
    return this.active < this.activeLimit && keys.every(key =>
      !this.held.has(key) && !this.queue.some(waiter => waiter.keys.includes(key)));
  }

  private start(keys: readonly string[], enqueuedAt: number): void {
    this.active++;
    for (const key of keys) this.held.add(key);
    this.telemetry.increment('queue_admitted');
    this.telemetry.observe('transfer_queue_wait', performance.now() - enqueuedAt);
  }

  private release(keys: readonly string[]): void {
    this.active--;
    for (const key of keys) this.held.delete(key);
    this.admitWaiting();
  }

  /**
   * Starts queued transfers in order while slots are free. A transfer whose
   * key is held, or shared with an earlier transfer that stays queued, keeps
   * waiting; later transfers with other keys may start before it. In global
   * mode there are no keys, so this is plain FIFO.
   */
  private admitWaiting(): void {
    const blocked = new Set<string>();
    for (let i = 0; i < this.queue.length && this.active < this.activeLimit;) {
      const waiter = this.queue[i];
      if (waiter.keys.some(key => this.held.has(key) || blocked.has(key))) {
        for (const key of waiter.keys) blocked.add(key);
        i++;
      } else {
        this.queue.splice(i, 1);
        waiter.admit();
      }
    }
  }
}
