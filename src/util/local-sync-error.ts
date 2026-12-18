/** A deterministic local sync failure: retrying the network cannot resolve it. */
export class LocalSyncError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LocalSyncError';
  }
}
