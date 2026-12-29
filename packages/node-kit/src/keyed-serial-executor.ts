/** FIFO per key. Failures reach the caller without poisoning the queue. */
export class KeyedSerialExecutor<K> {
  private readonly tails = new Map<K, Promise<void>>()

  get size() {
    return this.tails.size
  }

  run<T>(key: K, operation: () => T | Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve()
    const result = previous.then(operation)
    const release = () => {
      if (this.tails.get(key) === tail) this.tails.delete(key)
    }
    const tail = result.then(release, release)
    this.tails.set(key, tail)
    return result
  }

  /** Wait until idle, including work admitted while draining. */
  async drain(): Promise<void> {
    while (this.tails.size) await Promise.all(this.tails.values())
  }
}
