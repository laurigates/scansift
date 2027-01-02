/**
 * Tests for photo cropping functionality.
 * Following TDD principles - these tests should fail initially.
 */

import { beforeAll, describe, expect, test } from 'bun:test';
import sharp from 'sharp';
import { cropPhoto, MIN_PHOTO_SIZE } from '../../src/server/processing/cropper';

// Test fixtures
let testImageBuffer: Buffer;
let testImageMetadata: { width: number; height: number };

beforeAll(async () => {
  // Create a test image with distinct quadrants (simulating a scanned page with 4 photos)
  // Each quadrant is 800x600, total image is 1600x1200
  testImageBuffer = await sharp({
    create: {
      width: 1600,
      height: 1200,
      channels: 3,
      background: { r: 255, g: 255, b: 255 },
    },
  })
    .composite([
      // Top-left: red tint
      {
        input: await sharp({
          create: {
            width: 700,
            height: 500,
            channels: 3,
            background: { r: 255, g: 200, b: 200 },
          },
        })
          .png()
          .toBuffer(),
        top: 50,
        left: 50,
      },
      // Top-right: green tint
      {
        input: await sharp({
          create: {
            width: 700,
            height: 500,
            channels: 3,
            background: { r: 200, g: 255, b: 200 },
          },
        })
          .png()
          .toBuffer(),
        top: 50,
        left: 850,
      },
      // Bottom-left: blue tint
      {
        input: await sharp({
          create: {
            width: 700,
            height: 500,
            channels: 3,
            background: { r: 200, g: 200, b: 255 },
          },
        })
          .png()
          .toBuffer(),
        top: 650,
        left: 50,
      },
      // Bottom-right: yellow tint
      {
        input: await sharp({
          create: {
            width: 700,
            height: 500,
            channels: 3,
            background: { r: 255, g: 255, b: 200 },
          },
        })
          .png()
          .toBuffer(),
        top: 650,
        left: 850,
      },
    ])
    .jpeg({ quality: 92 })
    .toBuffer();

  const metadata = await sharp(testImageBuffer).metadata();
  testImageMetadata = {
    width: metadata.width || 1600,
    height: metadata.height || 1200,
  };
});

describe('cropPhoto', () => {
  test('should extract a single photo region', async () => {
    const bounds = { x: 50, y: 50, width: 700, height: 500 };
    const { image: result } = await cropPhoto(testImageBuffer, bounds);

    expect(result).toBeInstanceOf(Buffer);
    expect(result.length).toBeGreaterThan(0);

    // Verify extracted dimensions
    const metadata = await sharp(result).metadata();
    expect(metadata.width).toBe(700);
    expect(metadata.height).toBe(500);
  });

  test('keeps the pixels of the scan unchanged', async () => {
    const { data: noise } = await sharp({
      create: {
        width: 300,
        height: 300,
        channels: 3,
        background: 'white',
        noise: { type: 'gaussian', mean: 128, sigma: 40 },
      },
    })
      .raw()
      .toBuffer({ resolveWithObject: true });
    const scan = await sharp(noise, { raw: { width: 300, height: 300, channels: 3 } })
      .png()
      .toBuffer();

    const { image } = await cropPhoto(scan, { x: 20, y: 30, width: 200, height: 150 });

    const expected = await sharp(scan)
      .extract({ left: 20, top: 30, width: 200, height: 150 })
      .raw()
      .toBuffer();
    expect((await sharp(image).raw().toBuffer()).equals(expected)).toBe(true);
  });

  test('returns the clamped bounds with the image', async () => {
    const { bounds } = await cropPhoto(testImageBuffer, {
      x: 1400,
      y: 1000,
      width: 400,
      height: 300,
    });

    expect(bounds).toEqual({ x: 1400, y: 1000, width: 200, height: 200 });
  });

  test('should handle bounds at edge of image', async () => {
    const bounds = {
      x: testImageMetadata.width - 200,
      y: testImageMetadata.height - 150,
      width: 200,
      height: 150,
    };

    const { image: result } = await cropPhoto(testImageBuffer, bounds);

    const metadata = await sharp(result).metadata();
    expect(metadata.width).toBe(200);
    expect(metadata.height).toBe(150);
  });

  test('should clamp bounds that extend beyond image edges', async () => {
    // Bounds extend beyond right and bottom edges
    const bounds = {
      x: testImageMetadata.width - 100,
      y: testImageMetadata.height - 100,
      width: 300, // Extends 200px beyond edge
      height: 300, // Extends 200px beyond edge
    };

    const { image: result } = await cropPhoto(testImageBuffer, bounds);

    // Should be clamped to available space
    const metadata = await sharp(result).metadata();
    expect(metadata.width).toBeLessThanOrEqual(100);
    expect(metadata.height).toBeLessThanOrEqual(100);
  });

  test('should handle bounds starting beyond image edges', async () => {
    // Starting position is beyond the image
    const bounds = {
      x: testImageMetadata.width + 100,
      y: testImageMetadata.height + 100,
      width: 200,
      height: 200,
    };

    // Should return null or throw error for completely invalid bounds
    await expect(cropPhoto(testImageBuffer, bounds)).rejects.toThrow();
  });

  test('should reject negative bounds', async () => {
    const bounds = { x: -50, y: -50, width: 200, height: 200 };

    // Should clamp negative positions to 0 or throw error
    await expect(cropPhoto(testImageBuffer, bounds)).rejects.toThrow();
  });

  test('should reject very small regions below minimum size', async () => {
    const bounds = {
      x: 100,
      y: 100,
      width: MIN_PHOTO_SIZE - 1,
      height: MIN_PHOTO_SIZE - 1,
    };

    await expect(cropPhoto(testImageBuffer, bounds)).rejects.toThrow(/too small/i);
  });

  test('should accept regions at minimum size threshold', async () => {
    const bounds = {
      x: 100,
      y: 100,
      width: MIN_PHOTO_SIZE,
      height: MIN_PHOTO_SIZE,
    };

    const { image: result } = await cropPhoto(testImageBuffer, bounds);

    expect(result).toBeInstanceOf(Buffer);
    const metadata = await sharp(result).metadata();
    expect(metadata.width).toBe(MIN_PHOTO_SIZE);
    expect(metadata.height).toBe(MIN_PHOTO_SIZE);
  });

  test('should reject invalid image buffer', async () => {
    const invalidBuffer = Buffer.from('not an image');
    const bounds = { x: 0, y: 0, width: 100, height: 100 };

    await expect(cropPhoto(invalidBuffer, bounds)).rejects.toThrow();
  });

  test('should reject empty buffer', async () => {
    const emptyBuffer = Buffer.alloc(0);
    const bounds = { x: 0, y: 0, width: 100, height: 100 };

    await expect(cropPhoto(emptyBuffer, bounds)).rejects.toThrow();
  });
});

describe('Performance', () => {
  test('should process single crop quickly', async () => {
    const bounds = { x: 50, y: 50, width: 700, height: 500 };

    const startTime = performance.now();
    await cropPhoto(testImageBuffer, bounds);
    const duration = performance.now() - startTime;

    expect(duration).toBeLessThan(500); // Should complete within 500ms
  });
});
