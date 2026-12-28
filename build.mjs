import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function parseArgs(argv) {
  let outRoot = __dirname;
  let installMode = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--install') {
      installMode = true;
      outRoot = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'dsh');
    } else if (a === '--out' && argv[i + 1]) {
      outRoot = path.resolve(argv[++i]);
    }
  }
  return { outRoot, installMode };
}

function copyRecursive(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, entry.name);
    const dstPath = path.join(dst, entry.name);
    if (entry.isDirectory()) copyRecursive(srcPath, dstPath);
    else fs.copyFileSync(srcPath, dstPath);
  }
}

const { outRoot, installMode } = parseArgs(process.argv.slice(2));
const serverOutDir = path.join(outRoot, 'server');
const uiOutDir = path.join(outRoot, 'ui');

fs.mkdirSync(serverOutDir, { recursive: true });
fs.mkdirSync(uiOutDir, { recursive: true });

// 1. Bundle MCP Server (single self-contained ESM file, Node 22+)
await esbuild.build({
  entryPoints: [path.join(__dirname, 'src', 'server.mjs')],
  outfile: path.join(serverOutDir, 'index.mjs'),
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  minify: false,
  banner: {
    js: [
      '#!/usr/bin/env node',
      "import { createRequire as __dshCreateRequire } from 'node:module';",
      'const require = __dshCreateRequire(import.meta.url);',
    ].join('\n'),
  },
});

// 2. Bundle MCP App UI script with @modelcontextprotocol/ext-apps and inline into console.html
const uiBundle = await esbuild.build({
  entryPoints: [path.join(__dirname, 'src', 'ui-app.js')],
  bundle: true,
  write: false,
  platform: 'browser',
  target: 'es2022',
  format: 'esm',
  minify: true,
});

const bundledJs = uiBundle.outputFiles[0].text.replace(/<\/script/gi, '<\\/script');
const iconPngPath = path.join(__dirname, 'assets', 'icon-64.png');
const iconDataUri = `data:image/png;base64,${fs.readFileSync(iconPngPath).toString('base64')}`;

const templateHtml = fs.readFileSync(path.join(__dirname, 'src', 'console.template.html'), 'utf-8');
const finalHtml = templateHtml
  .replace('/*__INLINE_BRAND_ICON__*/', () => iconDataUri)
  .replace('/*__INLINE_APP_JS__*/', () => bundledJs);

if (!finalHtml.includes(bundledJs.slice(0, 40))) {
  throw new Error('Failed to inline UI bundle into console.template.html');
}
if (!finalHtml.includes('data:image/png;base64,')) {
  throw new Error('Failed to inline brand icon into console.template.html');
}

const uiOutPath = path.join(uiOutDir, 'console.html');
fs.writeFileSync(uiOutPath, finalHtml, 'utf-8');

// 3. When building to an external target directory (--install or --out <dist>), copy plugin manifest & assets
if (path.resolve(outRoot) !== path.resolve(__dirname)) {
  for (const file of ['plugin.json', 'mcp_config.json', 'LICENSE']) {
    const src = path.join(__dirname, file);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(outRoot, file));
  }
  copyRecursive(path.join(__dirname, 'assets'), path.join(outRoot, 'assets'));
  copyRecursive(path.join(__dirname, 'skills'), path.join(outRoot, 'skills'));
  copyRecursive(path.join(__dirname, 'bridge'), path.join(outRoot, 'bridge'));
}

const serverSize = fs.statSync(path.join(serverOutDir, 'index.mjs')).size;
const uiSize = fs.statSync(uiOutPath).size;
console.log(`Built plugin artifacts into ${outRoot}`);
console.log(`  server/index.mjs: ${(serverSize / 1024).toFixed(1)} KiB`);
console.log(`  ui/console.html : ${(uiSize / 1024).toFixed(1)} KiB`);
if (installMode) {
  console.log(`  bridge/         : ${path.join(outRoot, 'bridge')}`);
  console.log('  Tip: In DSH Desktop -> Plugins -> Add Plugin, paste the bridge/ path above.');
}
