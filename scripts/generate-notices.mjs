/**
 * Generates THIRD_PARTY_NOTICES.md for prebuilt release bundles (server/index.mjs + ui/console.html)
 * by inspecting bundled packages via esbuild metafile analysis.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

function parseOutPath(argv) {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--out' && argv[i + 1]) return path.resolve(argv[i + 1]);
  }
  return path.join(repoRoot, 'THIRD_PARTY_NOTICES.md');
}

function findPackageRoot(filePath) {
  let dir = path.dirname(path.resolve(repoRoot, filePath));
  while (dir.startsWith(repoRoot) && dir !== repoRoot) {
    const pj = path.join(dir, 'package.json');
    if (fs.existsSync(pj)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(pj, 'utf-8'));
        if (pkg.name && pkg.version) return { dir, pkg };
      } catch {
        // ignore sub-package marker files without name/version
      }
    }
    dir = path.dirname(dir);
  }
  return null;
}

function readLicenseText(pkgDir) {
  const candidates = [
    'LICENSE',
    'LICENSE.md',
    'LICENSE.txt',
    'LICENCE',
    'LICENCE.md',
    'LICENCE.txt',
    'NOTICE',
    'NOTICE.txt',
  ];
  const parts = [];
  for (const name of candidates) {
    const p = path.join(pkgDir, name);
    if (fs.existsSync(p) && fs.statSync(p).isFile()) {
      parts.push({ name, text: fs.readFileSync(p, 'utf-8').trim() });
    }
  }
  return parts;
}

async function collectBundledInputs() {
  const serverMeta = await esbuild.build({
    entryPoints: [path.join(repoRoot, 'src', 'server.mjs')],
    bundle: true,
    write: false,
    metafile: true,
    platform: 'node',
    target: 'node22',
    format: 'esm',
  });
  const uiMeta = await esbuild.build({
    entryPoints: [path.join(repoRoot, 'src', 'ui-app.js')],
    bundle: true,
    write: false,
    metafile: true,
    platform: 'browser',
    target: 'es2022',
    format: 'esm',
  });

  const allInputs = new Set([
    ...Object.keys(serverMeta.metafile.inputs),
    ...Object.keys(uiMeta.metafile.inputs),
  ]);

  const packages = new Map();
  for (const inp of allInputs) {
    if (!inp.includes('node_modules')) continue;
    const found = findPackageRoot(inp);
    if (!found) continue;
    const key = `${found.pkg.name}@${found.pkg.version}`;
    if (!packages.has(key)) packages.set(key, found);
  }
  return [...packages.values()].sort((a, b) => a.pkg.name.localeCompare(b.pkg.name));
}

const bundled = await collectBundledInputs();
const outPath = parseOutPath(process.argv.slice(2));

const lines = [
  '# Third-Party Notices',
  '',
  'Prebuilt distributions of this plugin (`server/index.mjs` and `ui/console.html`) bundle code from the following open-source packages:',
  '',
  '| Package | Version | License |',
  '| :--- | :--- | :--- |',
];

for (const { pkg } of bundled) {
  const lic = typeof pkg.license === 'string' ? pkg.license : JSON.stringify(pkg.license || 'UNKNOWN');
  lines.push(`| \`${pkg.name}\` | ${pkg.version} | ${lic} |`);
}

lines.push('', '---', '');

for (const { dir, pkg } of bundled) {
  const lic = typeof pkg.license === 'string' ? pkg.license : JSON.stringify(pkg.license || 'UNKNOWN');
  const repoUrl = typeof pkg.repository === 'string' ? pkg.repository : (pkg.repository?.url || pkg.homepage || '');
  lines.push(`## ${pkg.name}@${pkg.version}`, '');
  lines.push(`- **License**: ${lic}`);
  if (repoUrl) lines.push(`- **Source**: ${repoUrl}`);
  lines.push('');

  const files = readLicenseText(dir);
  if (files.length === 0) {
    lines.push('_No standalone LICENSE file included in package tarball._', '');
  } else {
    for (const f of files) {
      if (files.length > 1) lines.push(`### ${f.name}`, '');
      lines.push('```text', f.text, '```', '');
    }
  }
}

fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, `${lines.join('\n')}\n`, 'utf-8');
console.log(`Generated ${outPath} (${bundled.length} bundled packages)`);
