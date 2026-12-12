import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { WORKERS_CI, WORKERS_CI_BRANCH, CLOUDFLARE_API_TOKEN, R2_BUCKET_EDIT_API_KEY } = process.env;
assert.equal(WORKERS_CI, '1');
assert.equal(WORKERS_CI_BRANCH, 'codex/audit-regional-rotating-live-identifiers');
const config = JSON.parse(readFileSync('wrangler.jsonc', 'utf8'));
const env = Object.fromEntries(
  ['PATH', 'HOME', 'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LC_ALL', 'SSL_CERT_FILE', 'SSL_CERT_DIR']
    .filter((key) => process.env[key] !== undefined).map((key) => [key, process.env[key]]),
);
const directory = mkdtempSync(join(tmpdir(), 'elevation-inventory-'));
try {
  const python = join(directory, 'bin', 'python');
  execFileSync('python3', ['-m', 'venv', directory], { stdio: 'inherit', env });
  execFileSync(python, ['-m', 'pip', 'install', '--disable-pip-version-check', '--quiet', '-r',
    'scripts/data/requirements.txt'], { stdio: 'inherit', env });
  execFileSync(python, ['-u', 'scripts/data/audit_checkpoint_generations.py'], {
    env: { ...env, CF_ACCOUNT_ID: config.account_id, R2_BUCKET_EDIT_API_KEY: R2_BUCKET_EDIT_API_KEY ?? CLOUDFLARE_API_TOKEN },
    stdio: 'inherit',
  });
} finally {
  rmSync(directory, { recursive: true, force: true });
}
