import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

async function stage() {
  const { WORKERS_CI, WORKERS_CI_BRANCH, CLOUDFLARE_API_TOKEN, R2_BUCKET_EDIT_API_KEY } = process.env;
  const preview = /^codex\/import-r2-frrgealti5guiana-([a-d])$/.exec(WORKERS_CI_BRANCH ?? '');
  if (WORKERS_CI !== '1' || !preview) throw new Error('French Guiana staging requires the authorized Workers Builds preview branch.');
  const config = JSON.parse(await readFile('wrangler.jsonc', 'utf8'));
  const account = process.env.CLOUDFLARE_ACCOUNT_ID ?? config.account_id;
  const token = R2_BUCKET_EDIT_API_KEY ?? CLOUDFLARE_API_TOKEN;
  if (config.name !== 'elevation' || account !== config.account_id || !/^[a-f0-9]{32}$/.test(account ?? '') || !token) {
    throw new Error('Workers Builds is missing credentials for the configured R2 account.');
  }
  const systemEnv = Object.fromEntries([
    'PATH', 'HOME', 'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LC_ALL', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
  ].filter((name) => process.env[name] !== undefined).map((name) => [name, process.env[name]]));
  const venv = await mkdtemp(join(tmpdir(), 'elevation-stage-regional-'));
  const python = join(venv, 'bin', 'python');
  try {
    execFileSync('python3', ['-m', 'venv', venv], { env: systemEnv, stdio: 'inherit', timeout: 60_000 });
    execFileSync(python, ['-m', 'pip', 'install', '--disable-pip-version-check', '--no-input', '--quiet',
      '-r', 'scripts/data/requirements.txt'], { env: systemEnv, stdio: 'inherit', timeout: 120_000 });
    execFileSync(python, ['-u', 'scripts/data/stage_regional_shard.py', '--source', 'frrgealti5guiana', '--part', preview[1]], {
      env: {
        ...systemEnv, WORKERS_CI, WORKERS_CI_BRANCH, CF_ACCOUNT_ID: account, R2_BUCKET_EDIT_API_KEY: token,
      },
      stdio: 'inherit', timeout: 14 * 60_000,
    });
  } finally {
    await rm(venv, { recursive: true, force: true });
  }
}

try {
  await stage();
} catch (error) {
  console.error(error.code === 'ETIMEDOUT'
    ? 'French Guiana staging exceeded this build’s time budget. Completed R2 checkpoints can be resumed.'
    : Number.isSafeInteger(error.status) ? 'French Guiana staging exited with an error.' : error.message);
  process.exitCode = 1;
}
