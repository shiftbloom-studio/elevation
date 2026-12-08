import { NATIVE_TILE_BYTES, NATIVE_TILE_MAX_COMPRESSED_BYTES, NATIVE_TILE_SIZE } from '../core/native-raster.ts';

const pixelsPerTile = NATIVE_TILE_SIZE * NATIVE_TILE_SIZE;
const float32Type = 6;
const lerc2Signature = [0x4c, 0x65, 0x72, 0x63, 0x32, 0x20]; // Lerc2 followed by a space.
const wasmPageBytes = 65_536;
const maxWasmHeapBytes = 32 * 1024 * 1024;
const infoCount = 12;
const rangesCount = 3;
const pixelOffset = NATIVE_TILE_MAX_COMPRESSED_BYTES;
const maskOffset = pixelOffset + NATIVE_TILE_BYTES;
const infoOffset = maskOffset + pixelsPerTile;
const rangesOffset = infoOffset + infoCount * Uint32Array.BYTES_PER_ELEMENT;
const nodataOffset = rangesOffset + rangesCount * Float64Array.BYTES_PER_ELEMENT;
const usesNodataOffset = nodataOffset + Float64Array.BYTES_PER_ELEMENT;
const scratchBytes = usesNodataOffset + 1;

// Minified exports from the pinned Esri lerc@4.3.0 WASM artifact. The argument
// order is the public LERC C API, as used by the package's Emscripten loader.
interface LercExports {
  d: WebAssembly.Memory;
  e(): void; // __wasm_call_ctors
  f(input: number, length: number, info: number, ranges: number, infoLength: number, rangesLength: number): number;
  h(input: number, length: number, masks: number, mask: number, depth: number, columns: number, rows: number,
    bands: number, type: number, pixels: number, usesNodata: number, nodata: number): number;
  i(length: number): number; // malloc
}

let runtime: Promise<ReturnType<typeof instantiateLerc>> | undefined;

async function loadNodeModule(moduleName: string): Promise<WebAssembly.Module> {
  const { readFile }: { readFile(path: URL): Promise<Uint8Array<ArrayBuffer>> } = await import(moduleName);
  const meta = import.meta as ImportMeta & { resolve(specifier: string): string };
  const file = new URL(meta.resolve('lerc/lerc-wasm.wasm'));
  const nodeWasm = WebAssembly as typeof WebAssembly & {
    compile(bytes: Uint8Array<ArrayBuffer>): Promise<WebAssembly.Module>;
  };
  return nodeWasm.compile(await readFile(file));
}

async function loadLerc() {
  // Workers receive a precompiled module from Wrangler. The local Node deploy
  // verification loads the same pinned binary through the Node-only branch.
  const module = typeof WebSocketPair === 'function'
    ? (await import('lerc/lerc-wasm.wasm')).default
    : await loadNodeModule('node:fs/promises');
  return instantiateLerc(module);
}

function instantiateLerc(module: WebAssembly.Module) {
  let memory: WebAssembly.Memory | undefined;
  function abort(): never {
    throw new WebAssembly.RuntimeError('Native LERC decoder trapped');
  }
  function resizeHeap(requested: number): number {
    if (!memory || requested < 0 || requested > maxWasmHeapBytes) return 0;
    const pages = Math.ceil((requested - memory.buffer.byteLength) / wasmPageBytes);
    if (pages <= 0) return 1;
    try {
      memory.grow(pages);
      return 1;
    } catch {
      return 0;
    }
  }
  // The Emscripten glue maps a.a, a.b and a.c to __cxa_throw, abort
  // and emscripten_resize_heap in this pinned binary.
  const instance = new WebAssembly.Instance(module, { a: { a: abort, b: abort, c: resizeHeap } });
  const exports = instance.exports as unknown as LercExports;
  memory = exports.d;
  exports.e();
  const scratch = exports.i(scratchBytes);
  if (!scratch) throw new Error('Could not allocate native LERC decode buffers');
  return { exports, scratch };
}

export async function decodeNativeLerc(block: Uint8Array<ArrayBuffer>, nodata: number): Promise<DataView> {
  if (block.length > NATIVE_TILE_MAX_COMPRESSED_BYTES || lerc2Signature.some((byte, index) => byte !== block[index])) {
    throw new Error('Invalid native LERC payload');
  }
  const active = runtime ??= loadLerc().catch((error: unknown) => {
    runtime = undefined;
    throw error;
  });
  const { exports, scratch } = await active;
  if (runtime !== active) return decodeNativeLerc(block, nodata);
  try {
    // Calls after the await are synchronous. Each isolate can reuse this buffer
    // and return a copy independent of the WASM heap and subsequent decodes.
    return decodeBlock(exports, scratch, block, nodata);
  } catch (error) {
    if (runtime === active && error instanceof WebAssembly.RuntimeError) runtime = undefined;
    throw error;
  }
}

function decodeBlock(exports: LercExports, scratch: number, block: Uint8Array<ArrayBuffer>, nodata: number): DataView {
  const memory = exports.d;
  const infoAddress = scratch + infoOffset;
  new Uint8Array(memory.buffer, scratch, block.length).set(block);
  new Uint32Array(memory.buffer, infoAddress, infoCount).fill(0);
  if (exports.f(scratch, block.length, infoAddress, scratch + rangesOffset, infoCount, rangesCount) !== 0) {
    throw new Error('Invalid native LERC header');
  }
  const [, type, dimensions, columns, rows, bands, validPixels, blobSize, masks, depth, nodataBands] =
    new Uint32Array(memory.buffer, infoAddress, infoCount);
  if (type !== float32Type || columns !== NATIVE_TILE_SIZE || rows !== NATIVE_TILE_SIZE || bands !== 1 || dimensions !== 1 || depth !== 1 ||
      blobSize !== block.length || validPixels > pixelsPerTile || masks > 1 || nodataBands > 1 ||
      (masks === 0 && validPixels !== pixelsPerTile)) {
    throw new Error('Unsupported native LERC tile layout');
  }

  const usesNodataAddress = scratch + usesNodataOffset;
  new Uint8Array(memory.buffer, usesNodataAddress, 1)[0] = 0;
  if (exports.h(scratch, block.length, masks, scratch + maskOffset, depth, columns, rows, bands, type,
    scratch + pixelOffset, usesNodataAddress, scratch + nodataOffset) !== 0) {
    throw new Error('Invalid native LERC tile');
  }

  const decoded = new Uint8Array(memory.buffer, scratch + pixelOffset, NATIVE_TILE_BYTES).slice();
  const result = new DataView(decoded.buffer);
  const mask = masks ? new Uint8Array(memory.buffer, scratch + maskOffset, pixelsPerTile) : undefined;
  const usesNodata = new Uint8Array(memory.buffer, usesNodataAddress, 1)[0] !== 0;
  const embeddedNodata = usesNodata ? Math.fround(new DataView(memory.buffer, scratch + nodataOffset, 8).getFloat64(0, true)) : NaN;
  const tiffNodata = Math.fround(nodata);
  for (let index = 0; index < pixelsPerTile; index++) {
    const offset = index * Float32Array.BYTES_PER_ELEMENT;
    if (mask && mask[index] === 0) {
      result.setUint32(offset, 0x7fc00000, true);
      continue;
    }
    const value = result.getFloat32(offset, true);
    if (value === Infinity || value === -Infinity) throw new Error('Nonfinite value in native terrain tile');
    if (Number.isNaN(value) || value === tiffNodata || value === embeddedNodata) {
      result.setUint32(offset, 0x7fc00000, true);
    }
  }
  return result;
}
