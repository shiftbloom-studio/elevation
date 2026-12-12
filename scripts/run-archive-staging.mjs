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
assert.equal(job.action, 'fill');
assert.ok(Number.isInteger(job.first) && Number.isInteger(job.last));
const base = Object.fromEntries(['PATH', 'HOME', 'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LC_ALL', 'SSL_CERT_FILE', 'SSL_CERT_DIR']
  .filter(key => process.env[key] !== undefined).map(key => [key, process.env[key]]));
const directory = mkdtempSync(join(tmpdir(), 'elevation-archive-'));
const python = join(directory, 'bin', 'python');
try {
  execFileSync('python3', ['-m', 'venv', directory], { stdio: 'inherit', env: base });
  execFileSync(python, ['-m', 'pip', 'install', '--disable-pip-version-check', '--quiet', '-r',
    'scripts/data/requirements.txt'], { stdio: 'inherit', env: base });
  execFileSync(python, ['-u', 'scripts/data/fill_regional_archive_parts.py', job.source, String(job.first), String(job.last)], {
    stdio: 'inherit', env: { ...base, CF_ACCOUNT_ID: config.account_id,
      R2_BUCKET_EDIT_API_KEY: process.env.R2_BUCKET_EDIT_API_KEY ?? process.env.CLOUDFLARE_API_TOKEN },
  });
} finally {
  rmSync(directory, { recursive: true, force: true });
}
