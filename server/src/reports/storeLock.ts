/**
 * Shared in-process FIFO mutation queue for coordinating Reports store disk mutations
 * (`RecordedSessionStore` rename/keep/delete/import) with `SessionWriter` retention scans and
 * evictions so a user `PATCH { kept: true }` or API import can never race with recorder eviction.
 */
export class StoreMutationQueue {
  private tail: Promise<unknown> = Promise.resolve();
  private mutationEpoch = 0;

  get epoch(): number {
    return this.mutationEpoch;
  }

  /** Bumps the monotonic mutation counter after store imports/deletions so writers rescan bytes. */
  markMutated(): void {
    this.mutationEpoch += 1;
  }

  /** Serializes `fn` behind all previously enqueued store mutations (never poisoning `tail` on throw). */
  run<T>(fn: () => Promise<T>): Promise<T> {
    const task = this.tail.then(fn, fn);
    this.tail = task.catch(() => undefined);
    return task;
  }

  /** Resolves once every currently queued mutation has settled. */
  idle(): Promise<void> {
    return this.tail.then(() => undefined);
  }
}
