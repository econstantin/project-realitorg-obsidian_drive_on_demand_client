/** Concurrent callers share a checkpoint. Each awaits the write that includes
 * its changes, and writes never finish out of order. */
export function batchedSave(write: () => Promise<void>, collect?: () => Promise<void>): () => Promise<void> {
  let tail = Promise.resolve();
  let pending: Promise<void> | undefined;
  return () => {
    if (pending) return pending;
    const save = tail.then(collect).then(() => {
      pending = undefined;
      return write();
    });
    pending = save;
    tail = save.catch(() => undefined);
    return save;
  };
}

/** Let independent vault callbacks in a discovery wave reach the same checkpoint. */
export const collectVaultSaves = () => new Promise<void>(resolve => { window.setTimeout(resolve, 0); });
