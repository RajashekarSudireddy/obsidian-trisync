#!/usr/bin/env node
/**
 * One-command release script for TriSync (obsidian-trisync).
 *
 * Usage:
 *   npm run release -- patch
 *   npm run release -- minor
 *   npm run release -- major
 *   npm run release -- 1.0.2
 *   npm run release -- patch --dry-run
 *   npm run release -- patch --no-push
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

function run(cmd, args, options = {}) {
  return execFileSync(cmd, args, {
    cwd: repoRoot,
    stdio: options.capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    encoding: 'utf8',
  });
}

function runNpm(args) {
  const npmCli = process.env.npm_execpath;
  if (npmCli && fs.existsSync(npmCli)) {
    return run(process.execPath, [npmCli, ...args]);
  }
  return run(process.platform === 'win32' ? 'npm.cmd' : 'npm', args);
}

function readJson(relPath) {
  return JSON.parse(fs.readFileSync(path.join(repoRoot, relPath), 'utf8'));
}

function writeJson(relPath, obj) {
  fs.writeFileSync(path.join(repoRoot, relPath), JSON.stringify(obj, null, 2) + '\n', 'utf8');
}

function parseSemver(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version.trim());
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function computeNextVersion(current, bumpArg) {
  const parsed = parseSemver(current);
  if (!parsed) {
    throw new Error(`Current version "${current}" is not valid semver (X.Y.Z).`);
  }
  const [major, minor, patch] = parsed;
  if (bumpArg === 'patch') return `${major}.${minor}.${patch + 1}`;
  if (bumpArg === 'minor') return `${major}.${minor + 1}.0`;
  if (bumpArg === 'major') return `${major + 1}.0.0`;
  if (parseSemver(bumpArg)) return bumpArg.trim();
  throw new Error(
    `Invalid version argument "${bumpArg}". Expected patch, minor, major, or X.Y.Z.`
  );
}

const rawArgs = process.argv.slice(2);
const flags = new Set(rawArgs.filter((a) => a.startsWith('--')));
const positional = rawArgs.filter((a) => !a.startsWith('--'));
const bumpArg = positional[0];
const dryRun = flags.has('--dry-run');
const noPush = flags.has('--no-push');

if (!bumpArg || flags.has('--help') || flags.has('-h')) {
  console.log('Usage: npm run release -- <patch|minor|major|X.Y.Z> [--dry-run] [--no-push]');
  process.exit(bumpArg ? 0 : 1);
}

const manifest = readJson('manifest.json');
const pkg = readJson('package.json');
const pkgLock = readJson('package-lock.json');
const versions = readJson('versions.json');

const currentVersion = manifest.version;
const nextVersion = computeNextVersion(currentVersion, bumpArg);

if (nextVersion === currentVersion) {
  console.error(`Error: Target version ${nextVersion} matches current version.`);
  process.exit(1);
}

// 1. Refuse dirty git working tree (prevents accidentally releasing half-finished files)
const statusOut = run('git', ['status', '--porcelain'], { capture: true }).trim();
if (statusOut.length > 0 && !dryRun) {
  console.error('Error: Git working tree is not clean. Commit or stash changes first:\n' + statusOut);
  process.exit(1);
}

// 2. Refuse duplicate tag
const existingTags = run('git', ['tag', '-l', nextVersion], { capture: true }).trim();
if (existingTags === nextVersion) {
  console.error(`Error: Git tag "${nextVersion}" already exists.`);
  process.exit(1);
}

const branch = run('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { capture: true }).trim();
console.log(
  `TriSync release: ${currentVersion} -> ${nextVersion} (branch: ${branch}${dryRun ? ', DRY RUN' : ''})`
);

// 3. Run full verification gates BEFORE bumping anything
console.log('\n[1/4] Running typecheck, tests, and production build...');
runNpm(['run', 'typecheck']);
runNpm(['test']);
runNpm(['run', 'build']);

if (dryRun) {
  console.log('\n[DRY RUN] Verification passed. Would have:');
  console.log(`  - Bumped manifest.json, package.json, package-lock.json, versions.json -> ${nextVersion}`);
  console.log(`  - Committed "Release v${nextVersion}" and tagged "${nextVersion}"`);
  if (!noPush) {
    console.log(`  - Pushed branch "${branch}" and tag "${nextVersion}" to origin (triggers BRAT GitHub Release)`);
  }
  process.exit(0);
}

// 4. Bump all 4 version files atomically
console.log(`\n[2/4] Updating version metadata to ${nextVersion}...`);
manifest.version = nextVersion;
pkg.version = nextVersion;
pkgLock.version = nextVersion;
if (pkgLock.packages && pkgLock.packages['']) {
  pkgLock.packages[''].version = nextVersion;
}
versions[nextVersion] = manifest.minAppVersion;

writeJson('manifest.json', manifest);
writeJson('package.json', pkg);
writeJson('package-lock.json', pkgLock);
writeJson('versions.json', versions);

// 5. Commit and tag
console.log(`\n[3/4] Creating release commit & tag ${nextVersion}...`);
run('git', ['add', 'manifest.json', 'package.json', 'package-lock.json', 'versions.json']);
run('git', ['commit', '-m', `Release v${nextVersion}`]);
run('git', ['tag', nextVersion]);

// 6. Push branch + tag to trigger GitHub Release workflow (consumed by BRAT)
if (noPush) {
  console.log(`\n[4/4] Skipped push (--no-push). Push manually with:`);
  console.log(`  git push origin ${branch} --follow-tags`);
} else {
  console.log(`\n[4/4] Pushing ${branch} and tag ${nextVersion} to origin...`);
  run('git', ['push', 'origin', branch]);
  run('git', ['push', 'origin', nextVersion]);
  console.log(`\nDone! GitHub Actions will build & publish v${nextVersion} for BRAT.`);
}
