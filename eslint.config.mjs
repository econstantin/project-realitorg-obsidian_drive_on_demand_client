// The Obsidian community directory reviews plugins with these rules: running them here
// catches what the review would report before a release.
import { defineConfig } from 'eslint/config';
import obsidianmd from 'eslint-plugin-obsidianmd';

export default defineConfig([
  { ignores: ['main.js', 'node_modules/**', 'auth-service/**', 'dist-v2/**', '.test-vault*/**'] },
  ...obsidianmd.configs.recommended,
  {
    languageOptions: {
      parserOptions: {
        projectService: {
          allowDefaultProject: ['eslint.config.mjs', 'scripts/v2-test-vaults.mjs', 'scripts/v2-qualify-desktop.mjs'],
        },
      },
    },
  },
  {
    // Build and test tooling runs in Node, never in the plugin shipped to users.
    files: ['esbuild.config.mjs', 'vitest.config.ts'],
    languageOptions: { globals: { process: 'readonly' } },
    rules: { 'obsidianmd/no-nodejs-modules': 'off' },
  },
  {
    // These adapters and the lab manifest explicitly target Obsidian desktop.
    files: ['src/sync-v2/desktop/**/*.ts', 'src/sync-v2/lab/plugin.ts', 'scripts/v2-test-vaults.mjs', 'scripts/v2-qualify-desktop.mjs'],
    languageOptions: { globals: { process: 'readonly', Buffer: 'readonly' } },
    rules: { 'obsidianmd/no-nodejs-modules': 'off' },
  },
]);
