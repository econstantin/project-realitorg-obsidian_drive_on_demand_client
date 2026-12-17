import { describe, it, expect, vi } from 'vitest';
import GoogleDriveFodPlugin from './main';

describe('automatic uploads outside selected folders', () => {
  it.each([
    [undefined, false],
    [{}, false],
    [{ autoUpload: false }, false],
    [{ autoUpload: true }, true],
  ])('requires an explicit opt-in in preferences %j', (prefs, expected) => {
    const plugin = { data: { get: () => ({ prefs }) } };
    expect(GoogleDriveFodPlugin.prototype.isAutoUpload.call(plugin as never)).toBe(expected);
  });
});


describe('Drive polling preferences', () => {
  it.each([undefined, null, 0, -5, 1, 17, '15', NaN, Infinity])('defaults safely for invalid stored interval %s', value => {
    const plugin = { data: { get: () => ({ prefs: { drivePollingSeconds: value } }) } };
    expect(GoogleDriveFodPlugin.prototype.getDrivePollingIntervalSeconds.call(plugin as never)).toBe(15);
  });
  it.each([10, 15, 30, 60, 120, 300])('persists interval %s for a reloaded plugin without replacing other preferences', async seconds => {
    const blob = { prefs: { autoUpload: false, drivePollingSeconds: 15 } };
    let saved: unknown;
    const persist = vi.fn(async () => { saved = structuredClone(blob); });
    const plugin = { data: { get: () => blob, persist } };
    await GoogleDriveFodPlugin.prototype.setDrivePollingIntervalSeconds.call(plugin as never, seconds);
    const restarted = { data: { get: () => saved } };
    expect(GoogleDriveFodPlugin.prototype.getDrivePollingIntervalSeconds.call(restarted as never)).toBe(seconds);
    expect(blob.prefs.autoUpload).toBe(false); expect(persist).toHaveBeenCalledOnce();
  });
});
