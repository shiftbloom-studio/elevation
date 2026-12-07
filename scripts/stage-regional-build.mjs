import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

async function stage() {
  const { WORKERS_CI, WORKERS_CI_BRANCH, CLOUDFLARE_API_TOKEN, R2_BUCKET_EDIT_API_KEY } = process.env;
  if (WORKERS_CI !== '1') return;
  if (WORKERS_CI_BRANCH !== 'codex/import-r2-si') {
    throw new Error('Slovenian terrain staging requires its dedicated Workers Builds preview.');
  }
  const task = JSON.parse(await readFile('scripts/data/stage-regional-build.json', 'utf8'));
  if (task.source !== 'si') throw new Error('This Workers Builds preview stages only Slovenian terrain.');
  const config = JSON.parse(await readFile('wrangler.jsonc', 'utf8'));
  const account = process.env.CLOUDFLARE_ACCOUNT_ID ?? config.account_id;
  const token = R2_BUCKET_EDIT_API_KEY ?? CLOUDFLARE_API_TOKEN;
  if (config.name !== 'elevation' || account !== config.account_id || !/^[a-f0-9]{32}$/.test(account ?? '') || !token) {
    throw new Error('Workers Builds is missing the configured Cloudflare R2 credentials.');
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
    execFileSync(python, ['-u', 'scripts/data/stage_regional_build.py'], {
      env: { ...systemEnv, CF_ACCOUNT_ID: account, R2_BUCKET_EDIT_API_KEY: token },
      stdio: 'inherit',
      timeout: 14 * 60_000,
    });
  } finally {
    await rm(venv, { recursive: true, force: true });
  }
}

try {
  await stage();
} catch (error) {
  console.error(error.code === 'ETIMEDOUT'
    ? 'Regional import reached the preview time budget. Verified R2 checkpoints are ready for a smaller follow-up build.'
    : Number.isSafeInteger(error.status) ? 'Regional staging exited with an error.' : error.message);
  process.exitCode = 1;
}
