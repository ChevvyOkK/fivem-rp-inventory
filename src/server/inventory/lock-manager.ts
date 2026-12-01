interface Lock {
  holder: number;
  expiresAt: number;
}

// "Who has this container open". In memory: a lock only matters while the holder is connected to this
// FXServer, it dies with a disconnect (releaseAll) and, if a client crashes silently, with its TTL.
// The database stays correct either way; this only stops two players working in one trunk at once.
export class LockManager {
  private readonly locks = new Map<string, Lock>();

  constructor(
    private readonly ttlMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  /** The current holder, or undefined when free or expired. */
  holder(id: string): number | undefined {
    const lock = this.locks.get(id);
    if (!lock) return undefined;
    if (lock.expiresAt <= this.now()) {
      this.locks.delete(id);
      return undefined;
    }
    return lock.holder;
  }

  tryAcquire(id: string, src: number): boolean {
    const current = this.holder(id);
    if (current !== undefined && current !== src) return false;
    this.locks.set(id, { holder: src, expiresAt: this.now() + this.ttlMs });
    return true;
  }

  holds(id: string, src: number): boolean {
    return this.holder(id) === src;
  }

  /** Every action of the holder keeps the lock alive. */
  touch(id: string, src: number): void {
    if (this.holds(id, src)) this.locks.set(id, { holder: src, expiresAt: this.now() + this.ttlMs });
  }

  release(id: string, src: number): boolean {
    if (!this.holds(id, src)) return false;
    this.locks.delete(id);
    return true;
  }

  /** On disconnect or before opening something else. Returns what was freed. */
  releaseAll(src: number): string[] {
    const freed: string[] = [];
    for (const [id, lock] of this.locks) {
      if (lock.holder === src && lock.expiresAt > this.now()) freed.push(id);
      if (lock.holder === src) this.locks.delete(id);
    }
    return freed;
  }
}
