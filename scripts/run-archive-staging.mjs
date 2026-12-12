import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const branch = process.env.WORKERS_CI_BRANCH;
assert.equal(process.env.WORKERS_CI, '1');
assert.match(branch, /^codex\/regional-recovery-\d+$/);
const config = JSON.parse(readFileSync('wrangler.jsonc', 'utf8'));
const job = JSON.parse(readFileSync('scripts/data/archive-job.json', 'utf8'));
assert.match(job.source, /^[a-z0-9]{2,30}$/);
let command;
if (job.action === 'fill') {
  assert.ok(Number.isInteger(job.first) && Number.isInteger(job.last));
  command = ['scripts/data/fill_regional_archive_parts.py', job.source, String(job.first), String(job.last)];
} else {
  assert.equal(job.action, 'archive');
  assert.ok(Number.isInteger(job.groups) && job.groups >= 1 && job.groups <= 2500);
  command = ['scripts/data/transfer_regional_batch.py', '--source', job.source, '--workers', '8', '--groups', String(job.groups)];
  assert.ok(Number.isInteger(job.startGroup) && job.startGroup >= 0);
  assert.ok(Number.isInteger(job.throughGroup) && job.throughGroup > job.startGroup && job.throughGroup <= 2500);
  command.push('--minimum-start-group', String(job.startGroup));
  command.push('--through-group', String(job.throughGroup));
  if (job.source === 'us1db') command.push('--initialize');
  if (job.source === 'no') command.push('--mirror-first');
  if (job.final === true) command.push('--require-complete');
}
const base = Object.fromEntries(['PATH', 'HOME', 'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LC_ALL', 'SSL_CERT_FILE', 'SSL_CERT_DIR']
  .filter(key => process.env[key] !== undefined).map(key => [key, process.env[key]]));
const directory = mkdtempSync(join(tmpdir(), 'elevation-archive-'));
const python = join(directory, 'bin', 'python');
try {
  execFileSync('python3', ['-m', 'venv', directory], { stdio: 'inherit', env: base });
  execFileSync(python, ['-m', 'pip', 'install', '--disable-pip-version-check', '--quiet', '-r',
    'scripts/data/requirements.txt'], { stdio: 'inherit', env: base });
  if (job.action === 'archive' && ['us1ha', 'us1ib'].includes(job.source)) {
    try {
      const start = job.startGroup * 4 * 128 * 1024 ** 2;
      const preferred = execFileSync(python, ['scripts/data/measure_archive_origins.py', job.source, String(start)],
        { env: base, stdio: ['ignore', 'pipe', 'inherit'], encoding: 'utf8', timeout: 45_000 }).trim();
      if (preferred === 'mirror') command.push('--mirror-first');
      console.log(`Starting the pinned archive transfer with ${preferred}.`);
    } catch {
      console.log('Origin comparison incomplete. Using the primary-first transfer.');
    }
  }
  execFileSync(python, ['-u', ...command], {
    stdio: 'inherit', env: { ...base, CF_ACCOUNT_ID: config.account_id,
      R2_BUCKET_EDIT_API_KEY: process.env.R2_BUCKET_EDIT_API_KEY ?? process.env.CLOUDFLARE_API_TOKEN },
  });
} finally {
  rmSync(directory, { recursive: true, force: true });
}
