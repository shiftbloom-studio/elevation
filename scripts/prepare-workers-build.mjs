import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const regionalBinding = 'MAPTERHORN_DATASET_RELEASE';
const retainedBindings = [
  'DATASET_RELEASE', 'GLOBAL_DATASET_RELEASE', 'US_DATASET_RELEASE',
  'DE_DATASET_RELEASE', 'IS_DATASET_RELEASE',
];

async function workerDetails(account, token, endpoint) {
  const url = `https://api.cloudflare.com/client/v4/accounts/${account}/workers/scripts/elevation/${endpoint}`;
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
    redirect: 'error', signal: AbortSignal.timeout(15_000),
  });
  assert.equal(response.status, 200, `Could not read elevation Worker ${endpoint}.`);
  const { success, result } = await response.json();
  assert.ok(success === true, `Cloudflare did not return elevation Worker ${endpoint}.`);
  return result;
}

async function checkActiveBindings(account, token, desired, plan) {
  const [{ bindings }, { deployments }] = await Promise.all([
    workerDetails(account, token, 'settings'),
    workerDetails(account, token, 'deployments'),
  ]);
  assert.ok(Array.isArray(bindings), 'Missing active Worker bindings.');
  const versions = deployments?.[0]?.versions;
  assert.ok(versions?.length === 1 && versions[0].percentage === 100, 'The Worker must serve all traffic from one version.');
  const active = new Map(bindings.filter(({ type }) => type === 'plain_text').map(({ name, text }) => [name, text]));
  for (const binding of retainedBindings) {
    assert.ok(typeof desired[binding] === 'string' && active.get(binding) === desired[binding],
      `The configured ${binding} differs from production.`);
  }
  const regional = active.get(regionalBinding);
  assert.ok(regional === plan.previousRelease || regional === desired[regionalBinding],
    'The active regional release differs from the planned rollout baseline.');
  if (regional === plan.previousRelease) {
    assert.equal(versions[0].version_id, plan.previousVersion, 'The active Worker version differs from the verified rollout baseline.');
  }
  console.log(`Verified ${regional} and ${desired.GLOBAL_DATASET_RELEASE} on Worker version ${versions[0].version_id} at 100% of traffic.`);
  return regional;
}

async function prepare() {
  const { WORKERS_CI, WORKERS_CI_BRANCH, CLOUDFLARE_API_TOKEN, R2_BUCKET_EDIT_API_KEY } = process.env;
  if (WORKERS_CI !== '1') return;
  assert.ok(WORKERS_CI_BRANCH, 'Workers Builds did not report the Git branch.');
  if (WORKERS_CI_BRANCH !== 'main') return;

  const config = JSON.parse(await readFile('wrangler.jsonc', 'utf8'));
  const plan = JSON.parse(await readFile('scripts/data/workers-regional-release.json', 'utf8'));
  const account = process.env.CLOUDFLARE_ACCOUNT_ID ?? config.account_id;
  assert.ok(/^[a-f0-9]{32}$/.test(account ?? '') && account === config.account_id && CLOUDFLARE_API_TOKEN,
    'Workers Builds is missing credentials for the configured Cloudflare account.');
  assert.ok(config.name === 'elevation' && config.vars.GLOBAL_DATASET_RELEASE === 'glo30-mapterhorn-v1',
    'The deployment must bind the GLO-30 fallback.');
  assert.ok(/^mapterhorn-regional-[a-z0-9][a-z0-9-]{0,42}$/.test(plan.previousRelease), 'Missing previous regional release.');
  assert.ok(/^[a-f0-9-]{36}$/.test(plan.previousVersion), 'Missing verified prior Worker version.');
  const activeRelease = await checkActiveBindings(account, CLOUDFLARE_API_TOKEN, config.vars, plan);

  const systemEnv = Object.fromEntries([
    'PATH', 'HOME', 'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LC_ALL', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
  ].filter((name) => process.env[name] !== undefined).map((name) => [name, process.env[name]]));
  const r2Env = {
    ...systemEnv,
    CF_ACCOUNT_ID: account,
    R2_BUCKET_EDIT_API_KEY: R2_BUCKET_EDIT_API_KEY ?? CLOUDFLARE_API_TOKEN,
  };
  const venv = await mkdtemp(join(tmpdir(), 'elevation-workers-builds-'));
  const python = join(venv, 'bin', 'python');
  try {
    execFileSync('python3', ['-m', 'venv', venv], { env: systemEnv, stdio: 'inherit' });
    execFileSync(python, ['-m', 'pip', 'install', '--disable-pip-version-check', '--no-input', '--quiet',
      '-r', 'scripts/data/requirements.txt'], { env: systemEnv, stdio: 'inherit' });
    execFileSync(python, ['scripts/data/import_glo30.py', 'verify'], { env: r2Env, stdio: 'inherit' });
    execFileSync(python, ['scripts/data/prepare_workers_rollout.py', '--previous-release', activeRelease],
      { env: r2Env, stdio: 'inherit' });
    await checkActiveBindings(account, CLOUDFLARE_API_TOKEN, config.vars, plan);
  } finally {
    await rm(venv, { recursive: true, force: true });
  }
}

try {
  await prepare();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
