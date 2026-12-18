import type { HttpFn } from '../http';
import type { PersistAdapter } from './token-store';
import { LocalSyncError } from '../util/local-sync-error';

/** A vault keeps one account owner even while disconnected. A different account
 *  must use a separate vault, so its 404s can never delete the first account's notes. */
export class AccountBinding {
  private queue: Promise<void> = Promise.resolve();

  constructor(private adapter: PersistAdapter, private http: HttpFn) {}

  verify(accessToken: string, isCurrent: () => boolean = () => true, commit?: () => Promise<void>): Promise<void> {
    const run = this.queue.then(() => this.verifyNow(accessToken, isCurrent, commit));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async verifyNow(accessToken: string, isCurrent: () => boolean, commit?: () => Promise<void>): Promise<void> {
    if (!accessToken) throw new LocalSyncError('Account identity could not be verified. Reconnect your Google account.');
    // Drive's permissionId is an account ID, unlike a mutable email address.
    const response = await this.http({
      url: 'https://www.googleapis.com/drive/v3/about?fields=user(permissionId)',
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (response.status !== 200) throw new Error(`Drive account identity ${response.status}`);
    const id = response.json<{ user?: { permissionId?: unknown } }>().user?.permissionId;
    if (typeof id !== 'string' || id.length === 0) {
      throw new LocalSyncError('Account identity could not be verified. Reconnect your Google account.');
    }
    const saved = { ...await this.adapter.load() };
    if (!isCurrent()) throw new Error('Authorization cancelled');
    if (typeof saved.accountId === 'string' && saved.accountId.length > 0 && saved.accountId !== id) {
      throw new LocalSyncError('This vault is linked to another Google account. Reconnect that account or use a separate vault.');
    }
    const newOwner = saved.accountId !== id;
    try {
      if (newOwner) await this.adapter.save({ ...saved, accountId: id });
      if (!isCurrent()) throw new Error('Authorization cancelled');
      // Keep verification, first-owner binding, token commit and rollback in one queue.
      await commit?.();
      if (!isCurrent()) throw new Error('Authorization cancelled');
    } catch (error) {
      if (newOwner) await this.adapter.save(saved);
      throw error;
    }
  }
}
