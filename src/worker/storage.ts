import { readBytes } from '../core/bytes.ts';
import { MANIFEST_MAX_BYTES, TILE_BYTES, TILE_MAX_COMPRESSED_BYTES } from '../core/terrain.ts';
import type { TerrainStorage, TileRange } from '../core/terrain.ts';

const terrainRangeLimit = 64 * 1024;

async function decodeTile(bytes: Uint8Array<ArrayBuffer>): Promise<DataView> {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
  const decoded = await readBytes(stream, TILE_BYTES);
  if (decoded.byteLength !== TILE_BYTES) throw new Error('Invalid terrain tile payload');
  return new DataView(decoded.buffer);
}

export class R2TerrainStorage implements TerrainStorage {
  private readonly bucket: R2Bucket;
  private readonly origin: string;
  private readonly context: ExecutionContext;

  constructor(bucket: R2Bucket, origin: string, context: ExecutionContext) {
    this.bucket = bucket;
    this.origin = origin;
    this.context = context;
  }

  async readManifest(release: string): Promise<unknown> {
    return this.readJson(`${release}/manifest.json`);
  }

  async readIndex(key: string): Promise<unknown> {
    return this.readJson(key);
  }

  private async readJson(key: string): Promise<unknown> {
    const object = await this.bucket.get(key);
    if (!object || object.size > MANIFEST_MAX_BYTES) {
      await object?.body.cancel();
      throw new Error('Terrain manifest or index unavailable');
    }
    const bytes = await readBytes(object.body, MANIFEST_MAX_BYTES);
    return JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes));
  }

  async readHeader(key: string, length: number): Promise<{ header: DataView; size: number }> {
    const { data: header, size } = await this.readRawRange(key, { offset: 0, length });
    if (header.byteLength !== Math.min(length, size)) throw new Error('Invalid terrain header length');
    return { header, size };
  }

  async readRange(key: string, range: TileRange): Promise<DataView> {
    if (!Number.isSafeInteger(range.offset) || range.offset < 0 ||
        !Number.isSafeInteger(range.length) || range.length < 1 || range.length > terrainRangeLimit) {
      throw new Error('Invalid terrain range request');
    }
    const { data } = await this.readRawRange(key, range);
    if (data.byteLength !== range.length) throw new Error('Invalid terrain range length');
    return data;
  }

  private async readRawRange(key: string, range: TileRange) {
    const object = await this.bucket.get(key, { range });
    if (!object) throw new Error('Expected terrain range unavailable');
    const bytes = await readBytes(object.body, range.length);
    return { data: new DataView(bytes.buffer), size: object.size };
  }

  async readTile(key: string, range?: TileRange): Promise<DataView> {
    const suffix = range ? `/range/${range.offset}-${range.length}` : '';
    const cacheKey = new Request(`${this.origin}/__terrain_cache/${key}${suffix}`);
    let cache: Cache | undefined;
    try {
      cache = await caches.open('elevation-terrain-v1');
      const cached = await cache.match(cacheKey);
      if (cached) return await decodeTile(await readBytes(cached.body, TILE_MAX_COMPRESSED_BYTES));
    } catch {
      // The private bucket is authoritative even when edge cache is unavailable.
    }

    const object = range ? await this.bucket.get(key, { range }) : await this.bucket.get(key);
    if (!object || (range ? range.offset + range.length > object.size : object.size > TILE_MAX_COMPRESSED_BYTES)) {
      await object?.body.cancel();
      throw new Error('Expected terrain tile unavailable');
    }
    const bytes = await readBytes(object.body, range?.length ?? TILE_MAX_COMPRESSED_BYTES);
    if (range && bytes.byteLength !== range.length) throw new Error('Invalid terrain block length');
    const tile = await decodeTile(bytes);
    if (cache) {
      const cacheResponse = new Response(bytes, {
        headers: { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'public, max-age=604800, immutable' },
      });
      this.context.waitUntil(cache.put(cacheKey, cacheResponse).catch(() => undefined));
    }
    return tile;
  }
}
