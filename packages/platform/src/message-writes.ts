// Serialize writes for the same message without blocking unrelated chats.
// The first request starts immediately, including its snapshot of the author's profile.
export class MessageWrites {
  private readonly pending = new Map<string, Promise<void>>();
  private generation = 0;

  reset(): void {
    this.generation++;
    this.pending.clear();
  }

  run<T>(key: string, work: () => Promise<T>, stale: () => T): Promise<T> {
    const generation = this.generation;
    const previous = this.pending.get(key);
    const result = previous ? previous.then(() => generation === this.generation ? work() : stale()) : work();
    const done = (): void => {
      if (this.pending.get(key) === tail) this.pending.delete(key);
    };
    const tail = result.then(done, done);
    this.pending.set(key, tail);
    return result;
  }
}
