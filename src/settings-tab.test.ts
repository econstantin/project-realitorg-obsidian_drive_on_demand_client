import { describe, it, expect, vi } from 'vitest';
import { DriveOnDemandSettingTab } from './settings-tab';
import { setLang } from './i18n';
import { Platform } from 'obsidian';

// Labels expected in French, whatever the language of the test machine.
setLang('fr');

type Definition = { name: string; visible?: () => boolean; type?: string; items?: Definition[] };

/** Plugin reduced to what openTab reads. */
function fakePlugin(options: { connected?: boolean; byo?: { clientId: string; clientSecret: string } } = {}) {
  return {
    isConnected: async () => options.connected ?? false,
    accountEmail: async () => 'me@example.com',
    getByoConfig: () => options.byo ?? null,
    getBrokerConfig: () => null,
    hasLegacyDesktopCredentials: () => false,
    getWorkingRootName: () => null,
    getDrivePollingIntervalSeconds: () => 15,
    setDrivePollingIntervalSeconds: async () => {},
    isAutoUpload: () => true,
    setAutoUpload: async () => {},
  };
}

async function openTab(options: Parameters<typeof fakePlugin>[0] = {}) {
  const tab = new DriveOnDemandSettingTab({} as never, fakePlugin(options) as never);
  tab.getSettingDefinitions(); // starts reading the account state
  await new Promise((r) => setTimeout(r, 0));
  return tab;
}

function visibleNames(definitions: Definition[]): string[] {
  const names: string[] = [];
  for (const d of definitions) {
    if (d.visible && !d.visible()) continue;
    if (d.type === 'group') { names.push(...visibleNames(d.items ?? [])); continue; }
    names.push(d.name);
  }
  return names;
}

describe('DriveOnDemandSettingTab.getSettingDefinitions', () => {
  it('disconnected: account and mode only', async () => {
    const tab = await openTab();
    const names = visibleNames(tab.getSettingDefinitions() as Definition[]);
    expect(names).toEqual(['Compte', 'Mode de connexion', 'Service d’authentification HTTPS', 'Clé d’accès au service']);
  });

  it('connected: adds sync, the working folder and the vault settings', async () => {
    const tab = await openTab({ connected: true });
    const names = visibleNames(tab.getSettingDefinitions() as Definition[]);
    expect(names).toContain('Réparer la synchronisation');
    expect(names).toContain('Dossier de travail');
    expect(names).toContain('Téléverser mes réglages');
    expect(names).toContain('Tirer les réglages');
  });

  it('self-hosted mode: shows the credentials, without a save bar while nothing changes', async () => {
    const tab = await openTab({ byo: { clientId: 'ID', clientSecret: 'SECRET' } });
    const names = visibleNames(tab.getSettingDefinitions() as Definition[]);
    expect(names).toContain('Client ID');
    expect(names).toContain('Client secret');
    expect(names).not.toContain('Modifications non enregistrées');
  });

  it('allRows: rows carry a name (Obsidian settings search)', async () => {
    const tab = await openTab({ connected: true });
    const allRows = (tab.getSettingDefinitions() as Definition[]).flatMap((d) => (d.type === 'group' ? (d.items ?? []) : [d]));
    expect(allRows.every((d) => typeof d.name === 'string' && d.name.length > 0)).toBe(true);
  });
});

describe('imperative rendering (Obsidian before 1.13)', () => {
  it('display() renders without error', async () => {
    const tab = await openTab({ connected: true });
    expect(() => tab.display()).not.toThrow();
    await new Promise((r) => setTimeout(r, 0));
  });
});

describe('"unsaved changes" bar', () => {
  it('appears as soon as the chosen mode differs from the saved one', async () => {
    const tab = await openTab();
    (tab as unknown as { chosenMode: string }).chosenMode = 'self-hosted';
    const names = visibleNames(tab.getSettingDefinitions() as Definition[]);
    expect(names).toContain('Modifications non enregistrées');
  });
});


it('renders polling choices and saves a new interval through the connected settings row', async () => {
  const plugin = { ...fakePlugin({ connected: true }), setDrivePollingIntervalSeconds: vi.fn(async (_seconds: number) => {}) };
  const tab = new DriveOnDemandSettingTab({} as never, plugin as never);
  tab.getSettingDefinitions(); await new Promise(resolve => setTimeout(resolve, 0));
  const rows = tab.getSettingDefinitions() as unknown as { name?: string; render?: (setting: unknown) => void }[];
  const row = rows.find(definition => definition.name === 'Intervalle de vérification du Drive');
  const options = new Map<string, string>(); let selected = ''; let change!: (value: string) => void;
  const dropdown = { addOption: (value: string, label: string) => { options.set(value, label); return dropdown; },
    setValue: (value: string) => { selected = value; return dropdown; },
    onChange: (handler: (value: string) => void) => { change = handler; return dropdown; } };
  expect(row).toBeDefined(); row!.render!({ addDropdown: (build: (control: typeof dropdown) => void) => { build(dropdown); } });
  expect([...options.keys()]).toEqual(['10', '15', '30', '60', '120', '300']); expect(selected).toBe('15');
  change('30'); expect(plugin.setDrivePollingIntervalSeconds).toHaveBeenCalledWith(30);
});


it('shows storage cleanup only on mobile and invokes the explicit cleanup action', async () => {
  const freeMobileAttachments = vi.fn(async () => 2);
  const plugin = { ...fakePlugin({ connected: true }), freeMobileAttachments };
  const tab = new DriveOnDemandSettingTab({} as never, plugin as never);
  tab.getSettingDefinitions(); await new Promise(resolve => setTimeout(resolve, 0));
  expect(visibleNames(tab.getSettingDefinitions() as Definition[])).not.toContain('Stockage mobile');
  Platform.isMobile = true;
  try {
    const rows = tab.getSettingDefinitions() as unknown as { name: string; visible?: () => boolean; render?: (setting: unknown) => void }[];
    const row = rows.find(row => row.name === 'Stockage mobile')!;
    expect(row.visible!()).toBe(true);
    const clicks: (() => Promise<void> | void)[] = [];
    const button = {
      setButtonText: (_label: string) => button, setDisabled: (_disabled: boolean) => button,
      onClick: (handler: () => Promise<void> | void) => { clicks.push(handler); return button; },
      buttonEl: { hide() {}, show() {}, addClass() {} },
    };
    row.render!({ addButton: (build: (control: typeof button) => void) => build(button) });
    expect(freeMobileAttachments).not.toHaveBeenCalled();
    await clicks[0]();
    expect(freeMobileAttachments).toHaveBeenCalledTimes(1);
  } finally { Platform.isMobile = false; }
});
