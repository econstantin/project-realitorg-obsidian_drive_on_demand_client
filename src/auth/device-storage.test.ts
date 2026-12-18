import { describe, expect, it } from 'vitest';
import { deviceLocalAdapter, getDeviceId, type DeviceLocalStorage } from './device-storage';

function memory(): DeviceLocalStorage {
  const data = new Map<string, unknown>();
  return { loadLocalStorage: key => data.get(key), saveLocalStorage: (key, value) => { data.set(key, value); } };
}

describe('device-local persistence', () => {
  it('keeps separate devices and namespaces independent across adapter reloads', async () => {
    const local = memory();
    await deviceLocalAdapter(local, 'rt').save({ token: 'fixture' });
    expect(await deviceLocalAdapter(local, 'rt').load()).toEqual({ token: 'fixture' });
    expect(await deviceLocalAdapter(local, 'byo').load()).toEqual({});
    expect(await deviceLocalAdapter(memory(), 'rt').load()).toEqual({});
  });

  it('does not publish unsaved mutations through shared object references', async () => {
    const adapter = deviceLocalAdapter(memory(), 'rt');
    const candidate = { nested: { token: 'fixture' } };
    await adapter.save(candidate);
    candidate.nested.token = 'changed';
    const loaded = await adapter.load();
    (loaded.nested as Record<string, unknown>).token = 'mutated';
    expect(await adapter.load()).toEqual({ nested: { token: 'fixture' } });
  });

  it('propagates quota errors and retains previously stored data', async () => {
    const local = memory();
    const adapter = deviceLocalAdapter(local, 'rt');
    await adapter.save({ token: 'old-fixture' });
    local.saveLocalStorage = () => { throw new Error('quota exceeded'); };
    await expect(adapter.save({ token: 'new-fixture' })).rejects.toThrow('quota exceeded');
    expect(await adapter.load()).toEqual({ token: 'old-fixture' });
  });

  it('refuses malformed persisted records', async () => {
    const local = memory();
    local.saveLocalStorage('drive-on-demand:rt', []);
    await expect(deviceLocalAdapter(local, 'rt').load()).rejects.toThrow('Invalid device storage data');
  });

  it('persists a stable installation ID separately on each device', () => {
    const local = memory();
    const id = getDeviceId(local);
    expect(id).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(getDeviceId(local)).toBe(id);
    expect(getDeviceId(memory())).not.toBe(id);
  });

  it('does not claim an identity when its durable write fails', () => {
    const local = memory();
    local.saveLocalStorage = () => { throw new Error('write failed'); };
    expect(() => getDeviceId(local)).toThrow('write failed');
  });

  it('refuses a corrupt identity instead of replacing ownership', () => {
    const local = memory();
    local.saveLocalStorage('drive-on-demand:installation-id', 'invalid');
    expect(() => getDeviceId(local)).toThrow('Invalid device installation identity');
  });
});
