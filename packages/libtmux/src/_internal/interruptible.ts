/** A generator queues return and throw behind next. Wake the read as soon as either is requested. */
export function interruptible<T>(
  source: AsyncGenerator<T, void, undefined>,
  interrupt: () => void | Promise<void>,
): AsyncGenerator<T, void, undefined> {
  async function end(step: Promise<IteratorResult<T, void>>): Promise<IteratorResult<T, void>> {
    const closed = interrupt();
    try {
      return await step;
    } finally {
      // An unread generator skips its finally, even when it already owns a watch.
      await closed;
    }
  }

  return {
    next: () => source.next(),
    return: (value) => end(source.return(value)),
    throw: (reason: unknown) => end(source.throw(reason)),
    [Symbol.asyncIterator]() {
      return this;
    },
    async [Symbol.asyncDispose]() {
      await this.return();
    },
  };
}
