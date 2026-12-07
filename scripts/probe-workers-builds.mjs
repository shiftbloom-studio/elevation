const { CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_API_TOKEN: token } = process.env;
const key = 'mh-aatw-1785de52c6cc/source.json';
const names = new Set([
  'DATASET_RELEASE', 'GLOBAL_DATASET_RELEASE', 'US_DATASET_RELEASE',
  'DE_DATASET_RELEASE', 'IS_DATASET_RELEASE', 'MAPTERHORN_DATASET_RELEASE',
]);
const releases = /^[a-z0-9][a-z0-9-]{0,62}$/;
const validAccount = /^[a-f0-9]{32}$/i.test(account ?? '');

async function get(path, summarize) {
  try {
    const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}${path}`, {
      headers: { Authorization: `Bearer ${token}` },
      redirect: 'error', signal: AbortSignal.timeout(15_000),
    });
    let body;
    if (response.body) {
      const reader = response.body.getReader();
      const parts = [];
      let bytes = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > 1_000_000) {
          await reader.cancel();
          return { status: response.status, body: 'too-large' };
        }
        parts.push(value);
      }
      try { body = JSON.parse(Buffer.concat(parts, bytes).toString('utf8')); } catch {}
    }
    if (!response.ok) {
      const errorCodes = Array.isArray(body?.errors)
        ? body.errors.map(({ code }) => code).filter(Number.isSafeInteger) : [];
      return { status: response.status, errorCodes };
    }
    return { status: response.status, ...summarize(body) };
  } catch (error) {
    return { requestFailed: true, timedOut: error?.name === 'TimeoutError' };
  }
}

if (validAccount && token) {
  const [settings, privateR2] = await Promise.all([
    get('/workers/scripts/elevation/settings', (body) => {
      if (body?.success !== true || !Array.isArray(body.result?.bindings)) return { settingsReadable: false };
      const releaseBindings = Object.fromEntries(body.result.bindings
        .filter(({ type, name, text }) => type === 'plain_text' && names.has(name) && typeof text === 'string' && releases.test(text))
        .map(({ name, text }) => [name, text]));
      return { settingsReadable: true, releaseBindings };
    }),
    get(`/r2/buckets/elevation-at/objects/${key}`, (body) => ({
      descriptorReadable: body?.schema === 1 && body?.layer?.id === 'aatw'
        && body?.layer?.rasterRelease === 'mh-aatw-1785de52c6cc',
    })),
  ]);
  console.log(JSON.stringify({ settings, privateR2 }));
} else {
  console.log(JSON.stringify({ validAccountPresent: validAccount, deployTokenPresent: Boolean(token) }));
}
