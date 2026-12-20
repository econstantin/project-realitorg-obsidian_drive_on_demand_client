import { build } from 'esbuild';
import { builtinModules } from 'node:module';
import * as fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { execFileSync } from 'node:child_process';
if (process.platform !== 'darwin') throw new Error('V2 native lab builds require macOS; other hosts remain unqualified');
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const action = process.argv[2] ?? 'build';
if (!['build', 'install'].includes(action)) throw new Error('Use build or install');
const manifest = /** @type {{id:string}} */ (/** @type {unknown} */ (JSON.parse(await fs.readFile(join(root, 'test-plugin/manifest.json'), 'utf8'))));
if (manifest.id !== 'drive-on-demand-v2-lab') throw new Error('Unexpected test plugin identity');
const native = join(root, 'dist-v2/vault-helper'); await fs.mkdir(dirname(native), { recursive: true });
execFileSync('cc', ['-std=c11', '-Wall', '-Wextra', '-Werror', '-O2', join(root, 'native/v2-vault-helper.c'), '-lsqlite3', '-o', native]);
for (const [name, backend] of [['mock', 'mock'], ['e2e', 'google']]) {
  const output = join(root, 'dist-v2', name); await fs.mkdir(output, { recursive: true });
  await build({ entryPoints: [join(root, 'src/sync-v2/lab/plugin.ts')], bundle: true, format: 'cjs', platform: 'browser', target: 'es2022',
    external: ['obsidian', 'electron', ...builtinModules, 'node:*'], define: { V2_BACKEND: JSON.stringify(backend) }, outfile: join(output, 'main.js'), sourcemap: 'inline' });
  await fs.writeFile(join(output, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  await fs.copyFile(native, join(output, 'vault-helper')); await fs.chmod(join(output, 'vault-helper'), 0o755);
  if (action === 'install') {
    const vault = join(root, `.test-vault-${name}`);
    const config = /** @type {{schema:number,backend:string}} */ (/** @type {unknown} */ (JSON.parse(await fs.readFile(join(vault, '.obsidian/v2-test.json'), 'utf8'))));
    if (config.backend !== backend || config.schema !== 1) throw new Error(`Unexpected ${name} vault configuration`);
    let directory = vault;
    for (const segment of ['.obsidian', 'plugins', manifest.id]) {
      directory = join(directory, segment); await fs.mkdir(directory, { recursive: true });
      if ((await fs.lstat(directory)).isSymbolicLink()) throw new Error('Refusing symlink plugin directory');
    }
    for (const file of ['main.js', 'manifest.json', 'vault-helper']) {
      const temporary = join(directory, `.${file}.install`);
      await fs.copyFile(join(output, file), temporary); await fs.rename(temporary, join(directory, file));
    }
    await fs.chmod(join(directory, 'vault-helper'), 0o755);
    console.log(`Installed ${backend} V2 lab plugin in .test-vault-${name}`);
  } else console.log(`Built ${backend} V2 lab plugin`);
}
