import { utf8ToBase64, base64ToUtf8 } from '../util/base64';
export interface PersistAdapter {
  load(): Promise<Record<string, unknown>>;
  save(data: Record<string, unknown>): Promise<void>;
}

const KEY = 'rt';
/** Which OAuth client issued the refresh token: 'device' = refreshed directly with Google;
 *  absent = token of the former sign-in server, which can no longer be refreshed. */
const ISSUER_KEY = 'issuer';
export type TokenIssuer = 'device' | 'broker';

/** Reversible obfuscation (base64 of the UTF-8 text). Not encryption:
 *  it just avoids the refresh token being readable at a glance in data.json. */
function obfuscate(s: string): string {
  return utf8ToBase64(s);
}
function deobfuscate(s: string): string {
  return base64ToUtf8(s);
}

export class TokenStore {
  constructor(private adapter: PersistAdapter) {}

  async getRefresh(): Promise<string | null> {
    const data = await this.adapter.load();
    const v = data[KEY];
    return typeof v === 'string' && v.length > 0 ? deobfuscate(v) : null;
  }

  async getIssuer(): Promise<TokenIssuer | null> {
    const data = await this.adapter.load();
    return data[ISSUER_KEY] === 'device' || data[ISSUER_KEY] === 'broker' ? data[ISSUER_KEY] : null;
  }

  async getScope(): Promise<string | null> {
    const data = await this.adapter.load();
    return typeof data.scope === 'string' ? data.scope : null;
  }

  async setRefresh(token: string, issuer?: TokenIssuer, scope?: string, isCurrent: () => boolean = () => true): Promise<void> {
    const previous = { ...await this.adapter.load() };
    if (!isCurrent()) throw new Error('Authorization cancelled');
    const data = { ...previous };
    data[KEY] = obfuscate(token);
    if (scope !== undefined) data.scope = scope;
    else delete data.scope;
    if (issuer) data[ISSUER_KEY] = issuer;
    else delete data[ISSUER_KEY];
    await this.adapter.save(data);
    if (!isCurrent()) { await this.adapter.save(previous); throw new Error('Authorization cancelled'); }
  }

  async clear(): Promise<void> {
    const data = await this.adapter.load();
    delete data[KEY];
    delete data.scope;
    delete data[ISSUER_KEY];
    await this.adapter.save(data);
  }
}
