// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';
import type { Status, RemoteFile } from '../model';
import type { PersistentMockDrive } from '../lab/persistent-mock';
// The helper uses Apple filesystem primitives; other hosts remain unqualified.
describe.runIf(process.platform === 'darwin')('macOS compiled desktop lab contracts', () => {
interface Control {
  name: string; desc: string; text?: { value: string; change?: (value: string) => void };
  toggle?: { value: boolean; change?: (value: boolean) => void };
  button?: { label: string; disabled: boolean; click?: () => unknown };
}
interface SettingsFixture { containerEl: { renders: number; controls: Control[] }; display(): void }
interface CompiledPlugin {
  onload(): Promise<void>; initialize(): Promise<void>; check(full: boolean, notify: boolean): Promise<void>; shutdown(): Promise<void>;
  root(): string; setRoot(root: string, confirmed: boolean): Promise<void>;
  issue: string; engine?: { snapshot(): Status }; mock?: PersistentMockDrive;
}
const require = createRequire(import.meta.url);
let directory: string;
beforeAll(async () => { directory = await fs.mkdtemp(join(tmpdir(), 'v2-plugin-smoke-')); execFileSync(process.execPath, ['scripts/v2-test-vaults.mjs', 'build']); });
afterAll(async () => { await fs.rm(directory, { recursive: true, force: true }); });
async function load(backend: 'mock' | 'google', base: string, state = new Map<string, unknown>()) {
  const config = '.obsidian'; const pluginPath = `${config}/plugins/drive-on-demand-v2-lab`; await fs.mkdir(join(base, pluginPath), { recursive: true });
  await fs.copyFile('dist-v2/vault-helper', join(base, pluginPath, 'vault-helper')); await fs.chmod(join(base, pluginPath, 'vault-helper'), 0o755);
  await fs.writeFile(join(base, config, 'v2-test.json'), JSON.stringify({ schema: 1, backend, autoSync: backend === 'mock', pollSeconds: 300 }));
  class TFile { constructor(public path: string) {} }
  class Adapter { getBasePath() { return base; } read(path: string) { return fs.readFile(join(base, path), 'utf8'); } }
  const handlers = new Map<string, ((file: TFile) => void)[]>();
  const tabs: SettingsFixture[] = [];
  class Setting {
    private control: Control = { name: '', desc: '' };
    constructor(container: { controls: Control[] }) { container.controls.push(this.control); }
    setName(value: string) { this.control.name = value; return this; }
    setDesc(value: string) { this.control.desc = value; return this; }
    setHeading() { return this; }
    addText(callback: (text: { setValue(value: string): unknown; onChange(handler: (value: string) => void): unknown }) => void) {
      const record = { value: '', change: undefined as ((value: string) => void) | undefined }; this.control.text = record;
      const text = { setValue(value: string) { record.value = value; return text; }, onChange(handler: (value: string) => void) { record.change = handler; return text; } }; callback(text); return this;
    }
    addToggle(callback: (toggle: { setValue(value: boolean): unknown; onChange(handler: (value: boolean) => void): unknown }) => void) {
      const record = { value: false, change: undefined as ((value: boolean) => void) | undefined }; this.control.toggle = record;
      const toggle = { setValue(value: boolean) { record.value = value; return toggle; }, onChange(handler: (value: boolean) => void) { record.change = handler; return toggle; } }; callback(toggle); return this;
    }
    addButton(callback: (button: { setButtonText(value: string): unknown; setDisabled(value: boolean): unknown; onClick(handler: () => unknown): unknown }) => void) {
      const record = { label: '', disabled: false, click: undefined as (() => unknown) | undefined }; this.control.button = record;
      const button = { setButtonText(value: string) { record.label = value; return button; }, setDisabled(value: boolean) { record.disabled = value; return button; }, onClick(handler: () => unknown) { record.click = handler; return button; } }; callback(button); return this;
    }
  }
  class PluginSettingTab {
    containerEl = { renders: 0, controls: [] as Control[], empty() { this.renders++; this.controls = []; },
      createEl() { return { hidden: false, textContent: '', setText() {}, remove() {}, click() {} }; } };
  }
  const label = { text: '', setText(value: string) { this.text = value; } };
  const app = {
    loadLocalStorage: (key: string) => state.get(key), saveLocalStorage: (key: string, value: unknown) => { state.set(key, value); },
    vault: { configDir: config, adapter: new Adapter(), getName: () => backend === 'mock' ? '.test-vault-mock' : '.test-vault-e2e',
      on: (name: string, callback: (file: TFile) => void) => { const list = handlers.get(name) ?? []; list.push(callback); handlers.set(name, list); return {}; } },
    workspace: { onLayoutReady() {} },
  };
  class Plugin {
    app = app; manifest = { dir: pluginPath }; cleanups: (() => void)[] = [];
    register(callback: () => void) { this.cleanups.push(callback); }
    registerEvent() {} registerDomEvent() {} registerInterval() {} registerView() {} addSettingTab(tab: SettingsFixture) { tabs.push(tab); } addCommand() {}
    addStatusBarItem() { return label; }
  }
  const module = { exports: {} as { default: new () => CompiledPlugin } };
  const obsidian = { Plugin, TFile, FileSystemAdapter: Adapter, ItemView: class {}, PluginSettingTab, Setting, Notice: class {},
    requestUrl: () => { throw new Error('Unexpected real network request during smoke test'); } };
  runInNewContext(await fs.readFile(`dist-v2/${backend === 'mock' ? 'mock' : 'e2e'}/main.js`, 'utf8'), {
    module, exports: module.exports, require: (id: string) => id === 'obsidian' ? obsidian : id === 'electron' ? { shell: { openExternal: () => Promise.resolve() } } : require(id) as unknown,
    Buffer, process, console, crypto: globalThis.crypto, structuredClone, TextEncoder, TextDecoder, URL, URLSearchParams, AbortController,
    setTimeout, clearTimeout, activeDocument: { hidden: false }, window: { setTimeout, clearTimeout, setInterval, clearInterval },
  });
  // A compiled CommonJS plugin is exercised with the host interface; the adapter
  // still performs actual native filesystem/journal operations in this temp vault.
  const plugin = new module.exports.default(); await plugin.onload(); await plugin.initialize();
  return { plugin, state, label, tabs, async modify(path: string, text: string) {
    await fs.writeFile(join(base, path), text); for (const callback of handlers.get('modify') ?? []) callback(new TFile(path)); await plugin.check(false, false);
  } };
}
describe('installed-format V2 plugin smoke', () => {
  it('retries the same bound folder without abandoning its ledger after initialization fails', async () => {
    const base = join(directory, 'same-root', '.test-vault-e2e'); await fs.mkdir(base, { recursive: true });
    const state = new Map<string, unknown>([['drive-on-demand-v2-lab:root', 'saved-root'], ['drive-on-demand-v2-lab:boundRoot', 'saved-root'], ['drive-on-demand-v2-lab:epoch', 7]]);
    const loaded = await load('google', base, state);
    loaded.plugin.initialize = () => Promise.reject(new Error('simulated storage reopening failure'));
    try {
      await expect(loaded.plugin.setRoot('saved-root', true)).rejects.toThrow('storage');
      await expect(loaded.plugin.setRoot('saved-root', true)).rejects.toThrow('storage');
      expect(state.get('drive-on-demand-v2-lab:epoch')).toBe(7);
      expect(await fs.readdir(join(base, '.obsidian/plugins/drive-on-demand-v2-lab/state'))).not.toContain('sync-8');
    } finally { await loaded.plugin.shutdown(); }
  });
  it('starts the mock build, handles actual local edit events and reopens saved work without repeated downloads', async () => {
    const base = join(directory, '.test-vault-mock'); await fs.mkdir(base); await fs.writeFile(join(base, 'local.md'), '# local\n');
    const first = await load('mock', base);
    try {
      expect(await fs.readFile(join(base, 'Healthy/Remote note.md'), 'utf8')).toContain('mock Drive');
      expect(first.plugin.engine!.snapshot().phase).toBe('idle');
      await first.modify('local.md', '# changed\n');
      const remote = [...first.plugin.mock!.simulator.files.values()].find((file: RemoteFile) => file.name === 'local.md') as { id: string };
      expect(first.plugin.mock!.simulator.text(remote.id)).toBe('# changed\n');
    } finally { await first.plugin.shutdown(); }
    const second = await load('mock', base, first.state);
    try {
      expect(second.plugin.mock!.simulator.count('download')).toBe(0); expect(second.plugin.engine!.snapshot().phase).toBe('idle');
      const remote = [...second.plugin.mock!.simulator.files.values()].find((file: RemoteFile) => file.name === 'local.md') as { id: string };
      expect(second.plugin.mock!.simulator.text(remote.id)).toBe('# changed\n');
    }
    finally { await second.plugin.shutdown(); }
  });
  it('loads the real build disconnected and makes no Google request before configuration', async () => {
    const base = join(directory, '.test-vault-e2e'); await fs.mkdir(base); const loaded = await load('google', base);
    try { expect(loaded.plugin.engine).toBeUndefined(); expect(loaded.plugin.issue).toContain('Connect Google'); }
    finally { await loaded.plugin.shutdown(); }
  });  it('keeps folder confirmation after applying the folder through its real settings controls', async () => {
    const base = join(directory, 'settings', '.test-vault-e2e'); await fs.mkdir(base, { recursive: true });
    const loaded = await load('google', base); const tab = loaded.tabs[0]; tab.display();
    const root = 'test-disposable-folder';
    const field = () => tab.containerEl.controls.find(control => control.name === 'Disposable Drive folder ID')!;
    const confirmation = () => tab.containerEl.controls.find(control => control.name === 'I confirm this is a disposable test folder')!;
    const apply = () => tab.containerEl.controls.find(control => control.button?.label === 'Use test folder')!;
    try {
      field().text!.change!(root); confirmation().toggle!.change!(true); const renders = tab.containerEl.renders;
      apply().button!.click!();
      await vi.waitFor(() => {
        expect(loaded.plugin.root()).toBe(root); expect(tab.containerEl.renders).toBeGreaterThan(renders);
        expect(apply().button!.disabled).toBe(false);
      });
      expect(confirmation().toggle!.value).toBe(true);
      expect(field().desc).toBe(`Saved on this device: ${root}`);
      tab.display(); expect(confirmation().toggle!.value).toBe(true);
      field().text!.change!('different-disposable-folder');
      expect(confirmation().toggle!.value).toBe(false); expect(apply().button!.disabled).toBe(true);
      await apply().button!.click!(); expect(loaded.plugin.root()).toBe(root);
    } finally { await loaded.plugin.shutdown(); }
  });
  it('retains the draft and confirmation after a failed apply so the same folder can be retried', async () => {
    const base = join(directory, 'settings-retry', '.test-vault-e2e'); await fs.mkdir(base, { recursive: true });
    const loaded = await load('google', base); const tab = loaded.tabs[0]; tab.display();
    const field = () => tab.containerEl.controls.find(control => control.name === 'Disposable Drive folder ID')!;
    const confirmation = () => tab.containerEl.controls.find(control => control.toggle)!;
    const apply = () => tab.containerEl.controls.find(control => control.button?.label === 'Use test folder')!;
    const original = loaded.plugin.setRoot.bind(loaded.plugin);
    loaded.plugin.setRoot = () => Promise.reject(new Error('Synthetic connection failure'));
    try {
      field().text!.change!('retry-folder'); confirmation().toggle!.change!(true);
      await apply().button!.click!();
      expect(confirmation().toggle!.value).toBe(true); expect(field().text!.value).toBe('retry-folder'); expect(apply().button!.disabled).toBe(false);
      loaded.plugin.setRoot = original; await apply().button!.click!();
      expect(loaded.plugin.root()).toBe('retry-folder'); expect(confirmation().toggle!.value).toBe(true);
    } finally { await loaded.plugin.shutdown(); }
  });

});

});
