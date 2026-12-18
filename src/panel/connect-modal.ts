import { App, Modal } from 'obsidian';
import { t } from '../i18n';
import { renderSignInSteps } from './sign-in-guide';

/** Desktop authorization returns automatically through a temporary loopback listener. */
export class ConnectModal extends Modal {
  private connected = false;
  private messageEl?: HTMLElement;
  private browserButton?: HTMLButtonElement;
  constructor(app: App, private onDismiss: () => void) { super(app); }
  onOpen(): void {
    this.modalEl.addClass('dod-connect-modal');
    this.titleEl.setText(t('connect.title'));
    renderSignInSteps(this.contentEl);
    this.messageEl = this.contentEl.createDiv({ text: t('connect.waiting') });
    const cancel = this.contentEl.createEl('button', { text: t('details.cancel') });
    cancel.onclick = () => this.close();
  }
  succeed(): void { this.connected = true; this.close(); }
  fail(message: string): void {
    this.messageEl?.setText(message);
    this.messageEl?.addClass('dod-connect-error');
  }
  /** Preserve a fresh user gesture and bypass Obsidian's embedded Web viewer. */
  offerBrowser(url: string): void {
    this.messageEl?.setText(t('connect.browserReady'));
    this.browserButton?.remove();
    this.browserButton = this.contentEl.createEl('button', { text: t('connect.openBrowser') });
    this.browserButton.onclick = () => { window.open(url, '_external'); };
  }
  onClose(): void {
    if (!this.connected) this.onDismiss();
    this.contentEl.empty();
  }
}
