#!/usr/bin/env node
/**
 * Local dev deploy helper for MacBook testing before cutting a GitHub/BRAT release.
 *
 * Reads vault path from:
 *   1. CLI arg: `npm run dev:install -- /path/to/YourVault`
 *   2. Env var: `OBSIDIAN_VAULT_PATH=/path/to/YourVault`
 *   3. Gitignored `.env.local` file in repo root: `OBSIDIAN_VAULT_PATH=/path/to/YourVault`
 *
 * Copies ONLY `main.js`, `manifest.json`, and `styles.css` (never touches `data.json` or `sync-index.json`).
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

function loadEnvLocalVaultPath() {
  const envPath = path.join(repoRoot, '.env.local');
  if (!fs.existsSync(envPath)) return '';
  const content = fs.readFileSync(envPath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    if (key !== 'OBSIDIAN_VAULT_PATH') continue;
    let val = line.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    return val;
  }
  return '';
}

const cliVaultPath = process.argv[2]?.trim() || '';
const vaultPath = cliVaultPath || process.env.OBSIDIAN_VAULT_PATH?.trim() || loadEnvLocalVaultPath();

if (!vaultPath) {
  console.error(
    'Error: No Obsidian vault path configured.\n' +
      'Set OBSIDIAN_VAULT_PATH in .env.local (see .env.local.example) or pass it as an argument:\n' +
      '  npm run dev:install -- /path/to/YourVault'
  );
  process.exit(1);
}

if (!fs.existsSync(vaultPath)) {
  console.error(`Error: Vault path does not exist: ${vaultPath}`);
  process.exit(1);
}

console.log('Building TriSync production bundle...');
const npmCli = process.env.npm_execpath;
if (npmCli && fs.existsSync(npmCli)) {
  execFileSync(process.execPath, [npmCli, 'run', 'build'], { cwd: repoRoot, stdio: 'inherit' });
} else {
  execFileSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['run', 'build'], {
    cwd: repoRoot,
    stdio: 'inherit',
  });
}

const manifest = JSON.parse(fs.readFileSync(path.join(repoRoot, 'manifest.json'), 'utf8'));
const targetDir = path.join(vaultPath, '.obsidian', 'plugins', manifest.id);
fs.mkdirSync(targetDir, { recursive: true });

for (const fileName of ['main.js', 'manifest.json', 'styles.css']) {
  const src = path.join(repoRoot, fileName);
  const dst = path.join(targetDir, fileName);
  fs.copyFileSync(src, dst);
}

console.log(`Installed TriSync v${manifest.version} to ${targetDir}`);
console.log('Reload Obsidian (or toggle TriSync off/on in Community Plugins) to load the update.');
