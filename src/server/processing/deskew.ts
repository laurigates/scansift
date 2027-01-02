/**
 * Skew angle estimation for cropped photos.
 *
 * A photo laid straight on the flatbed has its outline along the pixel rows
 * and columns, so the edge energy summed per row and per column has sharp
 * peaks where the outline is. Rotating the photo smears those peaks out. The
 * estimator searches for the rotations that make the projection profiles of
 * the edge map most sharply peaked, then checks that the outline of a photo is
 * really there, because lines in the content of a photo give peaks too.
 *
 * @module deskew
 */

import sharp from 'sharp';

/** Longest side of the greyscale working copy, in pixels. */
const ANALYSIS_SIZE = 400;

/**
 * Largest skew corrected, in degrees either side of straight.
 *
 * After rotating, enhancePhoto keeps the largest upright rectangle inside the
 * rotated crop. For a crop that fits the photo that rectangle is the photo
 * itself, but only while tan(skew) <= short side / long side; beyond that it
 * cuts the ends off the photo. The limit is 33.7 degrees for a 2:3 print and
 * 35.5 for 5:7, so 30 leaves some room. Longer photos are limited further by
 * the same rule, in hasOutlineAt.
 */
export const MAX_SKEW_DEGREES = 30;

const COARSE_STEP_DEGREES = 0.5;
const FINE_STEP_DEGREES = 0.1;

/** Gradient magnitude (0-510) below which a pixel is not counted as an edge. */
const EDGE_THRESHOLD = 24;

/** Edge pixels needed before an estimate is attempted. */
const MIN_EDGE_PIXELS = 50;

/**
 * For angles below MIN_VERIFIED_DEGREES: how far the score must exceed the
 * score at 0 degrees before the image is treated as skewed.
 */
const MIN_STRAIGHT_RATIO = 1.5;

/**
 * For the same angles: how far the score must exceed the median score over the
 * search range. An outline gives a narrow peak, 12x the median or more on the
 * synthetic scans in tests/processing/deskew.test.ts.
 */
const MIN_PEAK_RATIO = 4;

/** Peaks tried, best first, before giving up. */
const MAX_CANDIDATES = 8;

/** Below this angle the bed beside the photo is too narrow to check for an outline. */
const MIN_VERIFIED_DEGREES = 1;

/** Grey levels within which a pixel counts as bed. */
const BED_TOLERANCE = 12;

/** Distance in pixels from the expected outline at which both sides are sampled. */
const OUTLINE_OFFSET = 2;

/** Share of a side's samples that must go from bed to photo. */
const MIN_SIDE_SUPPORT = 0.6;

/** Sides that must be found. One may be hidden by a neighbouring photo. */
const MIN_SUPPORTED_SIDES = 3;

/**
 * A crop from the photo detector fits the photo. When plain margins leave less
 * than this share of the image, the image is either a loose crop or a straight
 * photo of a tilted thing on a plain backdrop, which look the same. It is
 * corrected only at small angles and on a light background.
 */
const MIN_TIGHT_SHARE = 0.95;
const MAX_LOOSE_SKEW_DEGREES = 10;
const MIN_LOOSE_BED_LEVEL = 200;

interface EdgePoints {
  /** Coordinates relative to the image centre. */
  xs: Float32Array;
  ys: Float32Array;
  weights: Float32Array;
  count: number;
  /** Bins needed to hold any projection of the image. */
  bins: number;
}

/**
 * Collect edge pixels from a greyscale buffer using central differences.
 * The differences are taken on the raw samples, so the gradient is signed
 * correctly and a flat area scores 0.
 */
function collectEdgePoints(data: Buffer, width: number, height: number): EdgePoints {
  const capacity = width * height;
  const xs = new Float32Array(capacity);
  const ys = new Float32Array(capacity);
  const weights = new Float32Array(capacity);
  let count = 0;

  const cx = (width - 1) / 2;
  const cy = (height - 1) / 2;

  for (let y = 1; y < height - 1; y++) {
    const row = y * width;
    for (let x = 1; x < width - 1; x++) {
      const i = row + x;
      const gx = (data[i + 1] ?? 0) - (data[i - 1] ?? 0);
      const gy = (data[i + width] ?? 0) - (data[i - width] ?? 0);
      const magnitude = Math.abs(gx) + Math.abs(gy);
      if (magnitude >= EDGE_THRESHOLD) {
        xs[count] = x - cx;
        ys[count] = y - cy;
        weights[count] = magnitude;
        count++;
      }
    }
  }

  return { xs, ys, weights, count, bins: Math.ceil(Math.hypot(width, height)) + 2 };
}

/**
 * Score a candidate rotation: the sum of squared differences between adjacent
 * bins of the row and column projection profiles of the edge points after
 * rotating them clockwise by `degrees`.
 *
 * Adjacent-bin differences are used instead of the profile variance because
 * textured photo content contributes a broad profile whose variance barely
 * changes with the angle and outweighs the outline; a straight outline puts
 * its whole length into one or two bins, which the differences pick out.
 */
function scoreRotation(edges: EdgePoints, degrees: number): number {
  const radians = (degrees * Math.PI) / 180;
  const cos = Math.cos(radians);
  const sin = Math.sin(radians);
  const rows = new Float64Array(edges.bins);
  const cols = new Float64Array(edges.bins);
  const offset = edges.bins / 2;

  for (let i = 0; i < edges.count; i++) {
    const x = edges.xs[i] ?? 0;
    const y = edges.ys[i] ?? 0;
    const weight = edges.weights[i] ?? 0;
    // Image coordinates have y pointing down, so this is a clockwise rotation,
    // matching the direction sharp's rotate() uses for positive angles.
    const col = Math.round(x * cos - y * sin + offset);
    const row = Math.round(x * sin + y * cos + offset);
    cols[col] = (cols[col] ?? 0) + weight;
    rows[row] = (rows[row] ?? 0) + weight;
  }

  let score = 0;
  for (let i = 1; i < edges.bins; i++) {
    const r = (rows[i] ?? 0) - (rows[i - 1] ?? 0);
    const c = (cols[i] ?? 0) - (cols[i - 1] ?? 0);
    score += r * r + c * c;
  }
  return score;
}

/** Median of a list of levels; 0 when it is empty. */
function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

/** The image without plain margins: the photo touches all four sides of it. */
interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
  /** Median level along the image border. */
  bed: number;
}

/**
 * Trim rows and columns of plain bed from the edges of the image.
 * The bed level is taken from the image border.
 */
function trimBed(data: Buffer, width: number, height: number): Box {
  const border: number[] = [];
  for (let x = 0; x < width; x++) {
    border.push(data[x] ?? 0, data[(height - 1) * width + x] ?? 0);
  }
  for (let y = 0; y < height; y++) {
    border.push(data[y * width] ?? 0, data[y * width + width - 1] ?? 0);
  }
  const bed = median(border);
  const isBed = (start: number, step: number, count: number): boolean => {
    let other = 0;
    for (let i = 0; i < count; i++) {
      if (Math.abs((data[start + i * step] ?? 0) - bed) > BED_TOLERANCE) other++;
    }
    return other <= 1;
  };

  const box = { left: 0, top: 0, right: width, bottom: height, bed };
  while (box.top < height - 1 && isBed(box.top * width, 1, width)) box.top++;
  while (box.bottom > box.top + 1 && isBed((box.bottom - 1) * width, 1, width)) box.bottom--;
  while (box.left < width - 1 && isBed(box.left, width, height)) box.left++;
  while (box.right > box.left + 1 && isBed(box.right - 1, width, height)) box.right--;
  return box;
}

/**
 * Whether the image shows the outline of a photo that rotating by `degrees`
 * would straighten.
 *
 * A rectangle at a given angle that touches all sides of a box has one
 * possible size, so the place of its four sides is known. Each must have bed
 * outside and something else inside. Lines in the content of a photo do not
 * line up like that.
 */
function hasOutlineAt(data: Buffer, width: number, box: Box, degrees: number): boolean {
  // The photo lies at the opposite of the angle that straightens it
  const radians = (-degrees * Math.PI) / 180;
  const cos = Math.cos(radians);
  const sin = Math.sin(radians);
  const boxWidth = box.right - box.left;
  const boxHeight = box.bottom - box.top;
  const spread = cos * cos - sin * sin;
  const photoWidth = (boxWidth * cos - boxHeight * Math.abs(sin)) / spread;
  const photoHeight = (boxHeight * cos - boxWidth * Math.abs(sin)) / spread;

  // enhancePhoto crops the rotated image to the rectangle inscribed in it.
  // Past this angle that rectangle is smaller than the photo; see MAX_SKEW_DEGREES.
  const short = Math.min(photoWidth, photoHeight);
  const long = Math.max(photoWidth, photoHeight);
  if (spread <= 0 || short <= 0 || Math.abs(sin) * long > cos * short) return false;

  const centreX = (box.left + box.right - 1) / 2;
  const centreY = (box.top + box.bottom - 1) / 2;
  /** Level at a point given in the photo's own axes, or undefined outside the box. */
  const levelAt = (u: number, v: number): number | undefined => {
    const x = Math.round(centreX + u * cos - v * sin);
    const y = Math.round(centreY + u * sin + v * cos);
    if (x < box.left || x >= box.right || y < box.top || y >= box.bottom) return undefined;
    return data[y * width + x];
  };

  const sides: { outside: number; inside: number }[][] = [];
  for (const [length, distance, alongU] of [
    [photoWidth, -photoHeight / 2, true],
    [photoWidth, photoHeight / 2, true],
    [photoHeight, -photoWidth / 2, false],
    [photoHeight, photoWidth / 2, false],
  ] as const) {
    const samples: { outside: number; inside: number }[] = [];
    const outward = Math.sign(distance) * OUTLINE_OFFSET;
    for (let along = -length / 2 + OUTLINE_OFFSET; along < length / 2 - OUTLINE_OFFSET; along++) {
      const outside = alongU
        ? levelAt(along, distance + outward)
        : levelAt(distance + outward, along);
      const inside = alongU
        ? levelAt(along, distance - outward)
        : levelAt(distance - outward, along);
      if (outside !== undefined && inside !== undefined) samples.push({ outside, inside });
    }
    sides.push(samples);
  }

  const bed = median(sides.flat().map((sample) => sample.outside));
  const supported = sides.filter((samples) => {
    const matching = samples.filter(
      ({ outside, inside }) =>
        Math.abs(outside - bed) <= BED_TOLERANCE && Math.abs(inside - bed) > BED_TOLERANCE,
    );
    return samples.length > 0 && matching.length >= samples.length * MIN_SIDE_SUPPORT;
  });
  return supported.length >= MIN_SUPPORTED_SIDES;
}

const roundToTenth = (value: number): number => Math.round(value * 10) / 10;

/**
 * Estimate how far an image is skewed.
 *
 * @param image - Encoded image buffer (JPEG, PNG, etc.)
 * @returns Degrees to rotate the image by to straighten it, in the convention
 *   of sharp's `rotate()` (positive is clockwise), to 0.1 degree. Returns 0
 *   when there is no confident estimate: too few edges, no outline of a photo
 *   at the angles that stand out, a skew outside the supported range, or one
 *   at which the crop after rotation would cut the photo.
 * @throws Error if the buffer is empty or cannot be decoded
 */
export async function estimateSkewAngle(image: Buffer): Promise<number> {
  if (!image || image.length === 0) {
    throw new Error('Invalid image buffer: buffer is empty or undefined');
  }

  const { data, info } = await sharp(image)
    .resize(ANALYSIS_SIZE, ANALYSIS_SIZE, { fit: 'inside', withoutEnlargement: true })
    .greyscale()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const { width, height } = info;

  const edges = collectEdgePoints(data, width, height);
  if (edges.count < MIN_EDGE_PIXELS) {
    return 0;
  }

  // Coarse pass over the whole range. Index coarseSteps is 0 degrees.
  const coarseSteps = Math.round(MAX_SKEW_DEGREES / COARSE_STEP_DEGREES);
  const coarseScores: number[] = [];
  for (let step = -coarseSteps; step <= coarseSteps; step++) {
    coarseScores.push(scoreRotation(edges, step * COARSE_STEP_DEGREES));
  }
  const straightScore = coarseScores[coarseSteps] ?? 0;
  const unverifiedMinimum = Math.max(
    straightScore * MIN_STRAIGHT_RATIO,
    median(coarseScores) * MIN_PEAK_RATIO,
  );

  // Lines in the content can score higher than the outline, so every peak is a
  // candidate, best first.
  const peaks = coarseScores
    .map((score, index) => ({ score, index }))
    .filter(
      ({ score, index }) =>
        index !== coarseSteps &&
        score >= (coarseScores[index - 1] ?? 0) &&
        score >= (coarseScores[index + 1] ?? 0),
    )
    .sort((a, b) => b.score - a.score)
    .slice(0, MAX_CANDIDATES);

  const box = trimBed(data, width, height);
  const isLoose =
    box.right - box.left < width * MIN_TIGHT_SHARE ||
    box.bottom - box.top < height * MIN_TIGHT_SHARE;

  let unverified = 0;
  for (const peak of peaks) {
    // Fine pass around the coarse peak.
    const coarseAngle = (peak.index - coarseSteps) * COARSE_STEP_DEGREES;
    const fineSteps = Math.round(COARSE_STEP_DEGREES / FINE_STEP_DEGREES) - 1;
    let angle = coarseAngle;
    let score = peak.score;
    for (let step = -fineSteps; step <= fineSteps; step++) {
      const candidate = roundToTenth(coarseAngle + step * FINE_STEP_DEGREES);
      const candidateScore = scoreRotation(edges, candidate);
      if (candidateScore > score) {
        score = candidateScore;
        angle = candidate;
      }
    }

    if (Math.abs(angle) > MAX_SKEW_DEGREES) continue;
    if (isLoose && (Math.abs(angle) > MAX_LOOSE_SKEW_DEGREES || box.bed < MIN_LOOSE_BED_LEVEL)) {
      continue;
    }
    if (Math.abs(angle) >= MIN_VERIFIED_DEGREES) {
      if (hasOutlineAt(data, width, box, angle)) return angle;
    } else if (score >= unverifiedMinimum) {
      unverified ||= angle;
    }
  }

  return unverified;
}
