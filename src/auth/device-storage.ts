import type { PersistAdapter } from './token-store';
import { genId } from './state';

/** Obsidian's vault-specific device storage, available since Obsidian 1.8.7.
 * Values stay outside plugin data.json. This is not an encryption guarantee. */
export interface DeviceLocalStorage {
  loadLocalStorage(key: string): unknown;
  saveLocalStorage(key: string, value: unknown): void;
}

const PREFIX = 'drive-on-demand:';

function clone(value: Record<string, unknown>): Record<string, unknown> {
  return JSON.parse(JSON.stringify(value)) as Record<string, unknown>;
}

/** No file fallback: persistence errors must prevent accepting a connection.
 * Clone both directions because callers mutate adapter values before saving. */
export function deviceLocalAdapter(local: DeviceLocalStorage, namespace: string): PersistAdapter {
  if (!/^[a-zA-Z0-9-]+$/.test(namespace)) throw new Error('Invalid device storage namespace');
  const key = PREFIX + namespace;
  return {
    async load() {
      const value = local.loadLocalStorage(key);
      if (value === null || value === undefined) return {};
      if (typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid device storage data');
      return clone(value as Record<string, unknown>);
    },
    async save(value) {
      local.saveLocalStorage(key, clone(value));
    },
  };
}

/** Identifies this device's installation of this vault; never derive it from
 * vault files or copy it into another device's local storage. */
export function getDeviceId(local: DeviceLocalStorage): string {
  const key = PREFIX + 'installation-id';
  const saved = local.loadLocalStorage(key);
  if (saved !== null && saved !== undefined) {
    if (typeof saved !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(saved)) {
      throw new Error('Invalid device installation identity');
    }
    return saved;
  }
  const id = genId();
  local.saveLocalStorage(key, id);
  return id;
}
