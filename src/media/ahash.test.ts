import { deflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';

import {
  averageHash8x8,
  computeImageAHash,
  decodePngCells,
  hammingDistance64,
  type GrayImage,
} from './ahash.js';
import { SafeMediaDownloader } from './downloader.js';

/** Builds one PNG chunk; the CRC field is zeroed (the decoder does not validate it). */
function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  new DataView(out.buffer).setUint32(0, data.length);
  for (let i = 0; i < 4; i += 1) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  return out;
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/** Encodes one raw scanline with the given PNG filter, matching the spec's byte-wise filters. */
function encodeRow(raw: Uint8Array, bpp: number, filter: number, previous: Uint8Array): Uint8Array {
  const out = new Uint8Array(raw.length + 1);
  out[0] = filter;
  for (let i = 0; i < raw.length; i += 1) {
    const left = i >= bpp ? raw[i - bpp]! : 0;
    const up = previous[i] ?? 0;
    const upLeft = i >= bpp ? (previous[i - bpp] ?? 0) : 0;
    let value = raw[i]!;
    if (filter === 1) value -= left;
    else if (filter === 2) value -= up;
    else if (filter === 3) value -= (left + up) >> 1;
    else if (filter === 4) value -= paeth(left, up, upLeft);
    out[i + 1] = value & 255;
  }
  return out;
}

interface PngOptions {
  bitDepth?: 8 | 16;
  colorType?: 0 | 2 | 3 | 4 | 6;
  interlaced?: boolean;
  /** Filter id used for every scanline (0 when omitted). */
  filter?: number;
  truncate?: number;
}

/**
 * Builds a PNG whose luminance at (x, y) equals `grayAt(x, y)`, encoded with
 * the requested depth/color type/filter so one visual can be re-encoded many
 * ways in tests.
 */
function buildPng(
  width: number,
  height: number,
  grayAt: (x: number, y: number) => number,
  options: PngOptions = {},
): Uint8Array {
  const bitDepth = options.bitDepth ?? 8;
  const colorType = options.colorType ?? 0;
  const filter = options.filter ?? 0;
  const channels = colorType === 0 || colorType === 4 ? 1 : colorType === 2 || colorType === 6 ? 3 : 1;
  const bytesPerSample = bitDepth / 8;
  const bpp = channels * bytesPerSample;
  const palette = new Uint8Array(256 * 3);
  for (let v = 0; v < 256; v += 1) { palette[v * 3] = v; palette[v * 3 + 1] = v; palette[v * 3 + 2] = v; }

  const ihdr = new Uint8Array(13);
  const view = new DataView(ihdr.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  ihdr[8] = bitDepth;
  ihdr[9] = colorType;
  ihdr[12] = options.interlaced === true ? 1 : 0;

  const previous = new Uint8Array(width * bpp);
  const rows: Uint8Array[] = [];
  for (let y = 0; y < height; y += 1) {
    const raw = new Uint8Array(width * bpp);
    for (let x = 0; x < width; x += 1) {
      const value = grayAt(x, y);
      for (let c = 0; c < channels; c += 1) {
        const base = x * bpp + c * bytesPerSample;
        if (bitDepth === 8) raw[base] = value & 255;
        else { raw[base] = 0; raw[base + 1] = value & 255; }
      }
    }
    rows.push(encodeRow(raw, bpp, filter, previous));
    previous.set(raw);
  }
  const packed = new Uint8Array(rows.reduce((sum, row) => sum + row.length, 0));
  let at = 0;
  for (const row of rows) { packed.set(row, at); at += row.length; }

  const parts: Uint8Array[] = [
    new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
  ];
  if (colorType === 3) parts.push(chunk('PLTE', palette));
  parts.push(chunk('IDAT', deflateSync(packed)));
  parts.push(chunk('IEND', new Uint8Array(0)));
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const png = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) { png.set(part, offset); offset += part.length; }
  return options.truncate !== undefined ? png.slice(0, options.truncate) : png;
}

/** 16x8: left half bright, right half dark -> left columns' bits set. */
const halfBright = (x: number, _y: number): number => (x < 8 ? 200 : 50);
const HALF_BRIGHT_HASH = 'f0f0f0f0f0f0f0f0';
const INVERTED_HASH = '0f0f0f0f0f0f0f0f';

describe('averageHash8x8', () => {
  it('hashes a synthetic 8x8 luminance grid deterministically', () => {
    const gray = new Uint8Array(64);
    for (let x = 0; x < 8; x += 1) for (let y = 0; y < 8; y += 1) gray[y * 8 + x] = x < 4 ? 200 : 50;
    const image: GrayImage = { width: 8, height: 8, gray };
    expect(averageHash8x8(image)).toBe(HALF_BRIGHT_HASH);
    expect(averageHash8x8({ ...image, gray: gray.slice().reverse() })).toBe(INVERTED_HASH);
  });

  it('rejects malformed luminance inputs', () => {
    expect(averageHash8x8({ width: 0, height: 8, gray: new Uint8Array(64) })).toBeUndefined();
    expect(averageHash8x8({ width: 8, height: 8, gray: new Uint8Array(8) })).toBeUndefined();
  });
});

describe('hammingDistance64', () => {
  it('counts differing bits and normalizes case', () => {
    expect(hammingDistance64(HALF_BRIGHT_HASH, HALF_BRIGHT_HASH)).toBe(0);
    expect(hammingDistance64(HALF_BRIGHT_HASH, INVERTED_HASH)).toBe(64);
    expect(hammingDistance64('000000000000000f', '0000000000000000')).toBe(4);
    expect(hammingDistance64('000000000000000F', '0000000000000000')).toBe(4);
  });

  it('returns undefined for malformed hashes', () => {
    expect(hammingDistance64('nope', HALF_BRIGHT_HASH)).toBeUndefined();
    expect(hammingDistance64(HALF_BRIGHT_HASH, 'zzzzzzzzzzzzzzzz')).toBeUndefined();
  });
});

describe('PNG decode + computeImageAHash', () => {
  it('produces the same hash for one visual encoded many different ways', () => {
    const encodings = [
      buildPng(16, 8, halfBright, { colorType: 0 }),
      buildPng(16, 8, halfBright, { colorType: 2 }),
      buildPng(16, 8, halfBright, { colorType: 4 }),
      buildPng(16, 8, halfBright, { colorType: 6 }),
      buildPng(16, 8, halfBright, { colorType: 3 }),
      buildPng(16, 8, halfBright, { colorType: 0, bitDepth: 16 }),
      buildPng(16, 8, halfBright, { colorType: 0, filter: 1 }),
      buildPng(16, 8, halfBright, { colorType: 0, filter: 2 }),
      buildPng(16, 8, halfBright, { colorType: 0, filter: 3 }),
      buildPng(16, 8, halfBright, { colorType: 0, filter: 4 }),
    ];
    const hashes = encodings.map((bytes) => computeImageAHash(bytes, 'image/png'));
    for (const hash of hashes) expect(hash).toBe(HALF_BRIGHT_HASH);
  });

  it('separates clearly different images', () => {
    const a = computeImageAHash(buildPng(16, 8, halfBright), 'image/png');
    const b = computeImageAHash(buildPng(16, 8, (x) => (x < 8 ? 40 : 220)), 'image/png');
    expect(a).toBe(HALF_BRIGHT_HASH);
    expect(b).toBe(INVERTED_HASH);
    expect(hammingDistance64(a!, b!)).toBe(64);
  });

  it('keeps re-encoded variants within the perceptual threshold', () => {
    // Uniform tonal shift (brightness/gamma re-encode): structure preserved, distance 0.
    const original = computeImageAHash(buildPng(32, 16, (x) => (x < 16 ? 200 : 50)), 'image/png');
    const shifted = computeImageAHash(buildPng(32, 16, (x) => (x < 16 ? 170 : 90)), 'image/png');
    expect(original).toBe('f0f0f0f0f0f0f0f0');
    expect(hammingDistance64(original!, shifted!)).toBe(0);

    // A small structural perturbation (one cell nudged across the mean) stays <= 4.
    const bands = [220, 200, 180, 160, 140, 120, 100, 80];
    const base = computeImageAHash(buildPng(32, 8, (x) => bands[Math.floor(x / 4)]!), 'image/png');
    const nudged = computeImageAHash(buildPng(32, 8, (x, y) => {
      const cell = Math.floor(x / 4);
      let value = bands[cell]!;
      if (cell === 5 && y === 0) value += 40;
      if (cell === 4 && y === 0) value -= 40;
      return value;
    }), 'image/png');
    expect(hammingDistance64(base!, nudged!)).toBeLessThanOrEqual(4);
  });

  it('hashes without a declared MIME type by sniffing the signature', () => {
    expect(computeImageAHash(buildPng(16, 8, halfBright))).toBe(HALF_BRIGHT_HASH);
  });

  it('returns undefined outside the supported subset', () => {
    expect(computeImageAHash(new Uint8Array([1, 2, 3]), 'image/png')).toBeUndefined();
    expect(computeImageAHash(buildPng(16, 8, halfBright, { interlaced: true }), 'image/png')).toBeUndefined();
    expect(computeImageAHash(buildPng(16, 8, halfBright, { bitDepth: 8, colorType: 0, truncate: 20 }), 'image/png')).toBeUndefined();
    expect(computeImageAHash(buildPng(16, 8, halfBright), 'video/mp4')).toBeUndefined();
    expect(computeImageAHash(buildPng(40000, 2, halfBright), 'image/png')).toBeUndefined();
    expect(computeImageAHash(buildPng(16, 8, halfBright), 'text/plain')).toBeUndefined();
  });
});

describe('SafeMediaDownloader perceptual hash', () => {
  it('attaches the aHash for decodable images and omits it otherwise', async () => {
    const png = buildPng(16, 8, halfBright);
    const fake = (body: Uint8Array, type: string) => {
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) { controller.enqueue(body); controller.close(); },
      });
      return new Response(stream, { status: 200, headers: { 'content-length': String(body.length), 'content-type': type } });
    };
    const fetchImpl = (async (url: string | URL | Request) => fake(String(url).endsWith('.png') ? png : new Uint8Array([255, 216, 255, 224]), String(url).endsWith('.png') ? 'image/png' : 'image/jpeg')) as unknown as typeof fetch;
    const downloader = new SafeMediaDownloader({ fetchImpl });
    const image = await downloader.download('https://cdn.discordapp.com/a.png');
    expect(image.aHash).toBe(HALF_BRIGHT_HASH);
    const other = await downloader.download('https://cdn.discordapp.com/a.jpg');
    expect(other.aHash).toBeUndefined();
    expect(other.sha256).not.toBe(image.sha256);
  });
});

describe('decodePngCells', () => {
  it('folds every pixel into a non-empty cell', () => {
    const cells = decodePngCells(buildPng(16, 8, halfBright));
    expect(cells).toBeDefined();
    const total = cells!.counts.reduce((sum, count) => sum + count, 0);
    expect(total).toBe(16 * 8);
  });
});
