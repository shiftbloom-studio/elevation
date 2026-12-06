import {
  forEachTile, isRecord, readCell, RELEASE_PATTERN, TerrainTileCache, TILE_MAX_COMPRESSED_BYTES, TILE_SIZE,
} from './terrain.ts';
import type { DatasetMetadata, Location, TerrainSource, TerrainStorage, TileRange } from './terrain.ts';

const longitudeDegrees = 360;
const coverageBytes = longitudeDegrees * 180 / 8;
const headerReadBytes = 4096;
const fixedHeaderBytes = 48;
const headerCacheSize = 256;
const maxNativeRasterDimension = 3601;
const coordinateTolerance = 1e-7;
const pixelTolerance = 1e-8;
const halfLatitudeCell = 1 / 7200;

interface Degree {
  west: number;
  south: number;
  sharedLongitude?: boolean;
}

interface DegreeHeader {
  width: number;
  height: number;
  originWest: number;
  originNorth: number;
  xStep: number;
  yStep: number;
  columns: number;
  offsets: Uint32Array;
}

interface DegreeGroup {
  degree: Degree;
  points: { index: number; longitude: number; latitude: number; degree: Degree }[];
}

interface BlockGroup {
  key: string;
  range: TileRange;
  points: { index: number; byteOffset: number }[];
}

function parseHeader(header: DataView, size: number, degree: Degree): DegreeHeader {
  if (header.byteLength < fixedHeaderBytes || header.getUint32(0) !== 0x47333041 || header.getUint32(44, true) !== 0) {
    throw new Error('Invalid GLO-30 raster header');
  }
  const width = header.getUint16(4, true);
  const height = header.getUint16(6, true);
  const originWest = header.getFloat64(8, true);
  const originNorth = header.getFloat64(16, true);
  const xStep = header.getFloat64(24, true);
  const yStep = header.getFloat64(32, true);
  const horizontalTolerance = xStep / 2 + coordinateTolerance;
  const verticalTolerance = yStep / 2 + coordinateTolerance;
  if (width < 1 || width > maxNativeRasterDimension || height < 1 || height > maxNativeRasterDimension ||
      ![originWest, originNorth, xStep, yStep].every(Number.isFinite) || xStep <= 0 || yStep <= 0 ||
      Math.abs(originWest - degree.west) > horizontalTolerance ||
      Math.abs(originWest + width * xStep - degree.west - 1) > horizontalTolerance ||
      Math.abs(originNorth - degree.south - 1) > verticalTolerance ||
      Math.abs(originNorth - height * yStep - degree.south) > verticalTolerance) {
    throw new Error('Invalid GLO-30 raster grid');
  }

  const columns = Math.ceil(width / TILE_SIZE);
  const rows = Math.ceil(height / TILE_SIZE);
  const offsets = new Uint32Array(rows * columns + 1);
  const headerBytes = fixedHeaderBytes + offsets.byteLength;
  if (header.getUint32(40, true) !== headerBytes || header.byteLength < headerBytes) {
    throw new Error('Invalid GLO-30 block index length');
  }
  for (let index = 0; index < offsets.length; index++) {
    offsets[index] = header.getUint32(fixedHeaderBytes + index * 4, true);
    const previous = index === 0 ? headerBytes : offsets[index - 1];
    if (offsets[index] < previous || offsets[index] - previous > TILE_MAX_COMPRESSED_BYTES) {
      throw new Error('Invalid GLO-30 block range');
    }
  }
  if (offsets[0] !== headerBytes || offsets[offsets.length - 1] !== size) {
    throw new Error('Invalid GLO-30 object length');
  }
  return { width, height, originWest, originNorth, xStep, yStep, columns, offsets };
}

function degreeCandidates({ latitude, longitude }: Location): Degree[] {
  const south = Math.min(89, Math.floor(latitude));
  const west = longitude === 180 ? -180 : Math.floor(longitude);
  const alternateWest = west === -180 ? 179 : west - 1;
  const longitudeEdge = Number.isInteger(longitude);
  // Half-open Copernicus tiles end before the southern edge post. The next tile starts on that post.
  const southernEdge = south > -90 && latitude - south <= halfLatitudeCell;
  const nearestSouth = southernEdge ? south - 1 : south;
  const candidates: Degree[] = [{ south: nearestSouth, west }];
  if (longitudeEdge) candidates.push({ south: nearestSouth, west: alternateWest, sharedLongitude: true });
  if (southernEdge) {
    candidates.push({ south, west });
    if (longitudeEdge) candidates.push({ south, west: alternateWest, sharedLongitude: true });
  }
  return candidates;
}

function includesDegree(coverage: Uint8Array, { south, west }: Degree): boolean {
  const index = (south + 90) * longitudeDegrees + west + 180;
  return (coverage[index >> 3] & (1 << (index & 7))) !== 0;
}

function pixelIndex(pixel: number, size: number): number {
  // Resolve exact half-cell ties east or south despite roundoff in the affine transform.
  return Math.max(0, Math.min(size - 1, Math.floor(pixel + pixelTolerance)));
}

export class Glo30Dataset implements TerrainSource {
  readonly release: string;
  readonly resolution = 30;
  private coverage?: Uint8Array;
  private readonly headers = new Map<string, DegreeHeader>();
  private readonly tiles = new TerrainTileCache();

  constructor(release: string) {
    if (!RELEASE_PATTERN.test(release)) throw new Error('Invalid GLO-30 release configuration');
    this.release = release;
  }

  private async getCoverage(storage: TerrainStorage): Promise<Uint8Array> {
    if (this.coverage) return this.coverage;
    const manifest = await storage.readManifest(this.release);
    if (!isRecord(manifest) || manifest.schema !== 1 || manifest.dataset !== 'glo30' ||
        manifest.release !== this.release || manifest.scope !== 'global' || manifest.verticalDatum !== 'EPSG:3855' ||
        typeof manifest.coverage !== 'string') {
      throw new Error('Invalid GLO-30 manifest');
    }
    const coverage = Uint8Array.from(atob(manifest.coverage), (character) => character.charCodeAt(0));
    if (coverage.length !== coverageBytes || !coverage.some((byte) => byte !== 0)) {
      throw new Error('Invalid GLO-30 coverage');
    }
    this.coverage = coverage;
    return coverage;
  }

  async metadata(storage: TerrainStorage): Promise<DatasetMetadata> {
    await this.getCoverage(storage);
    return {
      id: 'glo30', release: this.release, source: 'Mapterhorn and OpenTopography', producer: 'Copernicus',
      resolution: this.resolution, verticalDatum: 'EPSG:3855', scope: 'global',
      attribution: 'https://mapterhorn.com/attribution/',
    };
  }

  private async getHeader(key: string, degree: Degree, storage: TerrainStorage): Promise<DegreeHeader> {
    let result = this.headers.get(key);
    if (!result) {
      const { header, size } = await storage.readHeader(key, headerReadBytes);
      result = parseHeader(header, size, degree);
    }
    this.headers.delete(key);
    this.headers.set(key, result);
    if (this.headers.size > headerCacheSize) {
      const oldest = this.headers.keys().next().value;
      if (oldest !== undefined) this.headers.delete(oldest);
    }
    return result;
  }

  private async readDegrees(groups: Map<string, DegreeGroup>, elevations: (number | null)[], storage: TerrainStorage) {
    const blocks = new Map<string, BlockGroup>();
    await forEachTile(groups, async (key, { degree, points }) => {
      const { width, height, originWest, originNorth, xStep, yStep, columns, offsets } = await this.getHeader(key, degree, storage);
      for (const point of points) {
        const x = pixelIndex((point.longitude - originWest) / xStep, width);
        const y = pixelIndex((originNorth - point.latitude) / yStep, height);
        if (point.degree.sharedLongitude && Math.abs(originWest + (x + 0.5) * xStep - point.longitude) > coordinateTolerance) continue;

        const block = Math.floor(y / TILE_SIZE) * columns + Math.floor(x / TILE_SIZE);
        const offset = offsets[block];
        const length = offsets[block + 1] - offset;
        if (!length) continue;
        const blockKey = `${key}/${block}`;
        const group = blocks.get(blockKey) ?? { key, range: { offset, length }, points: [] };
        const byteOffset = ((y % TILE_SIZE) * TILE_SIZE + x % TILE_SIZE) * 4;
        group.points.push({ index: point.index, byteOffset });
        blocks.set(blockKey, group);
      }
    });

    await forEachTile(blocks, async (_, { key, range, points }) => {
      const tile = await this.tiles.get(key, storage, range);
      for (const { index, byteOffset } of points) elevations[index] = readCell(tile, byteOffset);
    });
  }

  async sample(locations: Location[], storage: TerrainStorage): Promise<{ dataset: DatasetMetadata; elevations: (number | null)[] }> {
    const coverage = await this.getCoverage(storage);
    const elevations: (number | null)[] = locations.map(() => null);
    const candidates = locations.map(degreeCandidates);
    for (let attempt = 0; attempt < 4; attempt++) {
      const groups = new Map<string, DegreeGroup>();
      for (const [index, degrees] of candidates.entries()) {
        const degree = degrees[attempt];
        if (elevations[index] !== null || !degree || !includesDegree(coverage, degree)) continue;
        const { west, south } = degree;
        const { latitude, longitude } = locations[index];
        const adjustedLongitude = Math.abs(longitude) === 180 ? (west === 179 ? 180 : -180) : longitude;
        const key = `${this.release}/degrees/${south}/${west}.g30`;
        const group = groups.get(key) ?? { degree, points: [] };
        group.points.push({ index, longitude: adjustedLongitude, latitude, degree });
        groups.set(key, group);
      }
      if (groups.size) await this.readDegrees(groups, elevations, storage);
    }
    return { dataset: await this.metadata(storage), elevations };
  }
}
