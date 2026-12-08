import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const expectedGlobal = 'glo30-mapterhorn-v1';
const expectedGlobalTileCount = 26_475;
const manifestPrefix = '/r2/buckets/elevation-at/objects';
const workerPrefix = '/workers/scripts/elevation';
const { WORKERS_CI, WORKERS_CI_BRANCH, CLOUDFLARE_API_TOKEN: token } = process.env;

class VerificationError extends Error {}

function check(condition, message) {
  if (!condition) throw new VerificationError(message);
}

async function getJson(account, path, label) {
  try {
    const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}${path}`, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      redirect: 'error', signal: AbortSignal.timeout(15_000),
    });
    if (response.status !== 200) {
      const status = response.status;
      await response.body?.cancel().catch(() => {});
      throw new VerificationError(`${label} returned HTTP ${status}.`);
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      check(size <= 1_000_000, `${label} exceeded the response size limit.`);
      chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks, size).toString('utf8'));
  } catch (error) {
    if (error instanceof VerificationError) throw error;
    throw new VerificationError(`${label} did not return verifiable JSON.`);
  }
}

function sameSources(candidate, expected) {
  return Array.isArray(candidate) && candidate.length === expected.length
    && new Set(candidate).size === expected.length && expected.every((id) => candidate.includes(id));
}

function positiveInteger(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function checkTraffic(payload, version) {
  const versions = payload?.result?.deployments?.[0]?.versions;
  check(payload?.success === true && versions?.length === 1
    && versions[0]?.version_id === version && versions[0]?.percentage === 100,
    'The expected Worker version is not serving 100% of production traffic.');
}

async function verifyFallback(account) {
  const response = await fetch('https://elevation.shiftbloom.studio/api/elevation?lat=51.045&lon=-114.057', {
    headers: { Accept: 'application/json', 'Cache-Control': 'no-cache' },
    redirect: 'error', signal: AbortSignal.timeout(15_000),
  });
  const challenge = response.status === 403 && response.headers.get('cf-mitigated') === 'challenge';
  if (!challenge) {
    check(response.ok, `The production fallback lookup returned HTTP ${response.status}.`);
    const value = await response.json();
    check(value?.dataset === 'glo30' && value.release === expectedGlobal && value.resolution === 30
      && value.verticalDatum === 'EPSG:3855' && Number.isFinite(value.elevation)
      && Math.abs(value.elevation - 1050.22) <= 0.02, 'The production response did not use the verified GLO-30 cell.');
    console.log(`Verified the public GLO-30 fallback at Calgary: ${value.elevation} m.`);
    return;
  }
  await response.body?.cancel();
  console.log('The public endpoint presented a Cloudflare challenge. Running the released Worker against private R2.');
  const env = Object.fromEntries(
    ['PATH', 'HOME', 'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LC_ALL', 'SSL_CERT_FILE', 'SSL_CERT_DIR']
      .filter((name) => process.env[name] !== undefined).map((name) => [name, process.env[name]]),
  );
  const directory = await mkdtemp(join(tmpdir(), 'elevation-post-deploy-'));
  const python = join(directory, 'bin', 'python');
  try {
    execFileSync('python3', ['-m', 'venv', directory], { env, stdio: 'inherit', timeout: 60_000 });
    execFileSync(python, ['-m', 'pip', 'install', '--disable-pip-version-check', '--no-input', '--quiet',
      '-r', 'scripts/data/requirements.txt'], { env, stdio: 'inherit', timeout: 120_000 });
    execFileSync(python, ['scripts/data/verify_workers_fallback.py'], {
      env: { ...env, CF_ACCOUNT_ID: account, R2_BUCKET_EDIT_API_KEY: process.env.R2_BUCKET_EDIT_API_KEY ?? token },
      stdio: 'inherit', timeout: 180_000,
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function main() {
  const version = process.argv[2] ?? process.env.EXPECTED_WORKER_VERSION;
  check(WORKERS_CI === '1' && WORKERS_CI_BRANCH === 'codex/verify-regional-rollout',
    'Run this verifier in an isolated Workers Builds preview.');
  check(/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(version ?? ''),
    'Pass the exact Worker UUID from the production deployment log.');
  const config = JSON.parse(await readFile('wrangler.jsonc', 'utf8'));
  const plan = JSON.parse(await readFile('scripts/data/workers-regional-release.json', 'utf8'));
  const expectedBindings = config.vars;
  const expectedRegional = expectedBindings.MAPTERHORN_DATASET_RELEASE;
  const expectedSourceCount = Number(process.argv[3]);
  check(/^mapterhorn-regional-v[0-9]+$/.test(expectedRegional) && expectedBindings.GLOBAL_DATASET_RELEASE === expectedGlobal
    && Object.keys(expectedBindings).length === 6 && positiveInteger(expectedSourceCount),
    'Production rollout bindings or expected source count are missing.');
  const sources = typeof plan.sources === 'string' ? plan.sources.split(',') : [];
  const nativeSources = typeof plan.nativeSources === 'string' ? plan.nativeSources.split(',') : [];
  check(plan.release === expectedRegional && sources.length === expectedSourceCount
    && new Set(sources).size === expectedSourceCount && sources.every((id) => /^[a-z0-9]+$/.test(id)),
    'The checked-out rollout plan must identify the expected distinct source IDs.');
  const account = process.env.CLOUDFLARE_ACCOUNT_ID ?? config.account_id;
  check(config.name === 'elevation' && /^[a-f0-9]{32}$/.test(account ?? '')
    && account === config.account_id && token, 'Workers Builds is missing the configured Cloudflare credentials.');
  const [traffic, workerVersion, regional, global] = await Promise.all([
    getJson(account, `${workerPrefix}/deployments`, 'Production deployment list'),
    getJson(account, `${workerPrefix}/versions/${version}`, 'Production Worker version'),
    getJson(account, `${manifestPrefix}/${expectedRegional}/manifest.json`, 'Private R2 regional manifest'),
    getJson(account, `${manifestPrefix}/${expectedGlobal}/manifest.json`, 'Private R2 GLO-30 manifest'),
  ]);
  checkTraffic(traffic, version);
  const bindings = workerVersion?.result?.resources?.bindings;
  check(workerVersion?.success === true && workerVersion.result?.id === version && Array.isArray(bindings),
    'Missing bindings for the exact production Worker version.');
  for (const [name, expected] of Object.entries(expectedBindings)) {
    const matches = bindings.filter((binding) => binding?.name === name);
    check(matches.length === 1 && matches[0].type === 'plain_text' && matches[0].text === expected,
      `Production Worker binding ${name} differs from the rollout target.`);
  }
  check(regional?.schema === 1 && regional.dataset === 'mapterhorn-regional' && regional.scope === 'regional'
    && regional.release === expectedRegional && sameSources(regional.sourceIds, sources)
    && sameSources(regional.layers?.map?.((layer) => layer?.id), sources)
    && sameSources(regional.layers?.filter((layer) => layer?.nativeArchive).map((layer) => layer.id), nativeSources)
    && [regional.tileCount, regional.packedBytes, regional.indexCount].every(positiveInteger),
    'The private R2 regional manifest differs from the expected source inventory.');
  check(global?.schema === 1 && global.dataset === 'glo30' && global.scope === 'global'
    && global.release === expectedGlobal && global.verticalDatum === 'EPSG:3855'
    && global.sourceArchiveMd5 === '133453b85b63c4a04538d77956c314d3'
    && global.tileCount === expectedGlobalTileCount && positiveInteger(global.packedBytes)
    && typeof global.coverage === 'string' && Buffer.from(global.coverage, 'base64').length === 8_100,
    'The private R2 GLO-30 fallback manifest differs from the verified global inventory.');
  await verifyFallback(account);
  checkTraffic(await getJson(account, `${workerPrefix}/deployments`, 'Production deployment recheck'), version);
  console.log(`Production Worker ${version} serves 100% of traffic with all six expected raster bindings.`);
  console.log(`Private R2 ${expectedRegional} has ${sources.length} expected sources. ${expectedGlobal} has ${global.tileCount} packed degrees.`);
}

try {
  await main();
} catch (error) {
  console.error(error instanceof VerificationError ? error.message : 'Local verification setup could not be read.');
  process.exitCode = 1;
}
