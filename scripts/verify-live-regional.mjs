import { readFile } from 'node:fs/promises';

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
    && [regional.tileCount, regional.packedBytes, regional.indexCount].every(positiveInteger),
    'The private R2 regional manifest differs from the expected source inventory.');
  check(global?.schema === 1 && global.dataset === 'glo30' && global.scope === 'global'
    && global.release === expectedGlobal && global.verticalDatum === 'EPSG:3855'
    && global.sourceArchiveMd5 === '133453b85b63c4a04538d77956c314d3'
    && global.tileCount === expectedGlobalTileCount && positiveInteger(global.packedBytes)
    && typeof global.coverage === 'string' && Buffer.from(global.coverage, 'base64').length === 8_100,
    'The private R2 GLO-30 fallback manifest differs from the verified global inventory.');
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
