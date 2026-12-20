import { Plugin, ItemView, PluginSettingTab, Setting, Notice, TFile, FileSystemAdapter, type WorkspaceLeaf, type TAbstractFile } from 'obsidian';
import { shell } from 'electron';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { SqliteMetadata } from '../desktop/sqlite';
import { FileArtifacts } from '../desktop/artifacts';
import { referencedContentIds } from '../artifacts';
import { DesktopVault } from '../desktop/vault';
import { desktopHttp as http } from '../desktop/http';
import { DesktopAuth, type DesktopClient } from '../desktop/oauth';
import { SyncStore } from '../store';
import { SyncEngineV2 } from '../engine';
import { errorMessage, included, type Binding, type Status, type DriveApi, type Work, type FolderReceipt, type Conflict } from '../model';
import { PersistentMockDrive } from './persistent-mock';
import { GoogleDriveApi } from './google-drive';
declare const V2_BACKEND: 'mock' | 'google';
const ID = 'drive-on-demand-v2-lab';
const VIEW = `${ID}-activity`;
const LOCAL = `${ID}:`;
interface Config { schema: number; backend: 'mock' | 'google'; autoSync: boolean; pollSeconds: number }
export default class V2LabPlugin extends Plugin {
  config!: Config;
  auth!: DesktopAuth;
  engine?: SyncEngineV2;
  mock?: PersistentMockDrive;
  status?: Status;
  issue = '';
  problems: string[] = [];
  private journals: SqliteMetadata[] = [];
  private desktop?: DesktopVault;
  private store?: SyncStore;
  private controllers = new Set<AbortController>();
  private captures = new Set<Promise<void>>();
  private observers = new Set<() => void>();
  private stopping = false;
  private starting?: Promise<void>;
  private statusElement?: HTMLElement;
  private refreshTimer?: number;
  private saveScheduled?: number;
  private listenersInstalled = false;
  private local<T>(key: string): T | undefined { return this.app.loadLocalStorage(LOCAL + key) as T | undefined; }
  private save(key: string, value: unknown): void { this.app.saveLocalStorage(LOCAL + key, value); }
  private identity(key: string): string { let value = this.local<string>(key); if (!value) { value = randomUUID(); this.save(key, value); } if (typeof value !== 'string' || !/^[0-9a-f-]{36}$/.test(value)) throw new Error('Invalid device-local installation identity'); return value; }
  subscribe(listener: () => void): () => void { this.observers.add(listener); listener(); return () => { this.observers.delete(listener); }; }
  private changed(): void {
    this.statusElement?.setText(`V2 ${this.config.backend === 'mock' ? 'Mock' : 'Drive'}: ${this.issue ? 'needs attention' : this.status?.phase ?? 'disconnected'}`);
    for (const listener of this.observers) listener();
  }
  async onload(): Promise<void> {
    if (!(this.app.vault.adapter instanceof FileSystemAdapter)) throw new Error('V2 lab requires Obsidian desktop');
    const raw = JSON.parse(await this.app.vault.adapter.read(`${this.app.vault.configDir}/v2-test.json`)) as Config;
    if (raw.schema !== 1 || raw.backend !== V2_BACKEND || this.app.vault.getName() !== (raw.backend === 'mock' ? '.test-vault-mock' : '.test-vault-e2e')) throw new Error('This build requires its matching disposable test vault');
    this.config = { ...raw, pollSeconds: Math.max(10, Math.min(300, Number(raw.pollSeconds) || 15)) };
    this.auth = new DesktopAuth(this.app, http, url => shell.openExternal(url));
    this.statusElement = this.addStatusBarItem(); this.statusElement.onclick = () => { void this.openActivity(); };
    this.registerView(VIEW, leaf => new LabActivity(leaf, this));
    this.addSettingTab(new LabSettings(this.app, this));
    this.addCommand({ id: 'open-activity', name: 'Open V2 test activity', callback: () => { void this.openActivity(); } });
    this.addCommand({ id: 'check', name: 'Check Drive changes', callback: () => { void this.check(false); } });
    this.addCommand({ id: 'full-check', name: 'Full Drive check', callback: () => { void this.check(true); } });
    this.register(() => { void this.shutdown().catch(() => undefined); });
    this.app.workspace.onLayoutReady(() => { void this.initialize().then(() => { if (!this.stopping) return this.openActivity(); }).catch(error => this.fail(error)); });
    this.changed();
  }
  private fail(error: unknown): void { this.issue = errorMessage(error); this.changed(); }
  async initialize(): Promise<void> {
    if (this.engine || this.stopping) return;
    if (this.starting) return this.starting;
    this.starting = this.start().catch(async error => { await this.closeJournals(); throw error; }).finally(() => { this.starting = undefined; });
    return this.starting;
  }
  private async start(): Promise<void> {
    const adapter = this.app.vault.adapter as FileSystemAdapter;
    const pluginPath = this.manifest.dir ?? `${this.app.vault.configDir}/plugins/${ID}`;
    this.desktop = await DesktopVault.open(adapter.getBasePath(), this.app.vault.configDir, join(adapter.getBasePath(), pluginPath, 'vault-helper'));
    const deviceId = this.identity('device'); const vaultId = this.identity('vault');
    const directory = await this.desktop.privateDirectory(`${this.app.vault.configDir}/plugins/${ID}/state`);
    const markerPath = `${this.app.vault.configDir}/plugins/${ID}/state/device.json`;
    const marker = await this.desktop.host.execute('read', markerPath);
    if (marker.code === 0) {
      if ((JSON.parse(new TextDecoder().decode(marker.bytes)) as { deviceId: string }).deviceId !== deviceId) throw new Error('This test ledger belongs to another device; existing files and state were preserved');
    } else if (marker.code === 3) {
      const markerBytes = new TextEncoder().encode(JSON.stringify({ deviceId }));
      const saved = await this.desktop.host.execute('publish', markerPath, markerBytes, [`${this.app.vault.configDir}/plugins/${ID}/staging/${randomUUID()}.part`]);
      if (saved.code !== 0 && saved.code !== 5) throw new Error('Could not bind device state');
      const verified = await this.desktop.host.execute('read', markerPath);
      if (verified.code !== 0 || (JSON.parse(new TextDecoder().decode(verified.bytes)) as { deviceId?: string }).deviceId !== deviceId) throw new Error('Device state ownership changed');
    } else throw new Error('Could not read device state');
    let drive: DriveApi; let accountId: string; let rootId: string;
    if (this.config.backend === 'mock') {
      const serverDirectory = await this.desktop.privateDirectory(`${this.app.vault.configDir}/plugins/${ID}/state/mock-server`);
      const server = await SqliteMetadata.open(serverDirectory, this.desktop.host); this.journals.push(server);
      const serverArtifacts = await FileArtifacts.open(this.desktop.host, `${this.app.vault.configDir}/plugins/${ID}/state/mock-server/artifacts`);
      this.mock = await PersistentMockDrive.open(server, serverArtifacts);
      await serverArtifacts.collectUnreferenced(referencedContentIds((await server.load()).values()));
      if (!this.mock.simulator.files.has('folder-healthy')) {
        await this.mock.addFolder('Healthy', 'folder-healthy'); await this.mock.addNote('Remote note.md', '# From mock Drive\n', 'folder-healthy');
      }
      if (!this.mock.simulator.files.has('folder-retry')) {
        await this.mock.addFolder('Retry', 'folder-retry'); await this.mock.addNote('Retry note.md', '# Retry fixture\n', 'folder-retry');
      }
      drive = this.mock; accountId = this.mock.simulator.accountId; rootId = this.mock.simulator.rootId;
    } else {
      const root = this.local<string>('root');
      if (!root || !this.auth.connected()) { this.issue = 'Connect Google and select a disposable Drive folder in V2 test settings.'; this.changed(); return; }
      drive = new GoogleDriveApi(http, () => this.auth.accessToken(), root); accountId = await drive.account(); rootId = root;
      const selected = await drive.get(rootId); if (!selected || selected.kind !== 'folder' || selected.trashed) throw new Error('Selected Drive folder is unavailable');
    }
    const epoch = this.local<number>('epoch') ?? 1;
    const syncDirectory = await this.desktop.privateDirectory(`${this.app.vault.configDir}/plugins/${ID}/state/sync-${epoch}`);
    const journal = await SqliteMetadata.open(syncDirectory, this.desktop.host); this.journals.push(journal);
    const binding: Binding = { accountId, rootId, deviceId, vaultId, epoch };
    this.store = await SyncStore.open(journal, binding);
    this.desktop.artifacts = await FileArtifacts.open(this.desktop.host, `${this.app.vault.configDir}/plugins/${ID}/state/sync-${epoch}/artifacts`);
    await this.desktop.artifacts.collectUnreferenced(this.store.contentIds());
    this.save('boundRoot', rootId);
    this.engine = new SyncEngineV2(this.store, drive, this.desktop, binding, { configDir: this.app.vault.configDir });
    this.register(this.engine.subscribe(status => { this.status = status; this.changed(); }));
    if (!this.listenersInstalled) {
      this.listenersInstalled = true;
      const capture = (file: TAbstractFile) => {
        if (!(file instanceof TFile) || !this.engine || !included(file.path, this.app.vault.configDir)) return;
        const pending = this.engine.observeLocal(file.path).then(() => this.schedule(), error => this.fail(error));
        this.captures.add(pending); void pending.finally(() => this.captures.delete(pending));
      };
      this.registerEvent(this.app.vault.on('create', capture)); this.registerEvent(this.app.vault.on('modify', capture));
      this.registerEvent(this.app.vault.on('rename', file => { if (file instanceof TFile) capture(file); }));
      this.registerDomEvent(activeDocument, 'visibilitychange', () => { if (!activeDocument.hidden && this.config.autoSync) void this.check(false, false); });
    }
    this.issue = ''; this.changed();
    if (this.config.autoSync) {
      this.refreshTimer = window.setInterval(() => { void this.check(false, false); }, this.config.pollSeconds * 1000);
      this.registerInterval(this.refreshTimer); await this.check(false, false);
    }
    void directory;
  }
  private schedule(): void {
    if (!this.config.autoSync || this.stopping) return;
    if (this.saveScheduled) window.clearTimeout(this.saveScheduled);
    this.saveScheduled = window.setTimeout(() => { this.saveScheduled = undefined; void this.check(false, false); }, 300);
  }
  async check(full: boolean, notify = true): Promise<void> {
    if (this.stopping) return;
    try {
      if (!this.engine) await this.initialize();
      if (!this.engine) throw new Error(this.issue || 'Connect the test backend first');
      await Promise.allSettled([...this.captures]);
      const controller = new AbortController(); this.controllers.add(controller); this.issue = '';
      try { await this.engine.sync({ fullCheck: full, signal: controller.signal }); }
      finally { this.controllers.delete(controller); this.refreshProblems(); }
    } catch (error) { this.fail(error); if (notify) new Notice(this.issue); }
  }
  cancel(): void { for (const controller of this.controllers) controller.abort(); }
  private refreshProblems(): void {
    try {
      this.problems = [...(this.store?.entries<Conflict>('conflict:', 30) ?? []).map(([, conflict]) => `${conflict.path}: ${conflict.reason}`),
        ...(this.store?.entries<Work>('work:', 30) ?? []).filter(([, work]) => work.error).map(([, work]) => `${work.path}: ${work.error}`),
        ...(this.store?.entries<FolderReceipt>('folder:', 30) ?? []).filter(([, folder]) => folder.error).map(([, folder]) => `${folder.path || '/'}: ${folder.error}`)].slice(0, 30);
      this.problems.push(...(this.store?.entries<{ path: string; error: string }>('scanIssue:', 30 - this.problems.length) ?? []).map(([, issue]) => `${issue.path}: ${issue.error}`));
    } catch { this.problems = ['Storage must be reopened after an uncertain commit.']; }
    this.changed();
  }
  async openActivity(): Promise<void> {
    let leaf = this.app.workspace.getLeavesOfType(VIEW)[0];
    if (!leaf) { leaf = this.app.workspace.getRightLeaf(false)!; await leaf.setViewState({ type: VIEW, active: true }); }
    await this.app.workspace.revealLeaf(leaf);
  }
  async setRoot(root: string, confirmed: boolean): Promise<void> {
    if (!confirmed) throw new Error('Confirm that this is a disposable Drive folder');
    if (!/^[\w-]+$/.test(root) || root === 'root') throw new Error('Enter a real Drive folder ID');
    if (this.starting) await this.starting;
    const bound = this.local<string>('boundRoot');
    if (bound && bound !== root) throw new Error('Changing a bound test folder requires a separate test vault; existing pending work was preserved');
    if (this.engine) return;
    // Retry/reapply reopens the same ledger, including after failed initialization.
    // Root transitions are explicitly unsupported in this lab; never invent one.
    this.save('root', root); if (this.local<number>('epoch') === undefined) this.save('epoch', 1); await this.initialize();
  }
  root(): string { return this.local<string>('root') ?? ''; }
  private async closeJournals(): Promise<void> { for (const journal of this.journals.splice(0).reverse()) await journal.close(); }
  private async shutdown(): Promise<void> {
    this.stopping = true; this.auth?.stop(); if (this.refreshTimer) window.clearInterval(this.refreshTimer); if (this.saveScheduled) window.clearTimeout(this.saveScheduled);
    this.cancel(); await this.starting?.catch(() => undefined); await this.engine?.whenIdle(); await Promise.allSettled([...this.captures]); await this.closeJournals();
  }
}
class LabActivity extends ItemView {
  private unsubscribe?: () => void;
  constructor(leaf: WorkspaceLeaf, private plugin: V2LabPlugin) { super(leaf); }
  getViewType() { return VIEW; }
  getDisplayText() { return 'V2 test activity'; }
  getIcon() { return 'cloud'; }
  async onOpen(): Promise<void> { this.unsubscribe = this.plugin.subscribe(() => this.render()); }
  async onClose(): Promise<void> { this.unsubscribe?.(); }
  private render(): void {
    const el = this.contentEl; el.empty(); el.createEl('h3', { text: this.plugin.config.backend === 'mock' ? 'V2 · Mock Drive' : 'V2 · Real Drive' });
    el.createEl('p', { text: this.plugin.issue || `Step: ${this.plugin.status?.phase ?? 'not connected'}` });
    const state = this.plugin.status;
    if (state) {
      el.createEl('p', { text: `Folders checked: ${state.foldersComplete}; waiting: ${state.foldersPending}` });
      el.createEl('p', { text: `Completed: ${state.completed}; pending records: ${state.pending}; conflicts: ${state.conflicts}` });
      for (const request of state.activeRequests) el.createEl('p', { text: `Waiting for Drive: ${request}` });
    }
    const button = (label: string, run: () => void | Promise<void>) => { el.createEl('button', { text: label }).onclick = () => { void Promise.resolve().then(run).catch(error => new Notice(errorMessage(error))); }; };
    button('Check Drive changes', () => this.plugin.check(false)); button('Full Drive check', () => this.plugin.check(true)); button('Cancel current task', () => this.plugin.cancel());
    const mock = this.plugin.mock;
    if (mock) {
      button(mock.offline ? 'Reconnect mock Drive' : 'Disconnect mock Drive', () => { mock.offline = !mock.offline; this.render(); });
      button('Add remote note', async () => { await mock.addNote(`Remote ${Date.now()}.md`, '# New mock note\n'); await this.plugin.check(false); });
      button('Edit remote fixture', async () => {
        const file = [...mock.simulator.files.values()].find(file => file.parentId === 'folder-healthy' && file.kind === 'file');
        if (file) await mock.editNote(file.id, `# Remote update ${Date.now()}\n`); await this.plugin.check(false);
      });
      button('Fail Retry folder on next full check', () => { mock.simulator.failNext('list', 'folder-retry'); new Notice('The next full check will fail only the Retry folder.'); });
      button('Lose next create response', () => { mock.simulator.failNext('create', undefined, 'after'); new Notice('Create a local note to exercise uncertain-create recovery.'); });
    }
    el.createEl('p', { text: 'Desktop lab: new-file downloads are supported. Existing-file replacement stays blocked until external-writer safety is qualified.' });
    for (const problem of this.plugin.problems) el.createEl('p', { text: problem });
  }
}
class LabSettings extends PluginSettingTab {
  private folderDraft?: string;
  private confirmedFolder?: string;
  private savingFolder = false;
  private folderMessage = '';
  constructor(app: V2LabPlugin['app'], private plugin: V2LabPlugin) { super(app, plugin); }
  display(): void {
    const el = this.containerEl; el.empty(); new Setting(el).setName('V2 test connection').setHeading();
    el.createEl('p', { text: `Backend: ${this.plugin.config.backend}. This plugin is restricted to its disposable test vault.` });
    if (this.plugin.config.backend !== 'google') return;
    new Setting(el).setName('Desktop OAuth client JSON').setDesc('Import your downloaded Desktop client configuration. It stays in device-local storage.').addButton(button => button.setButtonText('Import JSON').onClick(() => {
      const input = el.createEl('input', { type: 'file', attr: { accept: '.json,application/json' } }); input.hidden = true;
      input.onchange = () => { void (async () => {
        const file = input.files?.[0]; if (!file) return;
        const json = JSON.parse(await file.text()) as { installed?: { client_id?: string; client_secret?: string } };
        if (!json.installed?.client_id) throw new Error('Select a Desktop OAuth client JSON file');
        const client: DesktopClient = { clientId: json.installed.client_id, clientSecret: json.installed.client_secret };
        this.plugin.auth.setClient(client); new Notice('Desktop OAuth client saved on this device.'); input.remove();
      })().catch(error => new Notice(errorMessage(error))); }; input.click();
    }));
    new Setting(el).setName('Google account').setDesc(this.plugin.auth.connected() ? 'Connected on this device.' : 'Sign in independently for this test vault.').addButton(button => button.setButtonText('Connect Google').onClick(() => { void this.plugin.auth.connect().then(() => this.plugin.initialize()).then(() => this.display()).catch(error => new Notice(errorMessage(error))); }));
    const savedRoot = this.plugin.root();
    if (this.folderDraft === undefined) { this.folderDraft = savedRoot; this.confirmedFolder = savedRoot || undefined; }
    let root = this.folderDraft;
    let confirmation: { setValue(value: boolean): unknown } | undefined;
    let apply: { setDisabled(value: boolean): unknown } | undefined;
    const feedback = el.createEl('p', { text: this.folderMessage });
    new Setting(el).setName('Disposable Drive folder ID')
      .setDesc(savedRoot ? `Saved on this device: ${savedRoot}` : 'No test folder has been selected.')
      .addText(text => text.setValue(root).onChange(value => {
        const next = value.trim();
        if (next !== root) { this.confirmedFolder = undefined; confirmation?.setValue(false); this.folderMessage = ''; feedback.setText('Confirm this folder before applying it.'); }
        root = next; this.folderDraft = next; apply?.setDisabled(this.savingFolder || !root || this.confirmedFolder !== root);
      }));
    new Setting(el).setName('I confirm this is a disposable test folder').addToggle(toggle => {
      confirmation = toggle;
      toggle.setValue(Boolean(root) && this.confirmedFolder === root).onChange(value => {
        this.confirmedFolder = value ? root : undefined;
        apply?.setDisabled(this.savingFolder || !root || this.confirmedFolder !== root);
      });
    });
    new Setting(el).addButton(button => {
      apply = button;
      button.setButtonText('Use test folder').setDisabled(this.savingFolder || !root || this.confirmedFolder !== root).onClick(async () => {
        if (this.savingFolder || !root || this.confirmedFolder !== root) return;
        this.savingFolder = true; this.folderMessage = 'Saving test folder…'; this.display();
        try {
          await this.plugin.setRoot(root, true);
          this.folderDraft = this.plugin.root(); this.confirmedFolder = this.folderDraft;
          this.folderMessage = this.plugin.auth.connected()
            ? 'Test folder saved. Use Check Drive changes to start.'
            : 'Test folder saved. Connect Google to start.';
        } catch (error) {
          this.folderMessage = this.plugin.root() === root
            ? `Test folder saved, but the connection is not ready: ${errorMessage(error)}`
            : `Could not select test folder: ${errorMessage(error)}`;
          new Notice(this.folderMessage);
        } finally { this.savingFolder = false; this.display(); }
      });
    });
    el.createEl('p', { text: 'Automatic sync is off for e2e. Use Check Drive changes after selecting a disposable folder. Credentials, selected folder and operational state are not tracked.' });
  }
}
