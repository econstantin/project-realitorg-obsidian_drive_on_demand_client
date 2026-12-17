import { LocalSyncError } from './local-sync-error';

/** A failure at the HTTP transport boundary, regardless of its platform-specific wording. */
export class NetworkError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NetworkError';
  }
}

/** Only transport failures and recognizable platform network errors are connectivity loss.
 *  Local filesystem/validation exceptions and HTTP responses must not pause all sync work. */
export function isNetworkError(e: unknown): boolean {
  if (e instanceof LocalSyncError) return false;
  if (e instanceof NetworkError) return true;
  const s = String(e);
  if (s.includes('NEED_INTERACTIVE_AUTH') || /Drive [\w()]+(?: [\w()]+)* \d{3}/.test(s)) return false;
  if (e && typeof e === 'object' && 'code' in e) {
    const code = String(e.code);
    if (/^(?:ENOTFOUND|EAI_AGAIN|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH)$/.test(code)) return true;
    if (/^(?:ENOENT|EEXIST|EACCES|EPERM|ENOTDIR|EISDIR|ENOSPC|EROFS|EIO|EBUSY)$/.test(code)) return false;
  }
  return /net::ERR_|network|offline|internet|load failed|failed to fetch|fetch failed|timed? ?out|connection (?:lost|reset|refused|closed|failed)/i.test(s);
}
