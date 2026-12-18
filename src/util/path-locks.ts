/** Serialises operations on the same path: an upload and a refresh of the same
 *  file must never interleave (one would read the revision the other is
 *  in the middle of writing, and would see a false conflict). Different paths: in parallel. */
export class PathLocks {
  private tails = new Map<string, Promise<unknown>>();

  /** Includes both active and queued transfers for this path. */
  busy(path: string): boolean {
    return this.tails.has(path);
  }

  run<T>(path: string, fn: () => Promise<T>): Promise<T> {
    return this.runMany([path], fn);
  }

  /** Reserve a whole removal subtree at once, before waiting on prior transfers. */
  runMany<T>(paths: string[], fn: () => Promise<T>): Promise<T> {
    const keys = [...new Set(paths)];
    const previous = keys.map(path => this.tails.get(path)).filter((tail): tail is Promise<unknown> => tail !== undefined);
    const ready = previous.length === 1 ? previous[0] : previous.length ? Promise.all(previous) : Promise.resolve();
    const next = ready.then(fn, fn);
    const tail = next.catch(() => undefined);
    for (const path of keys) this.tails.set(path, tail);
    void tail.then(() => {
      for (const path of keys) if (this.tails.get(path) === tail) this.tails.delete(path);
    });
    return next;
  }
}
