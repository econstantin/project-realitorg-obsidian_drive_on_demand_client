import { it, expect, vi } from 'vitest';
import { ConnectModal } from './connect-modal';

it('opens prepared OAuth consent externally only on a fresh user click', () => {
  const open = vi.spyOn(window, 'open').mockReturnValue(null);
  const button = document.createElement('button');
  const modal = { contentEl: { createEl: () => button }, messageEl: { setText: vi.fn() } };
  try {
    ConnectModal.prototype.offerBrowser.call(modal as never, 'https://accounts.google.com/o/oauth2/v2/auth?fixture=1');
    expect(open).not.toHaveBeenCalled();
    button.click();
    expect(open).toHaveBeenCalledWith('https://accounts.google.com/o/oauth2/v2/auth?fixture=1', '_external');
  } finally { open.mockRestore(); }
});
