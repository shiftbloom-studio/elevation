import proj4 from 'proj4';
import type { TerrainStorage } from './terrain.ts';

export const BRITISH_NATIONAL_GRID = 27700;
const gridKey = 'mh-grid-ostn15/grid.gshift';
const gridMagic = 0x4f53544e31357631n; // OSTN15v1
const headerBytes = 48;
const width = 661;
const height = 1441;
const west = -9;
const north = 61;
const stepX = 1 / 60;
const stepY = 1 / 120;
const sampleBytes = Float32Array.BYTES_PER_ELEMENT;
const bandBytes = width * height * sampleBytes;
const stripRows = 16;
const stripCacheSize = 16;
const arcsecondsPerDegree = 3600;
const edgeMargin = 10 / arcsecondsPerDegree; // Larger than either component of the pinned shift grid.

const nationalGrid = proj4('+proj=longlat +ellps=airy +no_defs',
  '+proj=tmerc +lat_0=49 +lon_0=-2 +k=0.9996012717 +x_0=400000 +y_0=-100000 +ellps=airy +units=m +no_defs');

interface GridStrip {
  firstRow: number;
  endRow: number;
  latitude: DataView;
  longitude: DataView;
}

interface PendingReads {
  header?: Promise<void>;
  strips: Map<number, Promise<GridStrip>>;
}

let headerVerified = false;
const strips = new Map<number, GridStrip>();
// Worker I/O is owned by the request. Only completed immutable reads are shared across requests.
const pending = new WeakMap<TerrainStorage, PendingReads>();

async function verifyHeader(storage: TerrainStorage) {
  const { header, size } = await storage.readHeader(gridKey, headerBytes);
  if (size !== headerBytes + 2 * bandBytes || header.byteLength !== headerBytes ||
      header.getBigUint64(0) !== gridMagic ||
      header.getFloat64(8, true) !== west || header.getFloat64(16, true) !== north ||
      header.getFloat64(24, true) !== stepX || header.getFloat64(32, true) !== stepY ||
      header.getUint32(40, true) !== width || header.getUint32(44, true) !== height) {
    throw new Error('Invalid OSTN15 datum grid');
  }
  headerVerified = true;
}

async function loadStrip(storage: TerrainStorage, start: number, reads: PendingReads): Promise<GridStrip> {
  if (!headerVerified) await (reads.header ??= verifyHeader(storage));
  // The shifts move the location by less than a row, so retain neighboring posts for interpolation.
  const firstRow = Math.max(0, start - 1);
  const endRow = Math.min(height, start + stripRows + 2);
  const offset = headerBytes + firstRow * width * sampleBytes;
  const length = (endRow - firstRow) * width * sampleBytes;
  const latitude = await storage.readRange(gridKey, { offset, length });
  const longitude = await storage.readRange(gridKey, { offset: offset + bandBytes, length });
  return { firstRow, endRow, latitude, longitude };
}

async function getStrip(storage: TerrainStorage, row: number): Promise<GridStrip> {
  const start = Math.floor(Math.min(row, height - 2) / stripRows) * stripRows;
  let strip = strips.get(start);
  if (!strip) {
    let reads = pending.get(storage);
    if (!reads) {
      reads = { strips: new Map() };
      pending.set(storage, reads);
    }
    let loading = reads.strips.get(start);
    if (!loading) {
      loading = loadStrip(storage, start, reads);
      reads.strips.set(start, loading);
    }
    strip = await loading;
  }
  strips.delete(start);
  strips.set(start, strip);
  if (strips.size > stripCacheSize) {
    const oldest = strips.keys().next().value;
    if (oldest !== undefined) strips.delete(oldest);
  }
  return strip;
}

function inGrid(column: number, row: number) {
  return column >= 0 && column <= width - 1 && row >= 0 && row <= height - 1;
}

function bilinear(band: DataView, index: number, east: number, south: number) {
  const top = band.getFloat32(index, true) * (1 - east) + band.getFloat32(index + sampleBytes, true) * east;
  const southIndex = index + width * sampleBytes;
  const bottom = band.getFloat32(southIndex, true) * (1 - east) + band.getFloat32(southIndex + sampleBytes, true) * east;
  return top * (1 - south) + bottom * south;
}

export async function projectOstn15(longitude: number, latitude: number, storage: TerrainStorage): Promise<number[] | undefined> {
  const east = west + (width - 1) * stepX;
  const south = north - (height - 1) * stepY;
  if (longitude < west - edgeMargin || longitude > east + edgeMargin ||
      latitude < south - edgeMargin || latitude > north + edgeMargin) return undefined;
  let x = Math.max(west, Math.min(east, longitude));
  let y = Math.max(south, Math.min(north, latitude));
  const strip = await getStrip(storage, (north - y) / stepY);
  // The grid expresses OSGB36 to ETRS89 shifts; invert them before the British Grid projection.
  for (let iteration = 0; iteration < 5; iteration++) {
    const gridX = (x - west) / stepX;
    const gridY = (north - y) / stepY;
    if (!inGrid(gridX, gridY)) return undefined;
    const column = Math.min(Math.floor(gridX), width - 2);
    const row = Math.min(Math.floor(gridY), height - 2);
    if (row < strip.firstRow || row + 1 >= strip.endRow) throw new Error('OSTN15 shift outside cached rows');
    const offset = ((row - strip.firstRow) * width + column) * sampleBytes;
    x = longitude - bilinear(strip.longitude, offset, gridX - column, gridY - row) / arcsecondsPerDegree;
    y = latitude - bilinear(strip.latitude, offset, gridX - column, gridY - row) / arcsecondsPerDegree;
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error('Invalid OSTN15 datum shift');
  }
  return nationalGrid.forward([x, y]);
}
