import { getPlatformProxy } from 'wrangler';
import { loadSample, seedSample } from './sample-storage.mjs';

const source = process.argv[2];
if (!source || process.argv.length !== 3) {
  console.error('Usage: npm run seed:local -- <local sample release directory>');
  process.exit(1);
}

const sample = await loadSample(source);
const platform = await getPlatformProxy({ remoteBindings: false });
try {
  await seedSample(platform.env.TERRAIN, sample);
  console.log(`Local R2 release ${sample.manifest.release} is ready with ${sample.files.length} tiles.`);
  console.log(`Start with npm run dev -- --var DATASET_RELEASE:${sample.manifest.release}`);
} finally {
  await platform.dispose();
}
