import { describe, it, expect, vi } from 'vitest';
import { DesktopGoogleConnect } from './desktop-connect';
import { DRIVE_SCOPE } from './drive-permissions';
import type { HttpFn } from '../http';

function fixture(scope: string | undefined = DRIVE_SCOPE) {
  let deliver!: (url: URL) => void;
  const response = new Promise<URL>(resolve => { deliver = resolve; });
  const receiver = { redirectUri: 'http://127.0.0.1:45678/', response, close: vi.fn() };
  let opened!: URL;
  const http = vi.fn<HttpFn>(async () => ({ status: 200, text: '', json: <T>() => ({ access_token: 'fixture-access', refresh_token: 'fixture-refresh', expires_in: 3600, scope }) as T }));
  const save = vi.fn(async () => {});
  const connect = new DesktopGoogleConnect({ http, save, credentials: { clientId: 'fixture', clientSecret: 'fixture' },
    receiver: async () => receiver, openBrowser: url => { opened = new URL(url); deliver(new URL(receiver.redirectUri + '?code=fixture-code&state=' + opened.searchParams.get('state'))); } });
  return { connect, receiver, http, save, opened: () => opened };
}
describe('desktop Google folder-sync authorization', () => {
  it('requests Drive access without the per-file picker and exchanges against the same callback with PKCE', async () => {
    const f = fixture(); await f.connect.connect();
    const url = f.opened();
    expect(url.searchParams.get('scope')).toBe(DRIVE_SCOPE);
    expect(url.searchParams.has('trigger_onepick')).toBe(false);
    expect(url.searchParams.get('include_granted_scopes')).toBe('false');
    expect(url.searchParams.has('allow_multiple')).toBe(false);
    const params = new URLSearchParams(f.http.mock.calls[0][0].body as string);
    expect(params.get('redirect_uri')).toBe(f.receiver.redirectUri);
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(params.get('code_verifier')!));
    const challenge = btoa(String.fromCharCode(...new Uint8Array(digest))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    expect(url.searchParams.get('code_challenge')).toBe(challenge);
    expect(f.save).toHaveBeenCalledOnce(); expect(f.receiver.close).toHaveBeenCalled();
  });
  it.each([undefined, 'https://www.googleapis.com/auth/drive.file', DRIVE_SCOPE + ' https://www.googleapis.com/auth/drive.file'])('does not save missing or broader permissions: %s', async scope => {
    const f = fixture(scope);
    // fixture's default parameter models normal responses; override omitted scope explicitly.
    f.http.mockResolvedValue({ status: 200, text: '', json: <T>() => ({ access_token: 'fixture', refresh_token: 'fixture', scope }) as T });
    await expect(f.connect.connect()).rejects.toThrow('Drive permission required');
    expect(f.save).not.toHaveBeenCalled();
  });
  it('ignores a token response arriving after cancellation', async () => {
    const f = fixture(); let release!: () => void; let started!: () => void;
    const begun = new Promise<void>(resolve => { started = resolve; });
    f.http.mockImplementation(async () => { started(); await new Promise<void>(resolve => { release = resolve; }); return { status: 200, text: '', json: <T>() => ({ access_token: 'fixture', refresh_token: 'fixture', scope: DRIVE_SCOPE }) as T }; });
    const connecting = f.connect.connect(); await begun; f.connect.cancel(); release();
    await expect(connecting).rejects.toMatchObject({ name: 'AbortError' });
    expect(f.save).not.toHaveBeenCalled();
  });
});
