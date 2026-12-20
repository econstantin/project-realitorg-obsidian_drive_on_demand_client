// Obsidian exposes `activeDocument` (the document of the focused window); tests have only one.
if (typeof window !== 'undefined') Object.assign(window, { activeDocument: document });
