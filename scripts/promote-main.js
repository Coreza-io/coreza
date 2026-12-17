// Maintainer-only release utility. No third-party dependencies.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';

const flags = process.argv.slice(2);
const excluded = ['.agents/skills', 'scripts/promote-main.js'];
const run = (cwd, ...args) => execFileSync('git', args, {
  cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'],
}).trim();

async function main() {
  if (flags.includes('--help')) {
    console.log('npm run promote:main -- [--dry-run | --yes]');
    return;
  }
  if (flags.some(flag => !['--dry-run', '--yes'].includes(flag))) {
    throw new Error('Unknown option. Use --help.');
  }
  const root = run(process.cwd(), 'rev-parse', '--show-toplevel');
  if (run(root, 'status', '--porcelain')) throw new Error('Working tree must be clean.');
  run(root, 'fetch', 'origin', '+refs/heads/dev:refs/remotes/origin/dev', '+refs/heads/main:refs/remotes/origin/main');
  const dev = run(root, 'rev-parse', 'origin/dev');
  const mainSha = run(root, 'rev-parse', 'origin/main');
  const parent = mkdtempSync(join(tmpdir(), 'coreza-promote-'));
  const work = join(parent, 'release');
  let added = false;
  try {
    run(root, 'worktree', 'add', '--detach', work, dev);
    added = true;
    run(work, 'rm', '-r', '--ignore-unmatch', '--', ...excluded);
    const pkgPath = join(work, 'package.json');
    const original = readFileSync(pkgPath, 'utf8');
    const pkg = JSON.parse(original);
    if (Object.hasOwn(pkg.scripts ?? {}, 'promote:main')) {
      // Remove only our dedicated script line, preserving unrelated formatting.
      const updated = original.replace(/^([ \t]*)"promote:main": "node scripts\/promote-main\.js",\r?\n/m, '');
      delete pkg.scripts['promote:main'];
      if (JSON.stringify(JSON.parse(updated)) !== JSON.stringify(pkg)) {
        throw new Error('Unexpected package.json format; refusing to promote.');
      }
      writeFileSync(pkgPath, updated);
      run(work, 'add', '--', 'package.json');
    }
    const changes = run(work, 'diff', '--cached', '--name-only', '--no-renames').split('\n').filter(Boolean);
    if (changes.some(path => path !== 'package.json' && !excluded.some(p => path === p || path.startsWith(p + '/')))) {
      throw new Error('Unexpected release exclusions.');
    }
    if (changes.length) run(work, 'commit', '-m', 'Exclude development-only release tooling');
    const release = run(work, 'rev-parse', 'HEAD');
    if (run(work, 'ls-tree', '-r', '--name-only', release, '--', ...excluded)) {
      throw new Error('Development-only files remain in release.');
    }
    console.log('Excluded from dev:\n' + run(work, 'diff', '--name-status', dev, release));
    console.log('Changes to main:\n' + run(work, 'diff', '--stat', mainSha, release));
    console.log('Current main: ' + mainSha + '\nSource dev: ' + dev);
    if (flags.includes('--dry-run')) return;
    console.log('WARNING: This replaces remote main, including main-only changes. Skills remain in Git history. Application tests are not run by this utility.');
    if (!flags.includes('--yes')) {
      if (!process.stdin.isTTY) throw new Error('Interactive terminal required; use --yes explicitly.');
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      try {
        if ((await rl.question('Type PROMOTE to replace main: ')) !== 'PROMOTE') return;
      } finally { rl.close(); }
    }
    run(work, 'push', '--force-with-lease=refs/heads/main:' + mainSha, 'origin', release + ':refs/heads/main');
    console.log('Main promoted successfully.');
  } finally {
    if (added) run(root, 'worktree', 'remove', '--force', work);
    rmSync(parent, { recursive: true, force: true });
  }
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
