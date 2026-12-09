import esbuild from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';

const pluginDir = import.meta.dirname;
const outDir = path.resolve(pluginDir, 'dist');
fs.mkdirSync(outDir, { recursive: true });

await esbuild.build({
  entryPoints: [path.resolve(pluginDir, 'src/main.ts')],
  bundle: true,
  outfile: path.join(outDir, 'main.js'),
  format: 'cjs',
  target: 'es2022',
  platform: 'node',
  external: ['obsidian', 'electron'],
  sourcemap: false,
  alias: {
    '@daily-reader/contract': path.resolve(pluginDir, '../../packages/contract/src/index.ts'),
  },
});

fs.copyFileSync(path.resolve(pluginDir, 'manifest.json'), path.join(outDir, 'manifest.json'));
console.log('Built Obsidian W1 plugin into', outDir);
