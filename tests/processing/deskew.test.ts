/**
 * Tests for skew angle estimation.
 */

import { describe, expect, test } from 'bun:test';
import sharp from 'sharp';
import { estimateSkewAngle } from '../../src/server/processing/deskew';
import { enhancePhoto } from '../../src/server/processing/enhancer';

const WHITE = { r: 255, g: 255, b: 255 };

/**
 * A 1000x800 white scan holding one 600x400 photo rotated clockwise by `degrees`.
 * The photo is a dark frame around a mid-grey block, so it has edges on its
 * outline and inside it.
 */
async function scanWithPhotoRotatedBy(degrees: number): Promise<Buffer> {
  const inner = await sharp({
    create: { width: 300, height: 150, channels: 3, background: { r: 150, g: 150, b: 150 } },
  })
    .png()
    .toBuffer();

  const photo = await sharp({
    create: { width: 600, height: 400, channels: 3, background: { r: 40, g: 50, b: 60 } },
  })
    .composite([{ input: inner, left: 100, top: 80 }])
    .png()
    .toBuffer();

  const rotated = await sharp(photo)
    .rotate(degrees, { background: { ...WHITE, alpha: 1 } })
    .png()
    .toBuffer();

  return sharp({ create: { width: 1000, height: 800, channels: 3, background: WHITE } })
    .composite([{ input: rotated, gravity: 'centre' }])
    .jpeg({ quality: 90 })
    .toBuffer();
}

/**
 * A 1000x800 white scan holding one 600x400 photo filled with blobby texture
 * (upscaled seeded noise), rotated clockwise by `degrees`. The content has
 * edges in every direction and far more edge pixels than the outline has.
 */
async function scanWithTexturedPhotoRotatedBy(degrees: number, seed: number): Promise<Buffer> {
  let state = seed;
  const next = () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
  const noise = Buffer.alloc(75 * 50 * 3);
  for (let i = 0; i < noise.length; i++) {
    noise[i] = 40 + Math.floor(next() * 180);
  }

  const rotated = await sharp(noise, { raw: { width: 75, height: 50, channels: 3 } })
    .resize(600, 400, { kernel: 'cubic' })
    .png()
    .toBuffer()
    .then((photo) =>
      sharp(photo)
        .rotate(degrees, { background: { ...WHITE, alpha: 1 } })
        .png()
        .toBuffer(),
    );

  return sharp({ create: { width: 1000, height: 800, channels: 3, background: WHITE } })
    .composite([{ input: rotated, gravity: 'centre' }])
    .jpeg({ quality: 90 })
    .toBuffer();
}

type Content = 'blobs' | 'stripes' | 'tilted' | 'bordered';

/**
 * The crop the photo detector makes of a photo lying at `degrees` (clockwise)
 * on a near-white bed: its upright bounding box, with `neighbour` also the
 * corner of a second photo beside it. Contents, all seeded by `seed`:
 * - blobs: dark to light circles
 * - stripes: strong parallel lines at 13 degrees to the photo
 * - tilted: one light rectangle at 9 degrees on a plain dark backdrop
 * - bordered: a white print border around stripes
 */
async function tightCrop(options: {
  degrees: number;
  content: Content;
  width?: number;
  height?: number;
  seed?: number;
  neighbour?: boolean;
}): Promise<Buffer> {
  const { degrees, content, width = 400, height = 600, seed = 1, neighbour = false } = options;
  let state = seed;
  const next = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
  const grey = (level: number) => `rgb(${level},${level},${level})`;
  const stripes = Array.from(
    { length: 40 },
    (_, i) =>
      `<rect x="-1000" y="${i * 50 - 1000}" width="2000" height="25" fill="${grey(60)}" transform="rotate(13)"/>`,
  ).join('');
  const inner = {
    blobs: () =>
      Array.from(
        { length: 120 },
        () =>
          `<circle cx="${(next() - 0.5) * width}" cy="${(next() - 0.5) * height}" r="${10 + next() * 50}" fill="${grey(Math.round(40 + next() * 170))}"/>`,
      ).join(''),
    stripes: () => stripes,
    tilted: () =>
      `<rect x="-120" y="-180" width="240" height="360" fill="${grey(200)}" transform="rotate(9)"/>`,
    bordered: () => stripes,
  }[content]();
  const ground = { blobs: 120, stripes: 170, tilted: 50, bordered: 170 }[content];
  const border = content === 'bordered' ? 20 : 0;

  const radians = (Math.abs(degrees) * Math.PI) / 180;
  const boxWidth = Math.round(width * Math.cos(radians) + height * Math.sin(radians));
  const boxHeight = Math.round(width * Math.sin(radians) + height * Math.cos(radians));
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${boxWidth}" height="${boxHeight}">
    <defs><clipPath id="c"><rect x="${border - width / 2}" y="${border - height / 2}"
      width="${width - 2 * border}" height="${height - 2 * border}"/></clipPath></defs>
    <rect width="100%" height="100%" fill="${grey(248)}"/>
    <g transform="translate(${boxWidth / 2} ${boxHeight / 2}) rotate(${degrees})">
      <rect x="${-width / 2}" y="${-height / 2}" width="${width}" height="${height}" fill="${grey(225)}"/>
      <g clip-path="url(#c)"><rect x="-500" y="-500" width="1000" height="1000" fill="${grey(ground)}"/>${inner}</g>
      ${neighbour ? `<rect x="${width / 2 + 12}" y="${-height / 2}" width="${width}" height="${height}" fill="${grey(90)}"/>` : ''}
    </g></svg>`;
  return await sharp(Buffer.from(svg)).jpeg({ quality: 92 }).toBuffer();
}

const CONTENTS: Content[] = ['blobs', 'stripes', 'tilted', 'bordered'];

describe('estimateSkewAngle on crops that fit the photo (#108)', () => {
  for (const content of CONTENTS) {
    test(`straightens ${content} content over the whole supported range`, async () => {
      for (const degrees of [-30, -26.3, -18, -12.4, -6, 2.5, 9, 14.7, 21, 28.2, 30]) {
        const angle = await estimateSkewAngle(await tightCrop({ degrees, content }));

        expect(`${degrees}: ${Math.abs(angle + degrees) <= 0.5 ? 'ok' : angle}`).toBe(
          `${degrees}: ok`,
        );
      }
    });

    test(`leaves a straight photo with ${content} content alone`, async () => {
      for (const [width, height] of [
        [400, 600],
        [600, 400],
        [500, 500],
      ] as const) {
        expect(
          await estimateSkewAngle(await tightCrop({ degrees: 0, content, width, height })),
        ).toBe(0);
      }
    });
  }

  test('ignores the corner of a neighbouring photo in the crop', async () => {
    for (const degrees of [-22, -11, 11, 22]) {
      const crop = await tightCrop({ degrees, content: 'blobs', neighbour: true });

      expect(Math.abs((await estimateSkewAngle(crop)) + degrees)).toBeLessThanOrEqual(0.5);
    }
  });

  for (const degrees of [-45, -31.5, 31.5, 38]) {
    test(`returns exactly 0 at ${degrees} degrees, outside the supported range`, async () => {
      for (const content of CONTENTS) {
        expect(await estimateSkewAngle(await tightCrop({ degrees, content }))).toBe(0);
      }
    });
  }

  test('rotating by the estimate keeps the whole photo and no bed up to the limit', async () => {
    for (const degrees of [-30, 15, 30]) {
      const crop = await tightCrop({ degrees, content: 'blobs' });

      const { dimensions } = await enhancePhoto(crop, { rotation: await estimateSkewAngle(crop) });

      // 400 x 600, less the pixel enhancePhoto trims per side and rounding
      expect(Math.abs(dimensions.width - 400)).toBeLessThanOrEqual(6);
      expect(Math.abs(dimensions.height - 600)).toBeLessThanOrEqual(6);
    }
  });

  test('leaves a long photo skewed when straightening would cut its ends off', async () => {
    const long = { content: 'blobs', width: 300, height: 600 } as const;

    // tan(26.6 degrees) = 300 / 600
    expect(await estimateSkewAngle(await tightCrop({ ...long, degrees: 24 }))).toBeCloseTo(-24, 0);
    expect(await estimateSkewAngle(await tightCrop({ ...long, degrees: 29 }))).toBe(0);
  });
});

describe('estimateSkewAngle', () => {
  test('returns the correcting angle for a photo rotated clockwise by 5 degrees', async () => {
    const angle = await estimateSkewAngle(await scanWithPhotoRotatedBy(5));

    expect(Math.abs(angle - -5)).toBeLessThanOrEqual(0.5);
  });

  test('returns the correcting angle for a photo rotated anticlockwise by 7 degrees', async () => {
    const angle = await estimateSkewAngle(await scanWithPhotoRotatedBy(-7));

    expect(Math.abs(angle - 7)).toBeLessThanOrEqual(0.5);
  });

  for (const seed of [1, 2, 3]) {
    for (const degrees of [-8, -2, 1, 4]) {
      test(`finds a ${degrees} degree skew under textured content (seed ${seed})`, async () => {
        const angle = await estimateSkewAngle(await scanWithTexturedPhotoRotatedBy(degrees, seed));

        expect(Math.abs(angle - -degrees)).toBeLessThanOrEqual(0.5);
      });
    }

    test(`returns exactly 0 for a straight textured photo (seed ${seed})`, async () => {
      expect(await estimateSkewAngle(await scanWithTexturedPhotoRotatedBy(0, seed))).toBe(0);
    });
  }

  test('returns exactly 0 for a straight photo', async () => {
    const angle = await estimateSkewAngle(await scanWithPhotoRotatedBy(0));

    expect(angle).toBe(0);
  });

  test('returns exactly 0 for a blank image', async () => {
    const blank = await sharp({
      create: { width: 1000, height: 800, channels: 3, background: WHITE },
    })
      .jpeg({ quality: 90 })
      .toBuffer();

    expect(await estimateSkewAngle(blank)).toBe(0);
  });

  test('returns exactly 0 for a photo skewed by 30 degrees with wide margins around it', async () => {
    const angle = await estimateSkewAngle(await scanWithPhotoRotatedBy(30));

    expect(angle).toBe(0);
  });

  for (const degrees of [6, -3]) {
    test(`rotating by the estimate straightens a ${degrees} degree skew`, async () => {
      const skewed = await scanWithTexturedPhotoRotatedBy(degrees, 1);
      const angle = await estimateSkewAngle(skewed);

      const corrected = await enhancePhoto(skewed, { rotation: angle });

      expect(Math.abs(angle - -degrees)).toBeLessThanOrEqual(0.5);
      expect(await estimateSkewAngle(corrected.buffer)).toBe(0);
    });
  }

  test('rejects an empty buffer', async () => {
    await expect(estimateSkewAngle(Buffer.alloc(0))).rejects.toThrow();
  });
});
