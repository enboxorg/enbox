/**
 * Minimal in-process FIFO promise-tail mutex.
 *
 * Callers can either `await mutex.acquire()` to obtain an idempotent release
 * callback, or call `mutex.reserve()` synchronously when work (such as
 * aborting listeners) must execute after reserving the queue slot but before
 * awaiting preceding holders.
 *
 * @module
 * @internal
 */
export class FifoMutex {
  private _tail: Promise<void> = Promise.resolve();

  /** Synchronously reserve the next FIFO queue slot without awaiting preceding holders. */
  public reserve(): { ready: Promise<void>; release: () => void } {
    const ready = this._tail;
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve): void => { releaseGate = resolve; });
    this._tail = ready.then((): Promise<void> => gate);

    let released = false;
    const release = (): void => {
      if (!released) {
        released = true;
        releaseGate();
      }
    };

    return { ready, release };
  }

  /** Wait for preceding holders and return an idempotent release callback. */
  public async acquire(): Promise<() => void> {
    const { ready, release } = this.reserve();
    await ready;
    return release;
  }
}
