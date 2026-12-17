import type { HttpFn } from '../http';
import type { PersistAdapter } from './token-store';
import { LocalSyncError } from '../util/local-sync-error';

/** A vault keeps one account owner even while disconnected. A different account
 *  must use a separate vault, so its 404s can never delete the first account's notes. */
export class AccountBinding {
  private queue: Promise<void> = Promise.resolve();

  constructor(private adapter: PersistAdapter, private http: HttpFn) {}

  verify(accessToken: string): Promise<void> {
    const run = this.queue.then(() => this.verifyNow(accessToken));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async verifyNow(accessToken: string): Promise<void> {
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
    const saved = await this.adapter.load();
    if (typeof saved.accountId === 'string' && saved.accountId.length > 0 && saved.accountId !== id) {
      throw new LocalSyncError('This vault is linked to another Google account. Reconnect that account or use a separate vault.');
    }
    if (saved.accountId !== id) await this.adapter.save({ ...saved, accountId: id });
  }
}
