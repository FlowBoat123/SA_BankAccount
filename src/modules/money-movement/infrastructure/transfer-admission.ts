import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { performance } from 'node:perf_hooks';
import { MoneyMovementTelemetry } from '@src/common/observability/money-movement-telemetry';
import { TransferOverloadedError } from '../domain/errors';

export type TransferAdmissionMode = 'off' | 'global';

interface Waiter {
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
 *   TRANSFER_QUEUE_LIMIT more wait in arrival order. When the queue is full a
 *   request fails at once with TransferOverloadedError and never reaches the
 *   database, so the client can retry with the same Idempotency-Key.
 *
 * Limits are per process. Row locks still protect the balances; admission only
 * bounds the load.
 */
@Injectable()
export class TransferAdmission {
  private readonly mode: TransferAdmissionMode;
  private readonly activeLimit: number;
  private readonly queueLimit: number;
  private readonly queue: Waiter[] = [];
  private active = 0;

  constructor(config: ConfigService, private readonly telemetry: MoneyMovementTelemetry) {
    this.mode = config.getOrThrow('TRANSFER_ADMISSION');
    this.activeLimit = config.getOrThrow('TRANSFER_ACTIVE_LIMIT');
    this.queueLimit = config.getOrThrow('TRANSFER_QUEUE_LIMIT');
  }

  /** Runs work once a slot is free. Global mode does not look at the accounts. */
  async run<T>(
    sourceAccountId: string,
    destinationAccountNumber: string,
    work: () => Promise<T>,
  ): Promise<T> {
    if (this.mode === 'off') return work();
    await this.acquire();
    try {
      return await work();
    } finally {
      this.release();
    }
  }

  private acquire(): Promise<void> {
    const enqueuedAt = performance.now();
    if (this.active < this.activeLimit) {
      this.start(enqueuedAt);
      return Promise.resolve();
    }
    if (this.queue.length >= this.queueLimit) {
      this.telemetry.increment('queue_full');
      this.telemetry.observe('transfer_queue_wait', 0);
      return Promise.reject(new TransferOverloadedError());
    }
    return new Promise<void>(resolve => {
      this.queue.push({
        admit: () => {
          this.start(enqueuedAt);
          resolve();
        },
      });
    });
  }

  private start(enqueuedAt: number): void {
    this.active++;
    this.telemetry.increment('queue_admitted');
    this.telemetry.observe('transfer_queue_wait', performance.now() - enqueuedAt);
  }

  private release(): void {
    this.active--;
    this.admitWaiting();
  }

  private admitWaiting(): void {
    while (this.active < this.activeLimit && this.queue.length > 0) {
      this.queue.shift()!.admit();
    }
  }
}
