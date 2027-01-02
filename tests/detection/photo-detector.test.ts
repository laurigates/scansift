import { beforeAll, describe, expect, test } from 'bun:test';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import sharp from 'sharp';
import { detectPhotos } from '../../src/server/detection/photo-detector';
import { PERFORMANCE } from '../../src/shared/constants';

const FIXTURES_DIR = join(import.meta.dir, '..', 'fixtures', 'detection');

const SCAN_WIDTH = 2550;
const SCAN_HEIGHT = 3300;
const TEST_DPI = 300;
const PHOTO_W = 900;
const PHOTO_H = 1200;
const DETECTION_BUDGET_MS = PERFORMANCE.MAX_DETECTION_TIME_SECONDS * 1000;
const PHOTO_COLOR = { r: 30, g: 30, b: 30 };

async function darkRect(width: number, height: number): Promise<Buffer> {
  return await sharp({
    create: { width, height, channels: 3, background: PHOTO_COLOR },
  })
    .png()
    .toBuffer();
}

async function composeScan(
  photos: { x: number; y: number; w: number; h: number }[],
  width = SCAN_WIDTH,
  height = SCAN_HEIGHT,
): Promise<Buffer> {
  const composites = await Promise.all(
    photos.map(async (p) => ({
      input: await darkRect(p.w, p.h),
      top: p.y,
      left: p.x,
    })),
  );
  return await sharp({
    create: { width, height, channels: 3, background: { r: 255, g: 255, b: 255 } },
  })
    .composite(composites)
    .jpeg({ quality: 92 })
    .toBuffer();
}

let singlePhotoScan: Buffer;
let twoPhotoTopRowScan: Buffer;
let columnScan: Buffer;
let fourPhotoScan: Buffer;
let stripScan: Buffer;
let fourThreeScan: Buffer;
let emptyScan: Buffer;
let undersizePhotoScan: Buffer;
let tinyImage: Buffer;

beforeAll(async () => {
  await mkdir(FIXTURES_DIR, { recursive: true });

  singlePhotoScan = await composeScan([
    { x: (SCAN_WIDTH - PHOTO_W) / 2, y: (SCAN_HEIGHT - PHOTO_H) / 2, w: PHOTO_W, h: PHOTO_H },
  ]);

  twoPhotoTopRowScan = await composeScan([
    { x: 200, y: 200, w: PHOTO_W, h: PHOTO_H },
    { x: SCAN_WIDTH - PHOTO_W - 200, y: 200, w: PHOTO_W, h: PHOTO_H },
  ]);

  columnScan = await composeScan([
    { x: 200, y: 200, w: PHOTO_W, h: PHOTO_H },
    { x: 200, y: SCAN_HEIGHT - PHOTO_H - 200, w: PHOTO_W, h: PHOTO_H },
  ]);

  fourPhotoScan = await composeScan([
    { x: 200, y: 200, w: PHOTO_W, h: PHOTO_H },
    { x: SCAN_WIDTH - PHOTO_W - 200, y: 200, w: PHOTO_W, h: PHOTO_H },
    { x: 200, y: SCAN_HEIGHT - PHOTO_H - 200, w: PHOTO_W, h: PHOTO_H },
    { x: SCAN_WIDTH - PHOTO_W - 200, y: SCAN_HEIGHT - PHOTO_H - 200, w: PHOTO_W, h: PHOTO_H },
  ]);

  stripScan = await composeScan([{ x: 275, y: 1450, w: 2000, h: 400 }]);

  fourThreeScan = await composeScan([{ x: 575, y: 1050, w: 1400, h: 1050 }]);

  emptyScan = await sharp({
    create: {
      width: SCAN_WIDTH,
      height: SCAN_HEIGHT,
      channels: 3,
      background: { r: 255, g: 255, b: 255 },
    },
  })
    .jpeg({ quality: 92 })
    .toBuffer();

  undersizePhotoScan = await composeScan([{ x: 1075, y: 1450, w: 400, h: 400 }]);

  tinyImage = await sharp({
    create: { width: 500, height: 500, channels: 3, background: { r: 255, g: 255, b: 255 } },
  })
    .jpeg({ quality: 92 })
    .toBuffer();
});

describe('detectPhotos validation', () => {
  test('rejects unsupported DPI values', async () => {
    await expect(detectPhotos(emptyScan, 250)).rejects.toThrow(/Invalid DPI/);
  });

  test('accepts every documented DPI value', async () => {
    for (const dpi of [100, 150, 200, 300, 600, 1200]) {
      await expect(detectPhotos(emptyScan, dpi)).resolves.toBeDefined();
    }
  });

  test('rejects non-image buffers', async () => {
    await expect(detectPhotos(Buffer.from('not an image'), TEST_DPI)).rejects.toThrow(
      /Photo detection failed/,
    );
  });

  test('rejects empty buffers', async () => {
    await expect(detectPhotos(Buffer.alloc(0), TEST_DPI)).rejects.toThrow(/Photo detection failed/);
  });
});

describe('detectPhotos size filtering', () => {
  test('returns empty result when image is below minimum photo size', async () => {
    const result = await detectPhotos(tinyImage, TEST_DPI);

    expect(result.photos).toEqual([]);
    expect(result.warnings).toBeDefined();
    expect(result.warnings?.[0]).toMatch(/No photos detected/i);
  });

  test('does not return regions for photos smaller than the minimum size threshold', async () => {
    const result = await detectPhotos(undersizePhotoScan, TEST_DPI);

    for (const photo of result.photos) {
      expect(photo.bounds.width).toBeGreaterThanOrEqual(2 * TEST_DPI);
      expect(photo.bounds.height).toBeGreaterThanOrEqual(2 * TEST_DPI);
    }
  });

  test('returns processingTime as a non-negative number', async () => {
    const result = await detectPhotos(singlePhotoScan, TEST_DPI);

    expect(typeof result.processingTime).toBe('number');
    expect(result.processingTime).toBeGreaterThanOrEqual(0);
  });
});

describe('detectPhotos result shape', () => {
  test('returns an object with photos, processingTime, and warnings', async () => {
    const result = await detectPhotos(singlePhotoScan, TEST_DPI);

    expect(result).toHaveProperty('photos');
    expect(result).toHaveProperty('processingTime');
    expect(result).toHaveProperty('warnings');
    expect(Array.isArray(result.photos)).toBe(true);
    expect(Array.isArray(result.warnings)).toBe(true);
  });

  test('reports the dimensions of the scan the bounds are measured in', async () => {
    const result = await detectPhotos(singlePhotoScan, TEST_DPI);

    expect(result.imageDimensions).toEqual({ width: SCAN_WIDTH, height: SCAN_HEIGHT });
  });

  test('caps the number of returned regions at four', async () => {
    const result = await detectPhotos(fourPhotoScan, TEST_DPI);

    expect(result.photos.length).toBeLessThanOrEqual(4);
  });

  test('caps results at four for a top-row two-photo scan', async () => {
    const result = await detectPhotos(twoPhotoTopRowScan, TEST_DPI);

    expect(result.photos.length).toBeLessThanOrEqual(4);
    for (const photo of result.photos) {
      expect(photo.bounds.width).toBeGreaterThan(0);
      expect(photo.bounds.height).toBeGreaterThan(0);
    }
  });

  test('every returned region carries a valid grid position and confidence', async () => {
    const result = await detectPhotos(fourPhotoScan, TEST_DPI);
    const validPositions = new Set(['top-left', 'top-right', 'bottom-left', 'bottom-right']);

    for (const photo of result.photos) {
      expect(validPositions.has(photo.position)).toBe(true);
      expect(photo.confidence).toBeGreaterThan(0);
      expect(photo.confidence).toBeLessThanOrEqual(1);
      expect(photo.bounds.width).toBeGreaterThan(0);
      expect(photo.bounds.height).toBeGreaterThan(0);
    }
  });

  test('confidence falls within the documented 0.6 to 0.8 range', async () => {
    const result = await detectPhotos(singlePhotoScan, TEST_DPI);

    for (const photo of result.photos) {
      expect(photo.confidence).toBeGreaterThanOrEqual(0.6);
      expect(photo.confidence).toBeLessThanOrEqual(0.8);
    }
  });

  test('a 4:3 aspect ratio receives the higher 0.8 confidence', async () => {
    const result = await detectPhotos(fourThreeScan, TEST_DPI);

    expect(result.photos.length).toBeGreaterThanOrEqual(1);
    const top = result.photos[0];
    expect(top).toBeDefined();
    if (top) {
      expect(top.confidence).toBe(0.8);
    }
  });

  test('a 5:1 strip never scores higher than a 4:3 photo', async () => {
    const stripResult = await detectPhotos(stripScan, TEST_DPI);
    const fourThreeResult = await detectPhotos(fourThreeScan, TEST_DPI);

    const stripBest = stripResult.photos[0]?.confidence ?? 0;
    const fourThreeBest = fourThreeResult.photos[0]?.confidence ?? 0;

    expect(fourThreeBest).toBeGreaterThanOrEqual(stripBest);
  });
});

describe('detectPhotos performance', () => {
  test('a 4-photo 300-DPI scan completes within twice the budget', async () => {
    const start = performance.now();
    await detectPhotos(fourPhotoScan, TEST_DPI);
    const elapsed = performance.now() - start;

    if (elapsed > DETECTION_BUDGET_MS) {
      console.warn(
        `[photo-detector] 4-photo detection took ${elapsed.toFixed(0)}ms ` +
          `(budget ${DETECTION_BUDGET_MS}ms)`,
      );
    }

    expect(elapsed).toBeLessThan(DETECTION_BUDGET_MS * 2);
  });
});

const BOUNDS_TOLERANCE_PX = 15;

function expectBoundsNear(
  actual: { x: number; y: number; width: number; height: number } | undefined,
  expected: { x: number; y: number; width: number; height: number },
  tolerance = BOUNDS_TOLERANCE_PX,
): void {
  expect(actual).toBeDefined();
  if (!actual) return;
  expect(Math.abs(actual.x - expected.x)).toBeLessThanOrEqual(tolerance);
  expect(Math.abs(actual.y - expected.y)).toBeLessThanOrEqual(tolerance);
  expect(Math.abs(actual.width - expected.width)).toBeLessThanOrEqual(tolerance);
  expect(Math.abs(actual.height - expected.height)).toBeLessThanOrEqual(tolerance);
}

describe('detectPhotos grid assignment', () => {
  const left = 200;
  const right = SCAN_WIDTH - PHOTO_W - 200;
  const top = 200;
  const bottom = SCAN_HEIGHT - PHOTO_H - 200;

  test('returns one region centered for a single-photo scan with bounds matching the photo', async () => {
    const result = await detectPhotos(singlePhotoScan, TEST_DPI);

    expect(result.photos).toHaveLength(1);
    expectBoundsNear(result.photos[0]?.bounds, {
      x: (SCAN_WIDTH - PHOTO_W) / 2,
      y: (SCAN_HEIGHT - PHOTO_H) / 2,
      width: PHOTO_W,
      height: PHOTO_H,
    });
    // A photo centred on both midlines takes the first grid slot.
    expect(result.photos[0]?.position).toBe('top-left');
    expect(result.warnings).toEqual([]);
  });

  test('returns two regions with positions top-left and top-right for a top-row scan', async () => {
    const result = await detectPhotos(twoPhotoTopRowScan, TEST_DPI);

    expect(result.photos.map((p) => p.position)).toEqual(['top-left', 'top-right']);
    expectBoundsNear(result.photos[0]?.bounds, {
      x: left,
      y: top,
      width: PHOTO_W,
      height: PHOTO_H,
    });
    expectBoundsNear(result.photos[1]?.bounds, {
      x: right,
      y: top,
      width: PHOTO_W,
      height: PHOTO_H,
    });
  });

  test('returns two regions with positions top-left and bottom-left for a column scan', async () => {
    const result = await detectPhotos(columnScan, TEST_DPI);

    expect(result.photos.map((p) => p.position)).toEqual(['top-left', 'bottom-left']);
    expectBoundsNear(result.photos[0]?.bounds, {
      x: left,
      y: top,
      width: PHOTO_W,
      height: PHOTO_H,
    });
    expectBoundsNear(result.photos[1]?.bounds, {
      x: left,
      y: bottom,
      width: PHOTO_W,
      height: PHOTO_H,
    });
  });

  test('returns four regions covering all four grid positions exactly once for a 2x2 scan', async () => {
    const result = await detectPhotos(fourPhotoScan, TEST_DPI);

    expect(result.photos.map((p) => p.position)).toEqual([
      'top-left',
      'top-right',
      'bottom-left',
      'bottom-right',
    ]);
    const expected = [
      { x: left, y: top },
      { x: right, y: top },
      { x: left, y: bottom },
      { x: right, y: bottom },
    ];
    for (const [i, origin] of expected.entries()) {
      expectBoundsNear(result.photos[i]?.bounds, { ...origin, width: PHOTO_W, height: PHOTO_H });
    }
  });

  test('a photo whose centre is a few pixels past both midlines still takes the first slot', async () => {
    const offCentreScan = await composeScan([
      {
        x: (SCAN_WIDTH - PHOTO_W) / 2 + 10,
        y: (SCAN_HEIGHT - PHOTO_H) / 2 + 10,
        w: PHOTO_W,
        h: PHOTO_H,
      },
    ]);

    const result = await detectPhotos(offCentreScan, TEST_DPI);

    expect(result.photos.map((p) => p.position)).toEqual(['top-left']);
  });

  test('assigns distinct positions when two photos fall in the same quadrant', async () => {
    const stackedScan = await composeScan([
      { x: 200, y: 100, w: 700, h: 700 },
      { x: 200, y: 1150, w: 700, h: 700 },
    ]);

    const result = await detectPhotos(stackedScan, TEST_DPI);

    expect(result.photos.map((p) => p.position)).toEqual(['top-left', 'bottom-left']);
    expectBoundsNear(result.photos[0]?.bounds, { x: 200, y: 100, width: 700, height: 700 });
    expectBoundsNear(result.photos[1]?.bounds, { x: 200, y: 1150, width: 700, height: 700 });
  });

  test('returns an empty array for a blank white scan with no photos', async () => {
    const result = await detectPhotos(emptyScan, TEST_DPI);

    expect(result.photos).toEqual([]);
    expect(result.warnings[0]).toMatch(/No photos detected/i);
  });
});

interface SceneRect {
  x: number;
  y: number;
  w: number;
  h: number;
  /** Clockwise placement angle in degrees; x/y/w/h then describe the unrotated rectangle. */
  angle?: number;
  /** Grey level at a point of the photo, from its own top-left corner. Default: dark. */
  grey?: (px: number, py: number) => number;
}

/**
 * Render a scan pixel by pixel: a bed shaded by `bed`, photos on top, and
 * seeded noise of +/-`noise` grey levels. Coordinates are pixels at `dpi`.
 */
async function renderScan(
  photos: SceneRect[],
  options: {
    width?: number;
    height?: number;
    noise?: number;
    bed?: (x: number, y: number) => number;
  } = {},
): Promise<Buffer> {
  const { width = SCAN_WIDTH, height = SCAN_HEIGHT, noise = 3, bed = () => 250 } = options;
  const data = Buffer.alloc(width * height);
  const placed = photos.map((p) => {
    const radians = ((p.angle ?? 0) * Math.PI) / 180;
    return { ...p, cos: Math.cos(radians), sin: Math.sin(radians) };
  });
  let state = 7;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let level = bed(x, y);
      for (const p of placed) {
        const dx = x + 0.5 - (p.x + p.w / 2);
        const dy = y + 0.5 - (p.y + p.h / 2);
        const px = dx * p.cos + dy * p.sin + p.w / 2;
        const py = -dx * p.sin + dy * p.cos + p.h / 2;
        if (px >= 0 && px < p.w && py >= 0 && py < p.h) {
          level = p.grey ? p.grey(px, py) : 40;
        }
      }
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      level += ((state / 2 ** 32) * 2 - 1) * noise;
      data[y * width + x] = Math.max(0, Math.min(255, Math.round(level)));
    }
  }
  return await sharp(data, { raw: { width, height, channels: 1 } })
    .jpeg({ quality: 92 })
    .toBuffer();
}

/**
 * Every expected photo is found once and nothing else is. The tolerance is
 * BOUNDS_TOLERANCE_PX, or the same physical length above 300 DPI.
 */
async function expectDetected(
  scan: Buffer,
  expected: { x: number; y: number; w: number; h: number }[],
  dpi = TEST_DPI,
): Promise<void> {
  const tolerance = BOUNDS_TOLERANCE_PX * Math.max(1, dpi / TEST_DPI);
  const byOrigin = (a: { x: number; y: number }, b: { x: number; y: number }) =>
    a.y - b.y || a.x - b.x;
  const result = await detectPhotos(scan, dpi);
  const bounds = result.photos.map((p) => p.bounds);
  const summary = JSON.stringify(bounds);

  expect(`${bounds.length} regions: ${summary}`).toStartWith(`${expected.length} regions`);
  for (const want of [...expected].sort(byOrigin)) {
    const match = bounds.find(
      (b) => Math.abs(b.x - want.x) <= tolerance && Math.abs(b.y - want.y) <= tolerance,
    );
    expectBoundsNear(match, { x: want.x, y: want.y, width: want.w, height: want.h }, tolerance);
  }
}

describe('detectPhotos segmentation (#93)', () => {
  test('separates two photos stacked with a 100 px gap', async () => {
    const photos = [
      { x: 200, y: 100, w: 700, h: 700 },
      { x: 200, y: 900, w: 700, h: 700 },
    ];
    await expectDetected(await composeScan(photos), photos);
  });

  test('separates four photos with 30 px gaps', async () => {
    const photos = [
      { x: 200, y: 200, w: 900, h: 1200 },
      { x: 1130, y: 200, w: 900, h: 1200 },
      { x: 200, y: 1430, w: 900, h: 1200 },
      { x: 1130, y: 1430, w: 900, h: 1200 },
    ];
    await expectDetected(await composeScan(photos), photos);
  });

  test('keeps photos of exactly the minimum size', async () => {
    const photos = [
      { x: 200, y: 100, w: 600, h: 600 },
      { x: 201, y: 1000, w: 600, h: 600 },
    ];
    await expectDetected(await composeScan(photos), photos);
  });

  test('bounds photos of different sizes in one row and one column separately', async () => {
    const photos = [
      { x: 150, y: 150, w: 900, h: 1300 },
      { x: 1300, y: 150, w: 1000, h: 1100 },
      { x: 150, y: 1700, w: 750, h: 700 },
    ];
    await expectDetected(await composeScan(photos), photos);
  });

  test('finds a pinwheel layout that no straight cut across the scan separates', async () => {
    const photos = [
      { x: 150, y: 150, w: 1300, h: 800 },
      { x: 1550, y: 150, w: 800, h: 1300 },
      { x: 1050, y: 1550, w: 1300, h: 800 },
      { x: 150, y: 1050, w: 800, h: 1300 },
    ];
    await expectDetected(await composeScan(photos), photos);
  });

  test('finds skewed photos whose bounding boxes overlap', async () => {
    const photos = [
      { x: 400, y: 300, w: 800, h: 1200, angle: 15 },
      { x: 1290, y: 300, w: 800, h: 1200, angle: 15 },
    ];
    const boxWidth = 800 * Math.cos(Math.PI / 12) + 1200 * Math.sin(Math.PI / 12);
    const boxHeight = 800 * Math.sin(Math.PI / 12) + 1200 * Math.cos(Math.PI / 12);
    await expectDetected(
      await renderScan(photos),
      photos.map((p) => ({
        x: p.x + (p.w - boxWidth) / 2,
        y: p.y + (p.h - boxHeight) / 2,
        w: boxWidth,
        h: boxHeight,
      })),
    );
  });

  test('finds a light photo on a white bed', async () => {
    const photo = { x: 500, y: 600, w: 1200, h: 900, grey: () => 236 };
    await expectDetected(await renderScan([photo]), [photo]);
  });

  test('finds a white-bordered print that is mostly near-white, by its outline', async () => {
    const photo = {
      x: 500,
      y: 600,
      w: 1200,
      h: 900,
      // 240 border around a near-white picture with one dark figure
      grey: (px: number, py: number) =>
        px > 500 && px < 620 && py > 300 && py < 700
          ? 60
          : px > 60 && px < 1140 && py > 60 && py < 840
            ? 246
            : 236,
    };
    await expectDetected(await renderScan([photo]), [photo]);
  });

  test('keeps the sky of a photo whose top edge fades into the bed', async () => {
    const photo = {
      x: 500,
      y: 600,
      w: 1200,
      h: 900,
      // overexposed sky: bed level in the middle of the top edge, darker towards the sides
      grey: (px: number, py: number) =>
        py > 600 ? 70 : 250 - (py / 600) * 90 - (Math.abs(px - 600) / 600) * 40,
    };
    await expectDetected(await renderScan([photo]), [photo]);
  });

  test('ignores a lid shadow that fades in from two borders', async () => {
    const photos = [
      { x: 300, y: 300, w: 900, h: 1200 },
      { x: 1400, y: 300, w: 900, h: 1200 },
    ];
    const bed = (x: number, y: number) =>
      250 - 110 * Math.max(0, 1 - x / 150) - 60 * Math.max(0, 1 - y / 150);
    await expectDetected(await renderScan(photos, { bed }), photos);
  });

  test('ignores hard-edged dark strips along every border', async () => {
    const photos = [
      { x: 300, y: 300, w: 900, h: 1200 },
      { x: 1400, y: 300, w: 900, h: 1200 },
    ];
    const bed = (x: number, y: number) =>
      x < 45 || y < 45 || x >= SCAN_WIDTH - 45 || y >= SCAN_HEIGHT - 45 ? 90 : 250;
    await expectDetected(await renderScan(photos, { bed }), photos);
  });

  test('ignores a background that darkens across the whole bed', async () => {
    const photos = [
      { x: 300, y: 300, w: 900, h: 1200 },
      { x: 1400, y: 1800, w: 900, h: 1200, grey: () => 150 },
    ];
    const bed = (x: number, y: number) => 250 - 30 * (x / SCAN_WIDTH) - 30 * (y / SCAN_HEIGHT);
    await expectDetected(await renderScan(photos, { bed }), photos);
  });

  test('finds photos that touch a border or a corner', async () => {
    const photos = [
      { x: 0, y: 0, w: 900, h: 1200 },
      { x: SCAN_WIDTH - 1200, y: 1500, w: 1200, h: 900 },
    ];
    await expectDetected(await composeScan(photos), photos);
  });

  test('finds a photo that covers most of the border', async () => {
    const photo = {
      x: 0,
      y: 0,
      w: 2400,
      h: 3000,
      grey: (px: number, py: number) => 110 + 80 * Math.sin(px / 90) * Math.cos(py / 130),
    };
    await expectDetected(await renderScan([photo]), [photo]);
  });

  test('finds photos on a dark bed', async () => {
    const photos = [
      { x: 200, y: 200, w: 900, h: 1200, grey: () => 170 },
      { x: 1300, y: 200, w: 900, h: 1200, grey: () => 120 },
    ];
    await expectDetected(await renderScan(photos, { bed: () => 20 }), photos);
  });

  for (const dpi of [100, 150, 200, 600]) {
    test(`scales bounds back to the scan at ${dpi} DPI`, async () => {
      const inch = (value: number) => Math.round(value * dpi);
      const photos = [
        { x: inch(0.5), y: inch(0.5), w: inch(3), h: inch(4) },
        { x: inch(3.9), y: inch(0.5), w: inch(3), h: inch(4) },
      ];
      await expectDetected(await composeScan(photos, inch(8.5), inch(6)), photos, dpi);
    });
  }

  test('works on a downscaled copy at 1200 DPI, not on a full-resolution one', async () => {
    const width = 6000;
    const height = 6000;
    const photo = { x: 1200, y: 1200, w: 3000, h: 3600 };
    const scan = await composeScan([photo], width, height);
    const largest: number[] = [];
    const original = sharp.prototype.toBuffer;
    sharp.prototype.toBuffer = async function (this: sharp.Sharp, ...args: unknown[]) {
      const output = await original.apply(this, args as never);
      const data = Buffer.isBuffer(output) ? output : (output as { data: Buffer }).data;
      largest.push(data.length);
      return output;
    } as typeof original;
    try {
      await expectDetected(scan, [photo], 1200);
    } finally {
      sharp.prototype.toBuffer = original;
    }

    // 500 x 500 px at 100 DPI, three channels
    expect(Math.max(...largest)).toBeLessThanOrEqual(500 * 500 * 3);
  });

  test('warns when more than four photos are found and returns the four largest', async () => {
    const photos = [0, 1, 2, 3, 4].map((i) => ({
      x: 150 + (i % 2) * 1100,
      y: 100 + Math.floor(i / 2) * 1050,
      w: i === 4 ? 650 : 900,
      h: i === 4 ? 650 : 900,
    }));
    const result = await detectPhotos(await composeScan(photos), TEST_DPI);

    expect(result.photos.map((p) => p.bounds.width > 800)).toEqual([true, true, true, true]);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings?.[0]).toMatch(/5 photos.*not saved: x=1\d\d, y=2[12]\d\d/);
  });

  test('warns about a region skipped for being under the minimum size', async () => {
    const result = await detectPhotos(undersizePhotoScan, TEST_DPI);

    expect(result.photos).toEqual([]);
    expect(result.warnings?.[0]).toMatch(/No photos detected/);
    expect(result.warnings?.[1]).toMatch(/smaller than 2 x 2 inches/);
  });

  test('warns when a region is not a rectangle, as when photos touch', async () => {
    const result = await detectPhotos(
      await composeScan([
        { x: 200, y: 200, w: 900, h: 1200 },
        { x: 1100, y: 200, w: 900, h: 700 },
      ]),
      TEST_DPI,
    );

    expect(result.photos).toHaveLength(1);
    expect(result.warnings?.[0]).toMatch(/not rectangular/);
  });

  test('separates photos joined by a hair across the gap', async () => {
    const row = [
      { x: 200, y: 200, w: 900, h: 900 },
      { x: 1250, y: 200, w: 900, h: 900 },
      { x: 200, y: 1250, w: 900, h: 900 },
    ];
    const hairs = [
      { x: 1000, y: 600, w: 400, h: 9 },
      { x: 600, y: 1000, w: 9, h: 400 },
    ];
    await expectDetected(await composeScan([...row, ...hairs]), row);
  });

  test('ignores dust without a warning', async () => {
    const photo = { x: 400, y: 400, w: 900, h: 1200 };
    const dust = [0, 1, 2, 3, 4, 5].map((i) => ({
      x: 1500 + i * 97,
      y: 500 + i * 311,
      w: 9,
      h: 9,
    }));
    const scan = await composeScan([photo, ...dust]);
    await expectDetected(scan, [photo]);
    expect((await detectPhotos(scan, TEST_DPI)).warnings).toEqual([]);
  });
});
