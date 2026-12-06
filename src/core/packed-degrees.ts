import {
  forEachTile, isRecord, readCell, RELEASE_PATTERN, TerrainTileCache, TILE_MAX_COMPRESSED_BYTES, TILE_SIZE,
} from './terrain.ts';
import type { DatasetMetadata, Location, TerrainSource, TerrainStorage, TileRange } from './terrain.ts';

const longitudeDegrees = 360;
const coverageBytes = longitudeDegrees * 180 / 8;
const fixedHeaderBytes = 48;
const headerCacheSize = 256;
const coordinateTolerance = 1e-7;
const usgsEdgeTolerance = 1e-6;
const pixelTolerance = 1e-8;
const halfLatitudeCell = 1 / 7200;
const maxHalfLongitudeCell = 1 / 720; // GLO-30 has at least 360 longitude intervals per degree.

interface PackedDatasetOptions {
  metadata: Omit<DatasetMetadata, 'release'>;
  grid: 'point' | 'area';
  maxDimension: number;
  headerReadBytes: number;
}

const packedDatasets = {
  glo30: {
    metadata: {
      id: 'glo30', source: 'Mapterhorn and OpenTopography', producer: 'Copernicus',
      resolution: 30, verticalDatum: 'EPSG:3855', scope: 'global',
      attribution: 'https://mapterhorn.com/attribution/',
    },
    grid: 'point', maxDimension: 3601, headerReadBytes: 4096,
  },
  usgs3dep13: {
    metadata: {
      id: 'usgs3dep13', source: 'Mapterhorn and USGS', producer: 'USGS',
      resolution: 10, verticalDatum: 'source-defined', scope: 'national',
      attribution: 'https://mapterhorn.com/attribution/',
    },
    grid: 'area', maxDimension: 10800, headerReadBytes: 8192,
  },
} satisfies Record<string, PackedDatasetOptions>;

interface Degree {
  west: number;
  south: number;
  longitudeEdge?: 'shared-post' | 'within-cell';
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
  verticalDatum?: string;
}

interface DegreeGroup {
  degree: Degree;
  points: { index: number; longitude: number; latitude: number; degree: Degree }[];
}

interface BlockGroup {
  key: string;
  range: TileRange;
  points: { index: number; byteOffset: number }[];
  verticalDatum?: string;
}

function parseHeader(header: DataView, size: number, degree: Degree, options: PackedDatasetOptions): DegreeHeader {
  if (header.byteLength < fixedHeaderBytes || header.getUint32(0) !== 0x47333041) {
    throw new Error('Invalid packed raster header');
  }
  const width = header.getUint16(4, true);
  const height = header.getUint16(6, true);
  const originWest = header.getFloat64(8, true);
  const originNorth = header.getFloat64(16, true);
  const xStep = header.getFloat64(24, true);
  const yStep = header.getFloat64(32, true);
  const verticalDatumCode = header.getUint32(44, true);
  const area = options.grid === 'area';
  const horizontalTolerance = area ? usgsEdgeTolerance : xStep / 2 + coordinateTolerance;
  const verticalTolerance = area ? usgsEdgeTolerance : yStep / 2 + coordinateTolerance;
  if (width < 1 || width > options.maxDimension || height < 1 || height > options.maxDimension ||
      (area ? width !== options.maxDimension || height !== options.maxDimension || verticalDatumCode > 99_999_999
        : verticalDatumCode !== 0) ||
      ![originWest, originNorth, xStep, yStep].every(Number.isFinite) || xStep <= 0 || yStep <= 0 ||
      Math.abs(originWest - degree.west) > horizontalTolerance ||
      Math.abs(originWest + width * xStep - degree.west - 1) > horizontalTolerance ||
      Math.abs(originNorth - degree.south - 1) > verticalTolerance ||
      Math.abs(originNorth - height * yStep - degree.south) > verticalTolerance) {
    throw new Error('Invalid packed raster grid');
  }

  const columns = Math.ceil(width / TILE_SIZE);
  const rows = Math.ceil(height / TILE_SIZE);
  const offsets = new Uint32Array(rows * columns + 1);
  const headerBytes = fixedHeaderBytes + offsets.byteLength;
  if (header.getUint32(40, true) !== headerBytes || header.byteLength < headerBytes) {
    throw new Error('Invalid packed raster block index length');
  }
  for (let index = 0; index < offsets.length; index++) {
    offsets[index] = header.getUint32(fixedHeaderBytes + index * 4, true);
    const previous = index === 0 ? headerBytes : offsets[index - 1];
    if (offsets[index] < previous || offsets[index] - previous > TILE_MAX_COMPRESSED_BYTES) {
      throw new Error('Invalid packed raster block range');
    }
  }
  if (offsets[0] !== headerBytes || offsets[offsets.length - 1] !== size) {
    throw new Error('Invalid packed raster object length');
  }
  return {
    width, height, originWest, originNorth, xStep, yStep, columns, offsets,
    verticalDatum: verticalDatumCode ? `EPSG:${verticalDatumCode}` : undefined,
  };
}

function degreeCandidates({ latitude, longitude }: Location, grid: PackedDatasetOptions['grid']): Degree[] {
  const west = longitude === 180 ? -180 : Math.floor(longitude);
  const touchingWest = west === -180 ? 179 : west - 1;
  if (grid === 'area') {
    const south = Math.max(-90, Math.ceil(latitude) - 1);
    // At exact degree boundaries the area grid owns the east/south cell first.
    // A touching degree may supply its boundary cell where that primary cell has no data.
    const columns = Number.isInteger(longitude) ? [west, touchingWest] : [west];
    const rows = Number.isInteger(latitude) && latitude > -90 && latitude < 90 ? [south, south + 1] : [south];
    return rows.flatMap((south) => columns.map((west) => ({ south, west })));
  }
  const south = Math.min(89, Math.floor(latitude));
  const columns: Omit<Degree, 'south'>[] = [{ west }];
  if (Number.isInteger(longitude)) {
    columns.push({ west: touchingWest, longitudeEdge: 'shared-post' });
  } else if (west + 1 - longitude <= maxHalfLongitudeCell) {
    columns.unshift({ west: west === 179 ? -180 : west + 1, longitudeEdge: 'within-cell' });
  }
  // Half-open Copernicus tiles end before the southern edge post. The next tile starts on that post.
  const southernEdge = south > -90 && latitude - south <= halfLatitudeCell;
  const rows = southernEdge ? [south - 1, south] : [south];
  return rows.flatMap((row) => columns.map((column) => ({ south: row, ...column })));
}

function includesDegree(coverage: Uint8Array, { south, west }: Degree): boolean {
  const index = (south + 90) * longitudeDegrees + west + 180;
  return (coverage[index >> 3] & (1 << (index & 7))) !== 0;
}

function pixelIndex(pixel: number, size: number): number {
  // Resolve exact half-cell ties east or south despite roundoff in the affine transform.
  return Math.max(0, Math.min(size - 1, Math.floor(pixel + pixelTolerance)));
}

export class PackedDegreeDataset implements TerrainSource {
  readonly release: string;
  readonly resolution: number;
  private readonly options: PackedDatasetOptions;
  private coverage?: Uint8Array;
  private readonly headers = new Map<string, DegreeHeader>();
  private readonly tiles = new TerrainTileCache();

  constructor(dataset: keyof typeof packedDatasets, release: string) {
    if (!RELEASE_PATTERN.test(release)) throw new Error('Invalid packed raster release configuration');
    this.options = packedDatasets[dataset];
    this.resolution = this.options.metadata.resolution;
    this.release = release;
  }

  private async getCoverage(storage: TerrainStorage): Promise<Uint8Array> {
    if (this.coverage) return this.coverage;
    const manifest = await storage.readManifest(this.release);
    const { id, scope, verticalDatum } = this.options.metadata;
    if (!isRecord(manifest) || manifest.schema !== 1 || manifest.dataset !== id ||
        manifest.release !== this.release || manifest.scope !== scope || manifest.verticalDatum !== verticalDatum ||
        typeof manifest.coverage !== 'string') {
      throw new Error('Invalid packed raster manifest');
    }
    const coverage = Uint8Array.from(atob(manifest.coverage), (character) => character.charCodeAt(0));
    if (coverage.length !== coverageBytes || !coverage.some((byte) => byte !== 0)) {
      throw new Error('Invalid packed raster coverage');
    }
    this.coverage = coverage;
    return coverage;
  }

  async metadata(storage: TerrainStorage): Promise<DatasetMetadata> {
    await this.getCoverage(storage);
    return { ...this.options.metadata, release: this.release };
  }

  private async getHeader(key: string, degree: Degree, storage: TerrainStorage): Promise<DegreeHeader> {
    let result = this.headers.get(key);
    if (!result) {
      const { header, size } = await storage.readHeader(key, this.options.headerReadBytes);
      result = parseHeader(header, size, degree, this.options);
    }
    this.headers.delete(key);
    this.headers.set(key, result);
    if (this.headers.size > headerCacheSize) {
      const oldest = this.headers.keys().next().value;
      if (oldest !== undefined) this.headers.delete(oldest);
    }
    return result;
  }

  private async readDegrees(
    groups: Map<string, DegreeGroup>, elevations: (number | null)[], verticalDatums: (string | undefined)[],
    storage: TerrainStorage,
  ) {
    const blocks = new Map<string, BlockGroup>();
    await forEachTile(groups, async (key, { degree, points }) => {
      const { width, height, originWest, originNorth, xStep, yStep, columns, offsets, verticalDatum } =
        await this.getHeader(key, degree, storage);
      for (const point of points) {
        const sourceX = (point.longitude - originWest) / xStep;
        if (point.degree.longitudeEdge === 'within-cell' && sourceX < -pixelTolerance) continue;
        const x = pixelIndex(sourceX, width);
        const y = pixelIndex((originNorth - point.latitude) / yStep, height);
        if (point.degree.longitudeEdge === 'shared-post' &&
            Math.abs(originWest + (x + 0.5) * xStep - point.longitude) > coordinateTolerance) continue;

        const block = Math.floor(y / TILE_SIZE) * columns + Math.floor(x / TILE_SIZE);
        const offset = offsets[block];
        const length = offsets[block + 1] - offset;
        if (!length) continue;
        const blockKey = `${key}/${block}`;
        const group = blocks.get(blockKey) ?? { key, range: { offset, length }, points: [], verticalDatum };
        const byteOffset = ((y % TILE_SIZE) * TILE_SIZE + x % TILE_SIZE) * 4;
        group.points.push({ index: point.index, byteOffset });
        blocks.set(blockKey, group);
      }
    });

    await forEachTile(blocks, async (_, { key, range, points, verticalDatum }) => {
      const tile = await this.tiles.get(key, storage, range);
      for (const { index, byteOffset } of points) {
        elevations[index] = readCell(tile, byteOffset);
        verticalDatums[index] = verticalDatum;
      }
    });
  }

  async sample(locations: Location[], storage: TerrainStorage) {
    const coverage = await this.getCoverage(storage);
    const elevations: (number | null)[] = locations.map(() => null);
    const verticalDatums: (string | undefined)[] = [];
    const candidates = locations.map((location) => degreeCandidates(location, this.options.grid));
    for (let attempt = 0; attempt < 4; attempt++) {
      const groups = new Map<string, DegreeGroup>();
      for (const [index, degrees] of candidates.entries()) {
        const degree = degrees[attempt];
        if (elevations[index] !== null || !degree || !includesDegree(coverage, degree)) continue;
        const { west, south } = degree;
        const { latitude, longitude } = locations[index];
        const adjustedLongitude = longitude < west - 180 ? longitude + 360
          : longitude > west + 180 ? longitude - 360 : longitude;
        const key = `${this.release}/degrees/${south}/${west}.g30`;
        const group = groups.get(key) ?? { degree, points: [] };
        group.points.push({ index, longitude: adjustedLongitude, latitude, degree });
        groups.set(key, group);
      }
      if (groups.size) await this.readDegrees(groups, elevations, verticalDatums, storage);
    }
    return { dataset: await this.metadata(storage), elevations, verticalDatums };
  }
}
