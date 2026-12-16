import { describe, it, expect } from 'vitest';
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
