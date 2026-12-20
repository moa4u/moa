/**
 * Cheap perceptual image hashing (MVP): 8x8 grayscale average hash (aHash)
 * plus the Hamming distance used for cache lookup.
 *
 * Scope is deliberately narrow and dependency-free:
 *  - only PNG is decoded (node:zlib inflate + scanline unfiltering, 8/16-bit
 *    depth, color types 0/2/3/4/6, no interlacing). JPEG/WebP/GIF yield no
 *    hash today, so those attachments keep exact-SHA dedup only;
 *  - every structural surprise (truncated file, odd chunk order, oversized
 *    image) degrades to `undefined`, and a hash failure must never break the
 *    download or the VLM path.
 *
 * The hash is computed over a box-downscale to 8x8 luminance cells; a cell's
 * bit is set when its average luminance exceeds the image mean. Re-encodes of
 * the same picture usually agree within a few bits, so the runtime treats
 * Hamming distance <= 4 as the same visual content (see MediaRuntime).
 */

import { inflateSync } from 'node:zlib';

const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10] as const;

/** Structural budget: refuse to decode oversized images instead of ballooning memory. */
const MAX_PIXELS = 16_000_000;
const MAX_RAW_BYTES = 72_000_000;

export interface GrayImage {
  width: number;
  height: number;
  /** Row-major 0-255 luminance, length width*height. */
  gray: Uint8Array;
}

function isPng(bytes: Uint8Array): boolean {
  if (bytes.length < PNG_SIGNATURE.length) return false;
  for (let i = 0; i < PNG_SIGNATURE.length; i += 1) {
    if (bytes[i] !== PNG_SIGNATURE[i]) return false;
  }
  return true;
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/**
 * Decodes a PNG into 8x8 cell luminance sums without keeping the full image:
 * scanlines are unfiltered one row at a time and folded straight into the
 * 64 downscale buckets. Returns undefined for anything outside the supported
 * subset (bit depth 1/2/4, interlaced, unsupported color type, oversize).
 */
export function decodePngCells(bytes: Uint8Array): { sums: Float64Array; counts: Uint32Array } | undefined {
  if (!isPng(bytes)) return undefined;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  let palette: Uint8Array | undefined;
  const idat: Uint8Array[] = [];
  let sawIhdr = false;
  let ended = false;

  while (offset + 8 <= bytes.length && !ended) {
    const length = view.getUint32(offset);
    const type = String.fromCharCode(bytes[offset + 4]!, bytes[offset + 5]!, bytes[offset + 6]!, bytes[offset + 7]!);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > bytes.length) return undefined;
    const data = bytes.subarray(dataStart, dataEnd);
    if (type === 'IHDR') {
      if (length < 13 || sawIhdr) return undefined;
      sawIhdr = true;
      width = view.getUint32(dataStart);
      height = view.getUint32(dataStart + 4);
      bitDepth = bytes[dataStart + 8]!;
      colorType = bytes[dataStart + 9]!;
      interlace = bytes[dataStart + 12]!;
    } else if (type === 'PLTE') {
      if (length % 3 !== 0) return undefined;
      palette = bytes.slice(dataStart, dataEnd);
    } else if (type === 'IDAT') {
      idat.push(bytes.slice(dataStart, dataEnd));
    } else if (type === 'IEND') {
      ended = true;
    }
    offset = dataEnd + 4;
  }
  if (!sawIhdr || idat.length === 0) return undefined;
  if (width <= 0 || height <= 0 || width > 32768 || height > 32768) return undefined;
  if (interlace !== 0) return undefined;
  if (bitDepth !== 8 && bitDepth !== 16) return undefined;
  const bytesPerSample = bitDepth / 8;
  const channels = colorType === 0 || colorType === 4 ? 1 : colorType === 2 || colorType === 6 ? 3 : colorType === 3 ? 1 : 0;
  if (channels === 0) return undefined;
  if (colorType === 3 && !palette) return undefined;
  const pixels = width * height;
  if (pixels > MAX_PIXELS) return undefined;
  const rowBytes = width * channels * bytesPerSample;
  if (rowBytes * height > MAX_RAW_BYTES) return undefined;

  let raw: Uint8Array;
  try {
    const total = idat.reduce((sum, chunk) => sum + chunk.length, 0);
    const packed = new Uint8Array(total);
    let at = 0;
    for (const chunk of idat) { packed.set(chunk, at); at += chunk.length; }
    raw = inflateSync(packed, { maxOutputLength: height * (rowBytes + 1) });
  } catch {
    return undefined;
  }
  if (raw.length < height * (rowBytes + 1)) return undefined;

  const sums = new Float64Array(64);
  const counts = new Uint32Array(64);
  const previous = new Uint8Array(rowBytes);
  const current = new Uint8Array(rowBytes);
  const sampleHigh = (row: Uint8Array, base: number): number => row[base + bytesPerSample - 1] ?? 0;
  const sampleAt = (row: Uint8Array, x: number): number => {
    const base = x * channels * bytesPerSample;
    if (colorType === 3) {
      const index = (row[base] ?? 0) * 3;
      const r = palette![index] ?? 0;
      const g = palette![index + 1] ?? 0;
      const b = palette![index + 2] ?? 0;
      return (r * 77 + g * 150 + b * 29) >> 8;
    }
    const r = sampleHigh(row, base);
    if (colorType === 0 || colorType === 4) return r;
    const g = sampleHigh(row, base + bytesPerSample);
    const b = sampleHigh(row, base + 2 * bytesPerSample);
    return (r * 77 + g * 150 + b * 29) >> 8;
  };

  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (rowBytes + 1);
    const filter = raw[rowStart]!;
    current.set(raw.subarray(rowStart + 1, rowStart + 1 + rowBytes));
    const stride = channels * bytesPerSample;
    for (let i = 0; i < rowBytes; i += 1) {
      const left = i >= stride ? (current[i - stride] ?? 0) : 0;
      const up = previous[i] ?? 0;
      const upLeft = i >= stride ? (previous[i - stride] ?? 0) : 0;
      if (filter === 1) current[i] = (current[i]! + left) & 255;
      else if (filter === 2) current[i] = (current[i]! + up) & 255;
      else if (filter === 3) current[i] = (current[i]! + ((left + up) >> 1)) & 255;
      else if (filter === 4) current[i] = (current[i]! + paethPredictor(left, up, upLeft)) & 255;
      else if (filter > 4) return undefined;
    }
    const cellY = Math.min(7, Math.floor((y * 8) / height));
    for (let x = 0; x < width; x += 1) {
      const cellX = Math.min(7, Math.floor((x * 8) / width));
      const cell = cellY * 8 + cellX;
      sums[cell] = (sums[cell] ?? 0) + sampleAt(current, x);
      counts[cell] = (counts[cell] ?? 0) + 1;
    }
    previous.set(current);
  }
  for (let i = 0; i < 64; i += 1) {
    if (counts[i] === 0) return undefined;
  }
  return { sums, counts };
}

/** Row-major 16-char lowercase hex encoding of the 64 aHash bits. */
export function averageHash8x8(image: GrayImage): string | undefined {
  if (image.width <= 0 || image.height <= 0 || image.gray.length < image.width * image.height) return undefined;
  const sums = new Float64Array(64);
  const counts = new Uint32Array(64);
  for (let y = 0; y < image.height; y += 1) {
    const cellY = Math.min(7, Math.floor((y * 8) / image.height));
    for (let x = 0; x < image.width; x += 1) {
      const cellX = Math.min(7, Math.floor((x * 8) / image.width));
      const cell = cellY * 8 + cellX;
      sums[cell] = (sums[cell] ?? 0) + (image.gray[y * image.width + x] ?? 0);
      counts[cell] = (counts[cell] ?? 0) + 1;
    }
  }
  for (let i = 0; i < 64; i += 1) if (counts[i] === 0) return undefined;
  return hashFromCells(sums, counts);
}

function hashFromCells(sums: Float64Array, counts: Uint32Array): string {
  const averages = new Float64Array(64);
  let mean = 0;
  for (let i = 0; i < 64; i += 1) {
    averages[i] = sums[i]! / counts[i]!;
    mean += averages[i]!;
  }
  mean /= 64;
  let value = 0n;
  for (let i = 0; i < 64; i += 1) {
    if (averages[i]! > mean) value |= 1n << BigInt(63 - i);
  }
  return value.toString(16).padStart(16, '0');
}

/** Builds the aHash straight from a decoded PNG, skipping the full-image buffer. */
export function averageHashFromPng(bytes: Uint8Array): string | undefined {
  const cells = decodePngCells(bytes);
  if (!cells) return undefined;
  return hashFromCells(cells.sums, cells.counts);
}

const HASH_PATTERN = /^[0-9a-f]{16}$/;

/** Hamming distance between two 64-bit hex aHash strings; undefined when malformed. */
export function hammingDistance64(a: string, b: string): number | undefined {
  const left = a.toLowerCase();
  const right = b.toLowerCase();
  if (!HASH_PATTERN.test(left) || !HASH_PATTERN.test(right)) return undefined;
  let xor = BigInt(`0x${left}`) ^ BigInt(`0x${right}`);
  let distance = 0;
  while (xor !== 0n) {
    xor &= xor - 1n;
    distance += 1;
  }
  return distance;
}

/**
 * Top-level entry used by the downloader: aHash for the image formats the
 * pure-TS decoder supports (PNG today), undefined otherwise. Any decode
 * failure degrades to undefined so media processing never breaks on it.
 */
export function computeImageAHash(bytes: Uint8Array, mime?: string): string | undefined {
  if (mime && !mime.startsWith('image/')) return undefined;
  if (!isPng(bytes)) return undefined;
  try {
    return averageHashFromPng(bytes);
  } catch {
    return undefined;
  }
}
