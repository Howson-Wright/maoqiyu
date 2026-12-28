/**
 * Automated compliance & visual guardrails:
 * 1. Verifies plugin.json & mcp_config.json are valid JSON with expected fields.
 * 2. Ensures ZERO blue or purple hex codes in the console CSS.
 * 3. Ensures the official DeepSeek whale SVG path does not appear in source or built UI.
 * 4. Ensures no personal home paths leak into tracked source files.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

const pluginJson = JSON.parse(fs.readFileSync(path.join(repoRoot, 'plugin.json'), 'utf-8'));
const mcpConfig = JSON.parse(fs.readFileSync(path.join(repoRoot, 'mcp_config.json'), 'utf-8'));

if (!pluginJson.name || !pluginJson.displayName || !pluginJson.logo) {
  throw new Error('plugin.json is missing required fields (name/displayName/logo)');
}
if (/DeepSeek Harness/i.test(pluginJson.displayName)) {
  throw new Error(`plugin.json displayName must not include the full "DeepSeek Harness" trademark: ${pluginJson.displayName}`);
}
if (!fs.existsSync(path.join(repoRoot, pluginJson.logo))) {
  throw new Error(`plugin.json logo does not exist: ${pluginJson.logo}`);
}
if (!mcpConfig?.mcpServers?.control?.args?.[0]?.includes('${PLUGIN_ROOT}')) {
  throw new Error('mcp_config.json must reference ${PLUGIN_ROOT}/server/index.mjs');
}

const uiPath = path.join(repoRoot, 'ui', 'console.html');
if (!fs.existsSync(uiPath)) {
  throw new Error('ui/console.html not found; run `npm run build` first');
}

const html = fs.readFileSync(uiPath, 'utf-8');
const style = html.slice(html.indexOf('<style>'), html.indexOf('</style>'));
const hexes = [...new Set(style.match(/#[0-9a-fA-F]{6}\b/g) || [])];
for (const h of hexes) {
  const r = parseInt(h.slice(1, 3), 16);
  const g = parseInt(h.slice(3, 5), 16);
  const b = parseInt(h.slice(5, 7), 16);
  if (b > r + 15 && b > g + 15) {
    throw new Error(`Disallowed blue/purple hex found in CSS: ${h}`);
  }
}

const FORBIDDEN_WHALE_FRAGMENT = 'M48.8354 10.0479';
const checkFiles = [
  'src/console.template.html',
  'src/ui-app.js',
  'src/server.mjs',
  'src/dsh-client.mjs',
  'ui/console.html',
  'bridge/index.js',
  'bridge/icon.svg',
  'bridge/package.json',
  'bridge/cordis.patch.yml',
  'bridge/locale/en.json',
  'bridge/locale/zh.json',
];
for (const rel of checkFiles) {
  const full = path.join(repoRoot, rel);
  if (!fs.existsSync(full)) {
    throw new Error(`Required file missing: ${rel}`);
  }
  const content = fs.readFileSync(full, 'utf-8');
  if (content.includes(FORBIDDEN_WHALE_FRAGMENT)) {
    throw new Error(`Official DeepSeek whale SVG path detected in ${rel}`);
  }
  if (/C:\\Users\\[^\\]+/i.test(content) && !rel.startsWith('test')) {
    throw new Error(`Hardcoded Windows user path detected in ${rel}`);
  }
}

const bridgePkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'bridge', 'package.json'), 'utf-8'));
if (bridgePkg.name !== 'maoqiyu-bridge' || !bridgePkg.dsh?.bundle?.patch) {
  throw new Error('bridge/package.json must declare name "maoqiyu-bridge" and dsh.bundle.patch');
}
JSON.parse(fs.readFileSync(path.join(repoRoot, 'bridge', 'locale', 'en.json'), 'utf-8'));
JSON.parse(fs.readFileSync(path.join(repoRoot, 'bridge', 'locale', 'zh.json'), 'utf-8'));

console.log(`Audit PASS: plugin.json + maoqiyu-bridge OK, ${hexes.length} CSS hex colors OK (zero blue/purple), brand/asset checks OK.`);
