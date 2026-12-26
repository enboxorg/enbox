export type ReadableStreamReader = {
  cancel?: (reason?: unknown) => Promise<void>;
  read(): Promise<{ done: boolean; value?: Uint8Array }>;
  releaseLock?: () => void;
};

export type ReaderToReadableStreamOptions = {
  abortController?: AbortController;
  prefix?: Uint8Array;
};

/**
 * Adapts a byte-stream reader into a standard `ReadableStream`, optionally
 * emitting `prefix` ahead of the reader's remaining bytes and aborting an
 * owned controller when the stream is cancelled or errors.
 */
export function readerToReadableStream(
  reader: ReadableStreamReader,
  options: ReaderToReadableStreamOptions = {},
): ReadableStream<Uint8Array> {
  const { abortController, prefix } = options;
  let readerReleased = false;

  const releaseReader = (): void => {
    if (readerReleased) {
      return;
    }

    readerReleased = true;
    reader.releaseLock?.();
  };

  return new ReadableStream<Uint8Array>({
    start(controller): void {
      if (prefix !== undefined && prefix.byteLength > 0) {
        controller.enqueue(prefix);
      }
    },

    async pull(controller): Promise<void> {
      try {
        const { done, value } = await reader.read();
        if (done) {
          releaseReader();
          controller.close();
          return;
        }

        controller.enqueue(value!);
      } catch (error: unknown) {
        abortController?.abort(error);
        try {
          await reader.cancel?.(error);
        } catch {
          // Preserve the original read error.
        } finally {
          releaseReader();
        }
        throw error;
      }
    },

    async cancel(reason): Promise<void> {
      try {
        const cancellation = reader.cancel?.(reason);
        abortController?.abort(reason);
        await cancellation;
      } finally {
        releaseReader();
      }
    },
  });
}

/**
 * Wraps runtime-provided streams in a standard `ReadableStream` so downstream
 * consumers see consistent reader behavior across Bun and browsers.
 * An owned controller also releases fetch responses when runtime reader cancellation does not.
 */
export function normalizeReadableStream(
  readableStream: ReadableStream<Uint8Array>,
  abortController?: AbortController,
): ReadableStream<Uint8Array> {
  return readerToReadableStream(readableStream.getReader() as ReadableStreamReader, { abortController });
}
