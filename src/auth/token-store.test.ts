import { describe, it, expect } from 'vitest';
import { TokenStore, type PersistAdapter } from './token-store';

function memoryAdapter(): PersistAdapter & { raw: Record<string, unknown> } {
  const state: { raw: Record<string, unknown> } = { raw: {} };
  return {
    raw: state.raw,
    async load() { return state.raw; },
    async save(data: Record<string, unknown>) { const copy = Object.assign({}, data); Object.keys(state.raw).forEach((k) => delete state.raw[k]); Object.assign(state.raw, copy); },
    get: () => state.raw,
  } as unknown as PersistAdapter & { raw: Record<string, unknown> };
}

describe('TokenStore', () => {
  it('returns null when nothing is stored', async () => {
    const store = new TokenStore(memoryAdapter());
    expect(await store.getRefresh()).toBeNull();
  });

  it('persists and re-reads the refresh token', async () => {
    const adapter = memoryAdapter();
    const store = new TokenStore(adapter);
    await store.setRefresh('1//refresh-secret');
    expect(await store.getRefresh()).toBe('1//refresh-secret');
  });

  it('does not write the token in plain text in the raw data', async () => {
    const adapter = memoryAdapter();
    const store = new TokenStore(adapter);
    await store.setRefresh('1//refresh-secret');
    expect(JSON.stringify(adapter.raw)).not.toContain('1//refresh-secret');
  });

  it('clear erases the token', async () => {
    const store = new TokenStore(memoryAdapter());
    await store.setRefresh('x');
    await store.clear();
    expect(await store.getRefresh()).toBeNull();
  });
});

describe('cancelled token persistence', () => {
  it('does not write a refresh token when cancelled while loading its adapter', async () => {
    let current = true; let data: Record<string, unknown> = {};
    const store = new TokenStore({ load: async () => { current = false; return data; }, save: async next => { data = next; } });
    await expect(store.setRefresh('fixture-new', 'device', 'fixture-scope', () => current)).rejects.toThrow('cancelled');
    expect(data.rt).toBeUndefined();
  });
  it('restores the previous token when cancelled while the replacement save is pending', async () => {
    let data: Record<string, unknown> = {}; let current = true; let cancelOnSave = false;
    const store = new TokenStore({ load: async () => data, save: async next => {
      data = structuredClone(next); if (cancelOnSave) { current = false; cancelOnSave = false; }
    } });
    await store.setRefresh('fixture-old', 'device', 'fixture-scope');
    cancelOnSave = true;
    await expect(store.setRefresh('fixture-new', 'device', 'fixture-scope', () => current)).rejects.toThrow('cancelled');
    expect(await store.getRefresh()).toBe('fixture-old');
  });
});
