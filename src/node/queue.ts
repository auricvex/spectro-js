/**
 * Spectro's own bounded batch queue (spec section 6.1, D35). The
 * stock SDK batch processors cannot purge on disable, cannot report
 * shutdown drops, and cannot count queue-full drops exactly, so
 * spectro owns this queue on both runtimes.
 *
 * Behaviour: at most `maxQueueSize` records wait; overflow drops the
 * newest record and reports it through `onDropQueueFull`. Batches of
 * at most `maxBatchSize` export every `scheduledDelayMillis`, when a
 * batch fills, and on `flush()`. Export failures are counted by the
 * export callback's owner; the queue itself never throws into
 * application code and never applies backpressure.
 */

export interface BoundedBatchQueueOptions<T> {
  maxQueueSize?: number;
  maxBatchSize?: number;
  scheduledDelayMillis?: number;
  /** Export one batch. Must resolve even on failure. */
  exportBatch: (batch: T[]) => Promise<void>;
  onDropQueueFull: () => void;
}

export class BoundedBatchQueue<T> {
  readonly #maxQueueSize: number;
  readonly #maxBatchSize: number;
  readonly #scheduledDelayMillis: number;
  readonly #exportBatch: (batch: T[]) => Promise<void>;
  readonly #onDropQueueFull: () => void;
  #queue: T[] = [];
  #timer: ReturnType<typeof setTimeout> | undefined;
  #draining: Promise<void> | undefined;
  #inFlight = 0;
  #closed = false;

  constructor(options: BoundedBatchQueueOptions<T>) {
    this.#maxQueueSize = options.maxQueueSize ?? 2048;
    this.#maxBatchSize = options.maxBatchSize ?? 512;
    this.#scheduledDelayMillis = options.scheduledDelayMillis ?? 5000;
    this.#exportBatch = options.exportBatch;
    this.#onDropQueueFull = options.onDropQueueFull;
  }

  /** Records waiting to export (excluding any in-flight batch). */
  get depth(): number {
    return this.#queue.length;
  }

  /** Records in the batch currently exporting, if any. */
  get inFlight(): number {
    return this.#inFlight;
  }

  get closed(): boolean {
    return this.#closed;
  }

  /**
   * Accept a record. Returns false when the queue is full (the
   * newest record is dropped and counted) or closed.
   */
  enqueue(record: T): boolean {
    if (this.#closed) {
      return false;
    }
    if (this.#queue.length >= this.#maxQueueSize) {
      this.#onDropQueueFull();
      return false;
    }
    this.#queue.push(record);
    if (this.#queue.length >= this.#maxBatchSize) {
      // A full batch expedites export: replace any pending batch
      // timer with an immediate drain instead of waiting it out.
      if (this.#timer !== undefined) {
        clearTimeout(this.#timer);
        this.#timer = undefined;
      }
      this.#schedule(0);
    } else {
      this.#schedule(this.#scheduledDelayMillis);
    }
    return true;
  }

  #schedule(delayMillis: number): void {
    if (this.#timer !== undefined || this.#closed) {
      return;
    }
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      void this.flush();
    }, delayMillis);
    // Telemetry must never keep a process alive on its own.
    this.#timer.unref();
  }

  /**
   * Export everything queued, in batches. Concurrent flushes
   * coalesce onto one drain; records enqueued while draining are
   * included until the queue is empty.
   */
  flush(): Promise<void> {
    if (this.#draining !== undefined) {
      // Coalesce, but records enqueued after the current drain's
      // last check must not wait for the batch timer.
      return this.#draining.then(() => (this.#queue.length > 0 ? this.flush() : undefined));
    }
    if (this.#timer !== undefined) {
      clearTimeout(this.#timer);
      this.#timer = undefined;
    }
    const drain = (async (): Promise<void> => {
      while (this.#queue.length > 0) {
        const batch = this.#queue.splice(0, this.#maxBatchSize);
        this.#inFlight = batch.length;
        try {
          await this.#exportBatch(batch);
        } catch {
          // The export callback counts its own failures; a queue
          // must never reject into application code.
        } finally {
          this.#inFlight = 0;
        }
      }
    })();
    this.#draining = drain;
    void drain.finally(() => {
      if (this.#draining === drain) {
        this.#draining = undefined;
      }
    });
    return drain;
  }

  /**
   * Discard every queued record (disable/shutdown). Returns how many
   * were discarded so the caller can count them. An in-flight batch
   * is already on the wire and cannot be recalled.
   */
  purge(): number {
    const discarded = this.#queue.length;
    this.#queue = [];
    if (this.#timer !== undefined) {
      clearTimeout(this.#timer);
      this.#timer = undefined;
    }
    return discarded;
  }

  /** Purge and refuse further records. Returns the purge count. */
  close(): number {
    this.#closed = true;
    return this.purge();
  }
}
