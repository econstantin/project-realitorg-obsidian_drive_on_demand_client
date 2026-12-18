import { errorText } from './util/error-text';
import { App, PluginSettingTab, Setting, Notice, Platform, type ButtonComponent, type SettingDefinitionItem } from 'obsidian';
import { CancelToken, isCancelledError } from './util/cancel-token';
import type GoogleDriveFodPlugin from './main';
import { t } from './i18n';
import { confirmModal } from './panel/confirm-modal';
import { renderSignInGuide } from './panel/sign-in-guide';
import { DRIVE_POLL_SECONDS } from './panel/sync-scheduler';

type Mode = 'default' | 'self-hosted';

/** A setting, described once: its name and description feed the search
 *  of Obsidian's settings, `build` draws the row. */
type Row = {
  name: string;
  desc?: string;
  /** Whether the row is shown, re-evaluated on each render (connection state, chosen mode…). */
  visible?: () => boolean;
  build: (setting: Setting) => void;
};

/** Settings tab. Disconnected → only the account section (mode + connection). Connected →
 *  adds "Sync now", the working folder and the vault settings. The
 *  mode/credentials settings are STAGED: they only apply on click of
 *  "Save" in a Discord-style bar (visible when there is a change).
 *
 *  Two renderings for a single set of rows: Obsidian 1.13 and later read
 *  `getSettingDefinitions()` - the settings then appear in the settings
 *  search - and earlier versions go through `display()`. */
export class DriveOnDemandSettingTab extends PluginSettingTab {
  /** Connection and account address: read asynchronously, kept here because the definitions
   *  are rendered synchronously. */
  private connected = false;
  private email = '';
  private stateLoaded = false;

  // Staged state: applied only via the "Save" bar.
  private chosenMode: Mode = 'default';
  private enteredClientId = '';
  private enteredClientSecret = '';
  private enteredBrokerUrl = '';
  private enteredBrokerKey = '';

  constructor(app: App, private plugin: GoogleDriveFodPlugin) {
    super(app, plugin);
  }

  /** Declarative rendering (Obsidian 1.13 and later): `display()` is then not called. */
  getSettingDefinitions(): SettingDefinitionItem[] {
    // The account state arrives asynchronously: once read, `update()` re-reads the definitions.
    if (!this.stateLoaded) void this.loadState().then(() => this.callIfPresent('update'));
    const definition = (row: Row) => ({
      name: row.name,
      desc: row.desc,
      visible: row.visible,
      render: (setting: Setting) => row.build(setting),
    });
    return [
      ...this.mainRows().map(definition),
      {
        type: 'group' as const,
        heading: t('settings.vaultHeading'),
        visible: () => this.connected,
        items: this.vaultRows().map(definition),
      },
      definition(this.saveRow()),
    ];
  }

  /** Imperative rendering, for Obsidian before 1.13. */
  display(): void {
    void this.renderTab();
  }

  /** Redraws the tab (after connection, disconnection, folder change…). */
  refresh(): void {
    this.stateLoaded = false;
    if (!this.callIfPresent('update')) void this.renderTab();
  }

  /** Calls a `SettingTab` method introduced in 1.13 if the current Obsidian has it.
   *  True if it existed. Goes through a structural type: the plugin declares 1.7.2, where
   *  these methods do not exist yet. */
  private callIfPresent(name: 'update' | 'refreshDomState'): boolean {
    const tab = this as unknown as Record<string, unknown>;
    const method = tab[name];
    if (typeof method !== 'function') return false;
    (method as () => void).call(this);
    return true;
  }

  private async renderTab(): Promise<void> {
    await this.loadState();
    const { containerEl } = this;
    containerEl.empty();
    const drawRow = (row: Row) => {
      if (row.visible && !row.visible()) return;
      const setting = new Setting(containerEl).setName(row.name);
      if (row.desc) setting.setDesc(row.desc);
      row.build(setting);
    };
    this.mainRows().forEach(drawRow);
    if (this.connected) {
      new Setting(containerEl).setName(t('settings.vaultHeading')).setDesc(t('settings.vaultDesc')).setHeading();
      this.vaultRows().forEach(drawRow);
    }
    drawRow(this.saveRow());
  }

  /** Reads the account state, then redraws: the definitions, for their part, are synchronous. */
  private async loadState(): Promise<void> {
    if (this.stateLoaded) return;
    this.stateLoaded = true;
    this.connected = await this.plugin.isConnected();
    this.email = '';
    if (this.connected) {
      try { this.email = (await this.plugin.accountEmail()) ?? ''; } catch { /* hors-row */ }
    }
    const byo = this.plugin.getByoConfig();
    this.chosenMode = byo ? 'self-hosted' : 'default';
    this.enteredClientId = byo?.clientId ?? '';
    this.enteredClientSecret = '';
    this.enteredBrokerUrl = this.plugin.getBrokerConfig()?.url ?? '';
    this.enteredBrokerKey = '';
  }

  /** Re-evaluates the displayed rows (mode, save bar) without redrawing everything. */
  private refreshDisplay(): void {
    if (!this.callIfPresent('refreshDomState')) void this.renderTab();
  }

  private mainRows(): Row[] {
    return [
      {
        name: t('settings.accountName'),
        desc: t('settings.accountNotConnected'),
        build: (setting) => this.buildAccount(setting),
      },
      {
        name: t('settings.modeName'),
        build: (setting) => {
          setting.addDropdown((dd) =>
            dd
              .addOption('default', t('settings.modeDefault'))
              .addOption('self-hosted', t('settings.modeSelfHosted'))
              .setValue(this.chosenMode)
              .onChange((v) => {
                this.chosenMode = v as Mode;
                this.refreshDisplay();
              }),
          );
        },
      },
      {
        name: t('settings.byoClientId'),
        desc: t('settings.selfHostedDesc'),
        visible: () => this.chosenMode === 'self-hosted',
        build: (setting) => {
          setting.setDesc(t('settings.selfHostedDesc'));
          setting.addText((text) =>
            text.setValue(this.enteredClientId).onChange((v) => {
              this.enteredClientId = v;
              this.refreshDisplay();
            }),
          );
        },
      },
      {
        name: t('settings.byoClientSecret'),
        visible: () => this.chosenMode === 'self-hosted',
        build: (setting) => {
          setting.addText((text) => {
            text.setPlaceholder(this.plugin.getByoConfig() ? '••••••••' : t('settings.byoClientSecretPlaceholder'));
            text.inputEl.type = 'password';
            text.onChange((v) => {
              this.enteredClientSecret = v;
              this.refreshDisplay();
            });
          });
        },
      },
      {
        name: t('settings.legacyImport'),
        desc: t('settings.legacyImportDesc'),
        visible: () => this.plugin.hasLegacyDesktopCredentials(),
        build: setting => {
          setting.addButton(button => button.setButtonText(t('settings.legacyImport')).onClick(() => {
            void this.plugin.importLegacyDesktopCredentials().then(() => this.refresh()).catch(error => new Notice(errorText(error)));
          }));
        },
      },
      {
        name: t('settings.brokerUrl'),
        desc: t('settings.brokerDesc'),
        build: setting => {
          setting.addText(text => text.setValue(this.enteredBrokerUrl).setPlaceholder('https://…run.app').onChange(value => { this.enteredBrokerUrl = value; }));
        },
      },
      {
        name: t('settings.brokerKey'),
        desc: t('settings.brokerKeyDesc'),
        build: setting => {
          setting.addText(text => {
            text.inputEl.type = 'password';
            text.setPlaceholder(this.plugin.getBrokerConfig() ? '••••••••' : '').onChange(value => { this.enteredBrokerKey = value; });
          });
          setting.addButton(button => button.setButtonText(t('settings.save')).onClick(() => {
            const accessKey = this.enteredBrokerKey.trim() || this.plugin.getBrokerConfig()?.accessKey || '';
            void this.plugin.setBrokerConfig({ url: this.enteredBrokerUrl, accessKey }).then(() => this.refresh()).catch(error => new Notice(errorText(error)));
          }));
          if (this.plugin.getBrokerConfig()) setting.addButton(button => button.setButtonText(t('settings.brokerRemove')).onClick(() => {
            void this.plugin.setBrokerConfig(null).then(() => this.refresh()).catch(error => new Notice(errorText(error)));
          }));
        },
      },
      {
        name: t('settings.syncNowName'),
        desc: t('settings.syncNowDesc'),
        visible: () => this.connected,
        build: (setting) => {
          setting.addButton((b) => b.setButtonText(t('settings.openActivity')).onClick(() => this.plugin.openActivity()));
          setting.addButton((b) => b.setButtonText(t('settings.syncNow')).setCta().onClick(() => {
            this.plugin.openActivity();
            void this.plugin.syncNow().catch(() => undefined);
          }));
        },
      },
      {
        name: t('settings.mobileDownloads'),
        desc: t('settings.mobileDownloadsDesc'),
        visible: () => this.connected && Platform.isMobile,
        build: setting => this.buildLongAction(
          setting,
          t('settings.freeAttachments'),
          async (_onProgress, token) => t('settings.freeAttachmentsDone', { count: await this.plugin.freeMobileAttachments(token) }),
          undefined,
          'panel.error',
        ),
      },
      {
        name: t('settings.drivePollingName'),
        desc: t('settings.drivePollingDesc'),
        visible: () => this.connected,
        build: (setting) => {
          setting.addDropdown((dropdown) => {
            for (const seconds of DRIVE_POLL_SECONDS) {
              const label = seconds < 60 ? t('settings.pollSeconds', { count: seconds }) : t('settings.pollMinutes', { count: seconds / 60 });
              dropdown.addOption(String(seconds), label);
            }
            dropdown.setValue(String(this.plugin.getDrivePollingIntervalSeconds())).onChange(value => {
              void this.plugin.setDrivePollingIntervalSeconds(Number(value)).catch(error => {
                new Notice(t('panel.error', { error: errorText(error) }));
              });
            });
          });
        },
      },
      {
        name: t('settings.workingRootName'),
        visible: () => this.connected,
        build: (setting) => {
          setting.setDesc(
            t('settings.workingRootDesc', { current: this.plugin.getWorkingRootName() ?? t('picker.driveRoot') }),
          );
          setting.addButton((b) =>
            b.setButtonText(t('settings.workingRootChange')).onClick(() => this.plugin.openWorkingRootPicker()),
          );
        },
      },
    ];
  }

  /** One-off transfer of the vault's config folder, in either direction. */
  private vaultRows(): Row[] {
    return [
      {
        name: t('settings.vaultPushName'),
        desc: t('settings.vaultPushDesc'),
        visible: () => this.connected,
        build: (setting) =>
          this.buildLongAction(
            setting,
            t('settings.vaultPush'),
            async (onProgress, token) => {
              const r = await this.plugin.pushVaultSettings(onProgress, token);
              return t('settings.vaultPushDone', { created: r.created, updated: r.updated });
            },
            t('settings.vaultPushConfirm'),
          ),
      },
      {
        name: t('settings.vaultPullName'),
        desc: t('settings.vaultPullDesc'),
        visible: () => this.connected,
        build: (setting) =>
          this.buildLongAction(
            setting,
            t('settings.vaultPull'),
            async (onProgress, token) => {
              const r = await this.plugin.pullVaultSettings(onProgress, token);
              return r === 'absent' ? t('settings.vaultPullAbsent') : t('settings.vaultPullDone', { pulled: r.pulled });
            },
            t('settings.vaultPullConfirm'), // confirmation BEFORE: pulling overwrites the local copy
          ),
      },
    ];
  }

  /** "Unsaved changes" bar, stuck to the bottom and shown only if the
   *  mode or the credentials changed. */
  private saveRow(): Row {
    return {
      name: t('settings.unsaved'),
      visible: () => this.modifie(),
      build: (setting) => {
        setting.settingEl.addClass('dod-save-bar');
        setting.addButton((b) =>
          b.setButtonText(t('settings.save')).setCta().onClick(() => void this.enregistrer()),
        );
      },
    };
  }

  /** True if the entered mode or credentials differ from what is saved. */
  private modifie(): boolean {
    const existant = this.plugin.getByoConfig();
    const modeEnregistre: Mode = existant ? 'self-hosted' : 'default';
    if (this.chosenMode !== modeEnregistre) return true;
    if (this.chosenMode === 'self-hosted') {
      if (this.enteredClientId.trim() !== (existant?.clientId ?? '')) return true;
      if (this.enteredClientSecret.trim() !== '') return true;
    }
    return false;
  }

  private async enregistrer(): Promise<void> {
    const existant = this.plugin.getByoConfig();
    if (this.chosenMode === 'self-hosted') {
      // Secret left empty = keep the existing one.
      const secret = this.enteredClientSecret.trim() || existant?.clientSecret || '';
      if (!this.enteredClientId.trim() || !secret) {
        new Notice(t('settings.byoMissing'));
        return;
      }
      await this.plugin.setByoConfig({ clientId: this.enteredClientId.trim(), clientSecret: secret });
    } else if (existant) {
      await this.plugin.clearByoConfig(); // back to the default mode
    }
    new Notice(t('settings.saved'));
    this.refresh();
  }

  private buildAccount(setting: Setting): void {
    if (!this.connected) {
      // Steps shown before connecting: the Google warning and the pasted address must not surprise.
      setting.settingEl.addClass('dod-connect');
      setting.setDesc(t('settings.connectIntro'));
      renderSignInGuide(setting.infoEl);
      setting
        .addButton((b) =>
          b.setButtonText(t('settings.connect')).setCta().onClick(() => {
            this.plugin.startAuth();
            new Notice(t('settings.connectStarted'));
          }),
        );
      return;
    }
    setting
      .setDesc(this.email ? t('settings.accountConnected', { email: this.email }) : t('settings.accountConnectedNoEmail'))
      .addButton((b) =>
        b.setButtonText(t('settings.disconnect')).setClass('mod-warning').onClick(async () => {
          await this.plugin.disconnect();
          new Notice(t('settings.disconnected'));
          this.refresh();
        }),
      );
  }

  /** Long action: the button shows progress in %, and a "Cancel" button
   *  only appears during execution. */
  private buildLongAction(
    setting: Setting,
    label: string,
    run: (onProgress: (done: number, total: number) => void, token: CancelToken) => Promise<string>,
    confirmMsg?: string,
    errorKey = 'settings.vaultError',
  ): void {
    let token: CancelToken | null = null;
    let cancelBtn: ButtonComponent | null = null;

    setting.addButton((b) =>
      b.setButtonText(label).onClick(async () => {
        if (confirmMsg && !(await confirmModal(this.app, confirmMsg, label))) return;
        token = new CancelToken();
        if (cancelBtn) cancelBtn.buttonEl.show();
        b.setDisabled(true);
        try {
          const msg = await run((done, total) => {
            b.setButtonText(total > 0 ? `${Math.round((done / total) * 100)} %` : label);
          }, token);
          new Notice(msg);
        } catch (e) {
          new Notice(isCancelledError(e) ? t('settings.cancelled') : t(errorKey, { error: errorText(e) }));
        } finally {
          token = null;
          b.setDisabled(false).setButtonText(label);
          if (cancelBtn) cancelBtn.buttonEl.hide();
        }
      }),
    );
    setting.addButton((b) => {
      cancelBtn = b;
      b.setButtonText(t('settings.cancel')).onClick(() => token?.cancel());
      // Class set by `setWarning`: `setDestructive`, its replacement, only exists from 1.13.
      b.buttonEl.addClass('mod-warning');
      b.buttonEl.hide();
    });
  }
}
