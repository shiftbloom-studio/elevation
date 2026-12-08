import proj4 from 'proj4';
import type { NativeArchive } from './native-raster.ts';

export const TILE_SIZE = 256;
export const TILE_BYTES = TILE_SIZE * TILE_SIZE * Float32Array.BYTES_PER_ELEMENT;
export const MANIFEST_MAX_BYTES = 1_000_000;
export const TILE_MAX_COMPRESSED_BYTES = TILE_BYTES + 1024;
export const RELEASE_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;

const auBounds = { west: 9, east: 18, south: 46, north: 49.2 };
const maxManifestCells = 5_000_000;
const cacheTiles = 96; // 24 MiB of decoded raster per isolate.
const parallelTileLoads = 4;
const project = proj4('EPSG:4326', '+proj=laea +lat_0=52 +lon_0=10 +x_0=4321000 +y_0=3210000 +ellps=GRS80 +towgs84=0,0,0 +units=m +no_defs');

export interface Location {
  latitude: number;
  longitude: number;
}

export interface DatasetMetadata {
  id: string;
  release: string;
  source: string;
  producer: string;
  resolution: number;
  verticalDatum: string;
  scope: 'global' | 'national' | 'regional' | 'sample';
  attribution: string;
  sources?: {
    id: string; producer: string; attribution: string; verticalDatum: string;
    name?: string; region?: string; license?: string;
  }[];
}

interface Manifest {
  metadata: DatasetMetadata;
  minTileX: number;
  minTileY: number;
  width: number;
  height: number;
  coverage: Uint8Array;
}

interface Cell {
  tileX: number;
  tileY: number;
  byteOffset: number;
}

export interface TerrainStorage {
  readManifest(release: string): Promise<unknown>;
  readIndex(key: string): Promise<unknown>;
  readTile(key: string, range?: TileRange): Promise<DataView>;
  readNativeTile(archive: NativeArchive, range: TileRange, nodata: number): Promise<DataView>;
  readHeader(key: string, length: number): Promise<{ header: DataView; size: number }>;
  readRange(key: string, range: TileRange): Promise<DataView>;
}

export interface TileRange {
  offset: number;
  length: number;
}

export interface TerrainSource {
  readonly resolution: number;
  metadata(storage: TerrainStorage): Promise<DatasetMetadata | null>;
  sample(locations: Location[], storage: TerrainStorage): Promise<{
    dataset: DatasetMetadata;
    elevations: (number | null)[];
    verticalDatums?: (string | undefined)[];
    provenance?: (TerrainProvenance | undefined)[];
  }>;
}

export interface TerrainProvenance {
  sourceId: string;
  horizontalCrs: string;
}

export interface TerrainSample {
  dataset: DatasetMetadata;
  elevation: number;
  verticalDatum: string;
  provenance?: TerrainProvenance;
}

export class TerrainCatalog {
  private readonly baseSources: TerrainSource[];
  private readonly additionalSources?: (storage: TerrainStorage) => Promise<TerrainSource[]>;
  private orderedSources?: TerrainSource[];

  constructor(sources: TerrainSource[], additionalSources?: (storage: TerrainStorage) => Promise<TerrainSource[]>) {
    this.baseSources = [...sources];
    this.additionalSources = additionalSources;
  }

  private async sourcesFor(storage: TerrainStorage) {
    if (this.orderedSources) return this.orderedSources;
    const additional = this.additionalSources ? await this.additionalSources(storage) : [];
    this.orderedSources = [...this.baseSources, ...additional].sort((a, b) => a.resolution - b.resolution);
    return this.orderedSources;
  }

  async metadata(storage: TerrainStorage): Promise<DatasetMetadata[]> {
    const sources = await this.sourcesFor(storage);
    const datasets = await Promise.all(sources.map((source) => source.metadata(storage)));
    return datasets.filter((dataset) => dataset !== null);
  }

  async sample(locations: Location[], storage: TerrainStorage): Promise<(TerrainSample | null)[]> {
    const sources = await this.sourcesFor(storage);
    const results: (TerrainSample | null)[] = locations.map(() => null);
    let remaining = locations.map((_, index) => index);
    for (const source of sources) {
      if (!remaining.length) break;
      const { dataset, elevations, verticalDatums, provenance } = await source.sample(remaining.map((index) => locations[index]), storage);
      remaining = remaining.filter((index, offset) => {
        const elevation = elevations[offset];
        if (elevation === null) return true;
        results[index] = { dataset, elevation, verticalDatum: verticalDatums?.[offset] ?? dataset.verticalDatum, provenance: provenance?.[offset] };
        return false;
      });
    }
    return results;
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value);
}

function parseManifest(value: unknown, release: string): Manifest {
  if (!isRecord(value) || value.schema !== 1 || value.dataset !== 'at1' || value.release !== release) {
    throw new Error('Terrain manifest identity mismatch');
  }
  const { minTileX, minTileY, width, height, scope, coverage, verticalDatum } = value;
  if (!isInteger(minTileX) || !isInteger(minTileY) || minTileX < 0 || minTileY < 0 ||
      !isInteger(width) || !isInteger(height) || width < 1 || height < 1 || width * height > maxManifestCells ||
      (scope !== 'sample' && scope !== 'national') || typeof coverage !== 'string' || typeof verticalDatum !== 'string' ||
      !/^(?:source-defined|EPSG:[1-9]\d{0,7})$/.test(verticalDatum)) {
    throw new Error('Invalid terrain manifest');
  }
  const bitmap = Uint8Array.from(atob(coverage), (character) => character.charCodeAt(0));
  if (bitmap.length !== Math.ceil(width * height / 8) || !bitmap.some((byte) => byte !== 0)) {
    throw new Error('Invalid terrain coverage');
  }
  return {
    metadata: {
      id: 'at1', release, source: 'Mapterhorn', producer: 'BEV', resolution: 1, verticalDatum, scope,
      attribution: 'https://mapterhorn.com/attribution/',
    },
    minTileX, minTileY, width, height, coverage: bitmap,
  };
}

export function cellFor(location: Location): Cell | undefined {
  const { latitude, longitude } = location;
  if (longitude < auBounds.west || longitude > auBounds.east || latitude < auBounds.south || latitude > auBounds.north) {
    return undefined;
  }
  const [easting, northing] = project.forward([longitude, latitude]);
  // Source pixel centers are whole metres. At an exact half-metre, GDAL takes the east or south cell.
  const x = Math.floor(easting + 0.5);
  const y = Math.ceil(northing - 0.5);
  const column = x % TILE_SIZE;
  const row = TILE_SIZE - 1 - y % TILE_SIZE;
  return { tileX: Math.floor(x / TILE_SIZE), tileY: Math.floor(y / TILE_SIZE), byteOffset: (row * TILE_SIZE + column) * 4 };
}

function hasTile(manifest: Manifest, cell: Cell): boolean {
  const x = cell.tileX - manifest.minTileX;
  const y = cell.tileY - manifest.minTileY;
  if (x < 0 || x >= manifest.width || y < 0 || y >= manifest.height) return false;
  const index = y * manifest.width + x;
  return (manifest.coverage[index >> 3] & (1 << (index & 7))) !== 0;
}

export class TerrainTileCache {
  private readonly tiles = new Map<string, DataView>();
  private readonly capacityBytes: number;
  private bytes = 0;

  constructor(capacity = cacheTiles) {
    this.capacityBytes = capacity * TILE_BYTES;
  }

  async get(key: string, storage: TerrainStorage, range?: TileRange): Promise<DataView> {
    const cacheKey = range ? `${key}/${range.offset}-${range.length}` : key;
    return this.getOrLoad(cacheKey, TILE_BYTES, () => storage.readTile(key, range));
  }

  async getOrLoad(cacheKey: string, expectedBytes: number, load: () => Promise<DataView>): Promise<DataView> {
    const tile = this.tiles.get(cacheKey) ?? await load();
    if (tile.byteLength !== expectedBytes) throw new Error('Unexpected terrain tile length');
    this.bytes -= this.tiles.get(cacheKey)?.byteLength ?? 0;
    this.tiles.delete(cacheKey);
    this.tiles.set(cacheKey, tile);
    this.bytes += tile.byteLength;
    for (const [oldest, previous] of this.tiles) {
      if (this.bytes <= this.capacityBytes) break;
      this.tiles.delete(oldest);
      this.bytes -= previous.byteLength;
    }
    return tile;
  }
}

export async function forEachTile<T>(groups: Map<string, T>, sample: (key: string, group: T) => Promise<void>): Promise<void> {
  const pending = groups.entries();
  await Promise.all(Array.from({ length: Math.min(groups.size, parallelTileLoads) }, async () => {
    for (const [key, group] of pending) await sample(key, group);
  }));
}

export function readCell(tile: DataView, byteOffset: number, scale = 1, offset = 0): number | null {
  const value = tile.getFloat32(byteOffset, true);
  if (Number.isNaN(value)) return null;
  const height = value * scale + offset;
  if (!Number.isFinite(height)) throw new Error('Invalid terrain sample');
  return Math.round(height * 100) / 100;
}

export class TerrainDataset implements TerrainSource {
  readonly release: string;
  readonly resolution = 1;
  private manifest?: Manifest;
  private readonly tiles = new TerrainTileCache();

  constructor(release: string) {
    if (!RELEASE_PATTERN.test(release)) throw new Error('Invalid terrain release configuration');
    this.release = release;
  }

  private async getManifest(storage: TerrainStorage): Promise<Manifest> {
    if (this.manifest) return this.manifest;
    // Keep only completed values across requests. Worker I/O belongs to the request that starts it.
    this.manifest = parseManifest(await storage.readManifest(this.release), this.release);
    return this.manifest;
  }

  async metadata(storage: TerrainStorage): Promise<DatasetMetadata> {
    return (await this.getManifest(storage)).metadata;
  }

  async sample(locations: Location[], storage: TerrainStorage): Promise<{ dataset: DatasetMetadata; elevations: (number | null)[] }> {
    const manifest = await this.getManifest(storage);
    const elevations: (number | null)[] = locations.map(() => null);
    const groups = new Map<string, { index: number; byteOffset: number }[]>();
    for (const [index, location] of locations.entries()) {
      const cell = cellFor(location);
      if (!cell || !hasTile(manifest, cell)) continue;
      const key = `${this.release}/tiles/${cell.tileX}/${cell.tileY}.f32.gz`;
      const offsets = groups.get(key) ?? [];
      offsets.push({ index, byteOffset: cell.byteOffset });
      groups.set(key, offsets);
    }

    await forEachTile(groups, async (key, offsets) => {
      const tile = await this.tiles.get(key, storage);
      for (const { index, byteOffset } of offsets) elevations[index] = readCell(tile, byteOffset);
    });
    return { dataset: manifest.metadata, elevations };
  }
}
