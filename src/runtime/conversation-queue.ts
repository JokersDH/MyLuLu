/** Serializes work per conversation; failures never block the next turn. */
export class ConversationQueue {
  private readonly tails = new Map<string, Promise<void>>()

  enqueue<T>(key: string, work: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve()
    const current = previous.then(work, work)
    const tail = current.then(
      () => undefined,
      () => undefined,
    )
    this.tails.set(key, tail)
    const release = (): void => {
      if (this.tails.get(key) === tail) this.tails.delete(key)
    }
    void tail.then(release, release)
    return current
  }
}
