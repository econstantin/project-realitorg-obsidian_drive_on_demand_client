// Minimal stub of the 'obsidian' module for unit tests (the real module is only
// available at runtime inside Obsidian). Aliased via vitest.config.ts. We only expose
// what the files under test need; the instances serve `instanceof` checks.
export class TFile {
  path: string;
  constructor(path = '') { this.path = path; }
}
export class TFolder {
  path: string;
  children: unknown[] = [];
  constructor(path = '') { this.path = path; }
}
export class Vault {}
export function normalizePath(p: string): string {
  // Match the path aliases accepted by Obsidian's disk-facing API.
  return p.replace(/[\\/]+/g, '/').replace(/^\/+|\/+$/g, '')
    .replace(/\u00a0/g, ' ').normalize('NFC');
}
export function setIcon(_el: unknown, _icon: string): void {
  // no-op in tests
}
export class App {}
export class WorkspaceLeaf {}
export class Notice {
  constructor(_msg?: string) {}
}
export class Component {
  registerDomEvent(): void {}
  registerEvent(): void {}
  register(): void {}
}
export class Plugin extends Component {}
export class ItemView extends Component {
  constructor(_leaf?: unknown) { super(); }
}
export class Modal {
  contentEl = { createEl() { return {}; }, createDiv() { return {}; }, empty() {} };
  titleEl = { setText() {} };
  modalEl = { addClass() {} };
  constructor(_app?: unknown) {}
  open(): void {}
  close(): void {}
  onClose(): void {}
}

/** Setting component: chains like the real one, and remembers what it is given. */
export class Setting {
  name = '';
  desc = '';
  buttons: string[] = [];
  settingEl = { addClass() {} };
  constructor(_containerEl?: unknown) {}
  setName(v: string): this { this.name = v; return this; }
  setDesc(v: string): this { this.desc = v; return this; }
  setHeading(): this { return this; }
  addButton(cb: (b: unknown) => unknown): this {
    const button = {
      setButtonText: (v: string) => { this.buttons.push(v); return button; },
      setCta: () => button, setClass: () => button, setDisabled: () => button,
      onClick: () => button, buttonEl: { addClass() {}, show() {}, hide() {} },
    };
    cb(button);
    return this;
  }
  addDropdown(cb: (d: unknown) => unknown): this {
    const dd = { addOption: () => dd, setValue: () => dd, onChange: () => dd };
    cb(dd);
    return this;
  }
  addToggle(cb: (x: unknown) => unknown): this {
    const tg = { setValue: () => tg, onChange: () => tg };
    cb(tg);
    return this;
  }
  addText(cb: (x: unknown) => unknown): this {
    const text = {
      setValue: () => text, setPlaceholder: () => text, onChange: () => text,
      inputEl: { readOnly: false, type: '', addClass() {} },
    };
    cb(text);
    return this;
  }
}

export class PluginSettingTab {
  containerEl = {
    empty() {}, createDiv() { return { empty() {}, createEl() { return { addClass() {} }; } }; },
  };
  constructor(public app: unknown, _plugin?: unknown) {}
}

export const Platform = { isDesktop: true, isMobile: false };
