#!/usr/bin/env node
/**
 * TriSync 1-Command Setup (`npm run setup`)
 *
 * Cuts the ~15-minute manual Google Cloud + Firebase setup down to ~45 seconds:
 * - Auto mode (with `gcloud` + `firebase` CLIs): creates/configures GCP + Firebase project,
 *   enables Drive & Firestore APIs, creates Firestore DB, registers Web App, creates your single
 *   Auth user, locks public sign-ups, deploys UID-locked firestore.rules, and emits a 1-paste
 *   `TRISYNC_SETUP:` token (or writes directly to `<vault>/.obsidian/plugins/obsidian-trisync/data.json`).
 * - Guided mode (no CLIs required): opens exact console URLs, parses raw Firebase Console JS snippets
 *   directly (no manual JSON formatting), prints your exact UID-locked rules, and emits `TRISYNC_SETUP:`.
 *
 * Zero external npm dependencies (Node 22+ built-ins only).
 */

import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { pathToFileURL } from 'node:url';

const QUICK_SETUP_PREFIX = 'TRISYNC_SETUP:';

export function buildUidLockedRules(uid) {
  return `rules_version = '2';\nservice cloud.firestore {\n  match /databases/{database}/documents {\n    match /sync_signals/{vaultId} {\n      allow read, write: if request.auth != null\n        && request.auth.uid == "${uid}";\n    }\n  }\n}\n`;
}

export function parseFirebaseConfigSnippet(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return null;
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  const body = start !== -1 && end > start ? trimmed.slice(start, end + 1) : trimmed;
  const json = body
    .replace(/([{,]\s*)([a-zA-Z0-9_]+)\s*:/g, '$1"$2":')
    .replace(/'([^'\\]*(?:\\.[^'\\]*)*)'/g, '"$1"')
    .replace(/,\s*}/g, '}');
  try {
    const parsed = JSON.parse(json);
    if (parsed.apiKey && parsed.projectId) {
      return {
        apiKey: String(parsed.apiKey).trim(),
        projectId: String(parsed.projectId).trim(),
        appId: String(parsed.appId || '').trim(),
        ...(parsed.authDomain ? { authDomain: String(parsed.authDomain).trim() } : {}),
        ...(parsed.storageBucket ? { storageBucket: String(parsed.storageBucket).trim() } : {}),
        ...(parsed.messagingSenderId ? { messagingSenderId: String(parsed.messagingSenderId).trim() } : {}),
      };
    }
  } catch { /* ignore */ }
  return null;
}

export function encodeQuickSetupToken(bundle) {
  const payload = {
    firebaseConfig: bundle.firebaseConfig,
    ...(bundle.firebaseEmail ? { firebaseEmail: bundle.firebaseEmail } : {}),
    ...(bundle.vaultName ? { vaultName: bundle.vaultName } : {}),
    ...(bundle.googleClientId ? { googleClientId: bundle.googleClientId } : {}),
    ...(bundle.googleClientSecret ? { googleClientSecret: bundle.googleClientSecret } : {}),
  };
  return QUICK_SETUP_PREFIX + Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');
}

function hasBin(cmd) {
  const res = spawnSync(process.platform === 'win32' ? 'where' : 'which', [cmd], { stdio: 'ignore' });
  return res.status === 0;
}

function run(cmd, args, opts = {}) {
  return execFileSync(cmd, args, { encoding: 'utf8', stdio: opts.inherit ? 'inherit' : ['ignore', 'pipe', 'pipe'], ...opts });
}

function openUrl(url) {
  const opener = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open';
  const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
  spawnSync(opener, args, { stdio: 'ignore' });
}

function readEnvVaultPath() {
  const envPath = path.resolve(process.cwd(), '.env.local');
  if (!fs.existsSync(envPath)) return '';
  const m = /^OBSIDIAN_VAULT_PATH=(.+)$/m.exec(fs.readFileSync(envPath, 'utf8'));
  return m ? m[1].trim().replace(/^["']|["']$/g, '') : '';
}

async function provisionWithClis(rl, { projectId, region, email, password }) {
  console.log('\n[1/5] Checking Google Cloud & Firebase CLI login...');
  try { run('gcloud', ['auth', 'print-access-token']); }
  catch { run('gcloud', ['auth', 'login'], { inherit: true }); }
  try { run('firebase', ['projects:list', '--json']); }
  catch { run('firebase', ['login'], { inherit: true }); }

  console.log(`[2/5] Creating/selecting project "${projectId}" & enabling APIs...`);
  try { run('gcloud', ['projects', 'describe', projectId]); }
  catch { run('gcloud', ['projects', 'create', projectId, '--name=TriSync Personal'], { inherit: true }); }
  run('gcloud', ['services', 'enable', 'drive.googleapis.com', 'firestore.googleapis.com', 'identitytoolkit.googleapis.com', `--project=${projectId}`], { inherit: true });

  console.log('[3/5] Attaching Firebase, Firestore DB & Web App...');
  try { run('firebase', ['projects:addfirebase', projectId]); } catch { /* already attached */ }
  try { run('gcloud', ['firestore', 'databases', 'create', `--location=${region}`, `--project=${projectId}`], { inherit: true }); }
  catch { /* default DB already exists */ }

  let webAppId = '';
  try {
    const apps = JSON.parse(run('firebase', ['apps:list', 'WEB', '--project', projectId, '--json'])).result || [];
    webAppId = apps[0]?.appId || '';
  } catch { /* create below */ }
  if (!webAppId) {
    const created = JSON.parse(run('firebase', ['apps:create', 'WEB', 'TriSync', '--project', projectId, '--json']));
    webAppId = created.result?.appId || '';
  }
  const sdkRaw = run('firebase', ['apps:sdkconfig', 'WEB', webAppId, '--project', projectId, '--json']);
  const sdk = JSON.parse(sdkRaw).result?.sdkConfig;
  const firebaseConfig = parseFirebaseConfigSnippet(JSON.stringify(sdk));
  if (!firebaseConfig) throw new Error('Failed to retrieve Firebase Web Config from CLI.');

  console.log('[4/5] Enabling Email/Password Auth, creating your 1 user & locking sign-ups...');
  const gToken = run('gcloud', ['auth', 'print-access-token']).trim();
  const idpBase = `https://identitytoolkit.googleapis.com/admin/v2/projects/${projectId}/config`;
  await fetch(`${idpBase}?updateMask=signIn.email.enabled,signIn.email.passwordRequired`, {
    method: 'PATCH',
    headers: { Authorization: `Bearer ${gToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ signIn: { email: { enabled: true, passwordRequired: true } } }),
  });

  // Create or sign in to get exact UID
  const signUpRes = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:signUp?key=${encodeURIComponent(firebaseConfig.apiKey)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password, returnSecureToken: true }),
  });
  let authData = await signUpRes.json();
  if (!authData.localId) {
    const signInRes = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${encodeURIComponent(firebaseConfig.apiKey)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password, returnSecureToken: true }),
    });
    authData = await signInRes.json();
  }
  const uid = authData.localId;
  if (!uid) throw new Error(`Could not create/fetch Firebase Auth user: ${JSON.stringify(authData)}`);

  // Lock public sign-ups so nobody else can register
  await fetch(`${idpBase}?updateMask=signIn.allowDuplicateEmails,blockingFunctions,client.permissions.disabledUserSignup`, {
    method: 'PATCH',
    headers: { Authorization: `Bearer ${gToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ client: { permissions: { disabledUserSignup: true } } }),
  }).catch(() => {});

  console.log(`[5/5] Deploying UID-locked Firestore rules (uid=${uid})...`);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trisync-setup-'));
  try {
    fs.writeFileSync(path.join(tmpDir, 'firestore.rules'), buildUidLockedRules(uid));
    fs.writeFileSync(path.join(tmpDir, 'firebase.json'), JSON.stringify({ firestore: { rules: 'firestore.rules' } }));
    run('firebase', ['deploy', '--only', 'firestore:rules', '--project', projectId, '--non-interactive'], { cwd: tmpDir, inherit: true });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  return { firebaseConfig, uid };
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    console.log('Usage: npm run setup [--guided]\nAutomates Google Cloud + Firebase provisioning for TriSync and generates a 1-paste TRISYNC_SETUP token.');
    return;
  }
  if (args.includes('--check')) {
    console.log(JSON.stringify({ node: process.version, gcloud: hasBin('gcloud'), firebase: hasBin('firebase') }));
    return;
  }

  const rl = readline.createInterface({ input, output });
  try {
    console.log('\n=== TriSync 1-Command Vault Sync Setup ===');
    const canAuto = !args.includes('--guided') && hasBin('gcloud') && hasBin('firebase');
    console.log(canAuto
      ? 'Detected gcloud + firebase CLIs -> Running FULL AUTO mode (~45s)!'
      : 'Running ADHD Guided Fast-Track mode (install gcloud + firebase CLIs for full automation).\n');

    const vaultName = (await rl.question('Vault name in Google Drive [MainVault]: ')).trim() || 'MainVault';
    const email = (await rl.question('Your personal Firebase Auth email: ')).trim();
    const password = canAuto ? (await rl.question('Password for your personal Firebase Auth user (6+ chars): ')).trim() : '';

    let projectId = '';
    let firebaseConfig = null;
    let uid = '';

    if (canAuto) {
      const defProj = `trisync-${crypto.randomBytes(3).toString('hex')}`;
      projectId = (await rl.question(`GCP / Firebase Project ID [${defProj}]: `)).trim() || defProj;
      const region = (await rl.question('Firestore region [nam5 / eur3 / asia-south1, default nam5]: ')).trim() || 'nam5';
      ({ firebaseConfig, uid } = await provisionWithClis(rl, { projectId, region, email, password }));
    } else {
      console.log('\nStep A: Open Firebase Console -> Project Settings -> Web App and copy the firebaseConfig block (JS or JSON).');
      console.log('Paste it below, then press Enter on an empty line:');
      const lines = [];
      while (true) {
        const line = await rl.question('');
        if (!line.trim() && lines.length > 0) break;
        lines.push(line);
        if (parseFirebaseConfigSnippet(lines.join('\n'))) break;
      }
      firebaseConfig = parseFirebaseConfigSnippet(lines.join('\n'));
      if (!firebaseConfig) throw new Error('Could not parse Firebase Web Config.');
      projectId = firebaseConfig.projectId;
      uid = (await rl.question('Firebase User UID (optional, to print exact Firestore rules): ')).trim();
      if (uid) {
        console.log('\nPaste these rules into Firestore -> Rules -> Publish:\n');
        console.log(buildUidLockedRules(uid));
      }
    }

    const oauthUrl = `https://console.cloud.google.com/apis/credentials?project=${encodeURIComponent(projectId)}`;
    const audienceUrl = `https://console.cloud.google.com/auth/audience?project=${encodeURIComponent(projectId)}`;
    console.log('\nLast Google step (Google requires browser click for OAuth Client):');
    console.log(`  1. Publish OAuth app to "In Production": ${audienceUrl}`);
    console.log(`  2. Create Credentials -> OAuth client ID -> Desktop app: ${oauthUrl}`);
    if ((await rl.question('Open these URLs in your browser now? [Y/n]: ')).trim().toLowerCase() !== 'n') {
      openUrl(audienceUrl);
      openUrl(oauthUrl);
    }

    const googleClientId = (await rl.question('\nPaste Google OAuth Client ID: ')).trim();
    const googleClientSecret = (await rl.question('Paste Google OAuth Client Secret: ')).trim();

    const token = encodeQuickSetupToken({ firebaseConfig, firebaseEmail: email, vaultName, googleClientId, googleClientSecret });

    console.log('\n============================================================');
    console.log('READY! Copy this 1-line token into Obsidian -> Settings -> TriSync');
    console.log('(Paste into the FIRST box: "Firebase Web Config / TRISYNC_SETUP token"):\n');
    console.log(token);
    console.log('\nThen enter your Firebase password, click "Sign in with Google", and click "Sign In & Sync Vault"!');
    console.log('============================================================\n');

    const defaultVault = readEnvVaultPath();
    const vaultPath = (await rl.question(`Optional: write config directly into a local Obsidian vault path [${defaultVault || 'skip'}]: `)).trim() || defaultVault;
    if (vaultPath && fs.existsSync(vaultPath)) {
      const dataPath = path.join(vaultPath, '.obsidian', 'plugins', 'obsidian-trisync', 'data.json');
      fs.mkdirSync(path.dirname(dataPath), { recursive: true });
      const existing = fs.existsSync(dataPath) ? JSON.parse(fs.readFileSync(dataPath, 'utf8')) : {};
      const merged = {
        ...existing,
        vaultName,
        firebaseConfig,
        firebaseEmail: email,
        ...(password ? { firebasePassword: password } : {}),
        googleClientId,
        googleClientSecret,
      };
      fs.writeFileSync(dataPath, JSON.stringify(merged, null, 2));
      console.log(`Wrote config directly to ${dataPath} — reload Obsidian and click "Sign in with Google"!`);
    }
  } finally {
    rl.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error('\nSetup error:', err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
