import { build } from 'esbuild';
import { Script } from 'node:vm';
import * as nodeHttp from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { request } from 'node:http';
import { startLoopbackAuth, type LoopbackAuth } from './loopback-auth';

const receivers: LoopbackAuth[] = [];
afterEach(() => { for (const receiver of receivers.splice(0)) receiver.close(); });
async function start(timeoutMs?: number) {
  const receiver = await startLoopbackAuth({ state: 'fixture-state', timeoutMs }); receivers.push(receiver); return receiver;
}
function send(url: string, options: { method?: string; headers?: Record<string, string> } = {}) {
  return new Promise<{ status: number; body: string; headers: Record<string, unknown> }>((resolve, reject) => {
    const req = request(url, options, res => {
      let body = ''; res.setEncoding('utf8'); res.on('data', chunk => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode!, body, headers: res.headers }));
      res.on('error', reject);
    });
    req.on('error', reject); req.end();
  });
}
describe('desktop loopback callback', () => {
  it('accepts a single matching callback and closes the listener without reflecting credentials', async () => {
    const receiver = await start();
    expect(new URL(receiver.redirectUri).hostname).toBe('127.0.0.1');
    const reply = await send(`${receiver.redirectUri}?state=fixture-state&code=private-code&picked_file_ids=A,B`);
    expect(reply.status).toBe(200); expect(reply.body).not.toContain('private-code');
    expect(reply.headers['cache-control']).toBe('no-store');
    expect(reply.headers['content-security-policy']).toContain("default-src 'none'");
    expect((await receiver.response).searchParams.get('picked_file_ids')).toBe('A,B');
    await expect(send(receiver.redirectUri)).rejects.toThrow();
  });
  it.each([
    '?state=wrong&code=x', '?state=fixture-state&state=other&code=x',
    '?state=fixture-state&code=x&code=y', '?state=fixture-state&code=x&error=denied',
    '?state=fixture-state', '?state=fixture-state&code=',
  ])('rejects malformed callbacks without consuming the legitimate attempt: %s', async query => {
    const receiver = await start();
    expect((await send(receiver.redirectUri + query)).status).toBe(400);
    expect((await send(receiver.redirectUri + '?state=fixture-state&code=good')).status).toBe(200);
    expect((await receiver.response).searchParams.get('code')).toBe('good');
  });
  it('rejects wrong methods, hosts and paths while remaining usable', async () => {
    const receiver = await start();
    const good = receiver.redirectUri + '?state=fixture-state&code=good';
    expect((await send(good, { method: 'POST' })).status).toBe(400);
    expect((await send(good, { headers: { Host: 'attacker.example' } })).status).toBe(400);
    expect((await send(receiver.redirectUri + 'wrong?state=fixture-state&code=good')).status).toBe(404);
    expect((await send(good)).status).toBe(200);
  });
  it('delivers a Google denial for the caller to handle', async () => {
    const receiver = await start();
    await send(receiver.redirectUri + '?state=fixture-state&error=access_denied');
    expect((await receiver.response).searchParams.get('error')).toBe('access_denied');
  });
  it('rejects on cancellation and closes the receiver', async () => {
    const receiver = await start(); receiver.close();
    await expect(receiver.response).rejects.toMatchObject({ name: 'AbortError' });
    await expect(send(receiver.redirectUri)).rejects.toThrow();
  });
  it('times out and closes the receiver', async () => {
    const receiver = await start(20);
    await expect(receiver.response).rejects.toThrow('timed out');
    await expect(send(receiver.redirectUri)).rejects.toThrow();
  });
});


describe('Obsidian renderer callback bundle', () => {
  it('starts through CommonJS without using Chromium dynamic imports', async () => {
    const built = await build({ entryPoints: ['src/auth/loopback-auth.ts'], bundle: true,
      platform: 'browser', format: 'cjs', target: 'es2022', external: ['obsidian', 'node:*'], write: false });
    const module = { exports: {} as { startLoopbackAuth: typeof startLoopbackAuth } };
    new Script(built.outputFiles[0].text).runInNewContext({ module, exports: module.exports, URL, window,
      require: (id: string) => {
        if (id === 'obsidian') return { Platform: { isDesktop: true } };
        if (id === 'node:http') return nodeHttp;
        throw new Error('Unexpected renderer dependency');
      },
    });
    const receiver = await module.exports.startLoopbackAuth({ state: 'fixture-state' }); receivers.push(receiver);
    expect((await send(receiver.redirectUri + '?state=fixture-state&code=fixture-code')).status).toBe(200);
    await receiver.response;
  });
});
