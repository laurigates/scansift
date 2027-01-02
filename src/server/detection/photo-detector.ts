/**
 * Photo detection algorithm using Sharp.
 * Detects 1-4 photos by separating everything on the scanner bed from the bed.
 */

import sharp from 'sharp';
import type { DetectedPhoto, DetectionResult, GridPosition } from '@/shared/types';
import { logger } from '../logger';

// Valid DPI values for scanning
const VALID_DPI_VALUES = [100, 150, 200, 300, 600, 1200];

// Minimum photo size in inches (2" x 2")
const MIN_PHOTO_SIZE_INCHES = 2;

const MAX_PHOTOS = 4;

// Detection runs on a copy of the scan reduced to this resolution, which also
// bounds memory: a letter-size bed is under 1 megapixel at any scan DPI. The
// other lengths below are in pixels of this copy, i.e. hundredths of an inch.
const WORK_DPI = 100;

// An outline may land a pixel or two inside the photo, so a photo of exactly
// the minimum size needs some slack.
const MIN_SIZE_PX = MIN_PHOTO_SIZE_INCHES * WORK_DPI - 4;

// A skipped region with both sides at least this long is reported; anything
// smaller is taken for dust or noise.
const MIN_REPORTED_PX = 50;

// Largest step (grey levels, any channel) from the bed next to it at which a
// pixel still counts as bed
const BED_STEP = 9;

// How fast the bed estimate follows the pixels where they are smooth, which
// lets it track a gradual shadow
const BED_ADAPT = 0.25;

// A pixel is smooth when the levels this far to either side of it differ by no
// more than BED_STEP. The estimate is carried unchanged over other pixels, so
// it cannot creep up the slope of a blurred photo edge.
const SMOOTH_REACH_PX = 2;

// Furthest the bed may drift from its usual colour (shadows, uneven light)
const BED_MAX_DRIFT = 120;

// A dark strip along the scan border up to this deep is not a photo
const BORDER_STRIP_PX = 25;

// Pieces that are each too small to be a photo are joined across gaps up to
// this, and to a photo if both their sides are at least MIN_FRAGMENT_PX
const FRAGMENT_GAP_PX = 10;
const MIN_FRAGMENT_PX = 25;

// A hair or dust touching two photos joins them by a strip at most this thick
const BRIDGE_PX = 10;

// Below this share of its tightest (rotated) bounding rectangle, a region is
// reported as not rectangular
const MIN_RECTANGULARITY = 0.9;

interface Region {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface Span {
  first: number;
  last: number;
}

/** A connected piece of non-bed pixels, in working pixels (right/bottom exclusive). */
interface Piece {
  left: number;
  top: number;
  right: number;
  bottom: number;
  /** First and last x of the piece on each row from `top` down. Empty once joined. */
  rows: Span[];
  /** First and last y of the piece in each scan column it touches. Empty once joined. */
  columns: Span[];
  /** Whether it was put together from pieces too small to be photos. */
  joined: boolean;
}

/** Interleaved 8-bit RGB. */
interface WorkImage {
  data: Buffer;
  width: number;
  height: number;
}

/**
 * Detect photos in a scanned image by segmenting the scanner bed.
 *
 * Anything found but not returned, or returned but doubtful, is described in
 * the result's `warnings`.
 */
export async function detectPhotos(imageBuffer: Buffer, dpi: number): Promise<DetectionResult> {
  const startTime = performance.now();
  const warnings: string[] = [];

  // Validate DPI
  if (!VALID_DPI_VALUES.includes(dpi)) {
    throw new Error(`Invalid DPI: ${dpi}. Supported values: ${VALID_DPI_VALUES.join(', ')}`);
  }

  try {
    // Get image dimensions
    const metadata = await sharp(imageBuffer).metadata();
    const width = metadata.width ?? 0;
    const height = metadata.height ?? 0;

    if (width === 0 || height === 0) {
      throw new Error('Invalid image dimensions');
    }

    const work = await loadWorkImage(imageBuffer, width, height, dpi);
    const content = findContent(work);
    clearBorderStrips(content, work.width, work.height);
    const separate = findSeparatePieces(content, work.width, work.height);
    const { photos: pieces, skipped } = joinPieces(separate.pieces);

    const toScan = (piece: Piece): Region => {
      const x = Math.round((piece.left * width) / work.width);
      const y = Math.round((piece.top * height) / work.height);
      return {
        x,
        y,
        width: Math.round((piece.right * width) / work.width) - x,
        height: Math.round((piece.bottom * height) / work.height) - y,
      };
    };

    const area = (piece: Piece): number => (piece.right - piece.left) * (piece.bottom - piece.top);
    pieces.sort((a, b) => area(b) - area(a));
    const kept = pieces.slice(0, MAX_PHOTOS);
    const extra = pieces.slice(MAX_PHOTOS);

    if (pieces.length === 0) {
      warnings.push('No photos detected - try adjusting photo placement');
    }
    if (extra.length > 0) {
      warnings.push(
        `Found ${pieces.length} photos but only the ${MAX_PHOTOS} largest are kept; ` +
          `not saved: ${extra.map((piece) => describe(toScan(piece))).join('; ')}`,
      );
    }
    for (const piece of skipped) {
      warnings.push(
        `Skipped a region smaller than ${MIN_PHOTO_SIZE_INCHES} x ${MIN_PHOTO_SIZE_INCHES} ` +
          `inches: ${describe(toScan(piece))}`,
      );
    }
    if (separate.cuts > 0) {
      warnings.push('Separated photos joined by a thin strip, check that none was one photo');
    }
    for (const piece of kept) {
      if (piece.joined) {
        warnings.push(
          `Joined separate pieces into one photo, check its crop: ${describe(toScan(piece))}`,
        );
      } else if (rectangularity(piece) < MIN_RECTANGULARITY) {
        warnings.push(
          'Region is not rectangular and may hold touching photos or miss part of one: ' +
            describe(toScan(piece)),
        );
      }
    }
    if (warnings.length > 0) {
      logger.warn({ warnings }, 'Photo detection warnings');
    }

    // Assign grid positions
    const photos = assignGridPositions(kept.map(toScan), width, height);

    const processingTime = Math.round(performance.now() - startTime);

    return {
      photos,
      processingTime,
      warnings,
      imageDimensions: { width, height },
    };
  } catch (error) {
    throw new Error(
      `Photo detection failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

const describe = (region: Region): string =>
  `x=${region.x}, y=${region.y}, ${region.width}x${region.height} px`;

/** Decode the scan to RGB at about WORK_DPI. */
async function loadWorkImage(
  imageBuffer: Buffer,
  width: number,
  height: number,
  dpi: number,
): Promise<WorkImage> {
  const { data, info } = await sharp(imageBuffer)
    .resize(
      Math.max(1, Math.round((width * WORK_DPI) / dpi)),
      Math.max(1, Math.round((height * WORK_DPI) / dpi)),
      { fit: 'fill', kernel: 'linear' }, // no overshoot beside outlines
    )
    .flatten({ background: { r: 255, g: 255, b: 255 } })
    .toColourspace('srgb')
    .median(3)
    .raw()
    .toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height };
}

/** Largest difference between two pixels (byte offsets) over the three channels. */
function pixelDifference(data: Buffer, a: number, b: number): number {
  const red = Math.abs((data[a] ?? 0) - (data[b] ?? 0));
  const green = Math.abs((data[a + 1] ?? 0) - (data[b + 1] ?? 0));
  const blue = Math.abs((data[a + 2] ?? 0) - (data[b + 2] ?? 0));
  return Math.max(red, green, blue);
}

/**
 * Estimate the colour of the bare bed: the most common level on three frames
 * at and just inside the scan border. Photo content near the border spreads
 * over many levels, and the inner frames look past a shadow on the border, so
 * neither needs to leave the bed a majority.
 */
function bedColour({ data, width, height }: WorkImage): Float32Array {
  const offsets: number[] = [];
  for (const inset of [0, BORDER_STRIP_PX, 2 * BORDER_STRIP_PX]) {
    for (let x = inset; x < width - inset; x++) {
      offsets.push((inset * width + x) * 3, ((height - 1 - inset) * width + x) * 3);
    }
    for (let y = inset; y < height - inset; y++) {
      offsets.push((y * width + inset) * 3, (y * width + width - 1 - inset) * 3);
    }
  }

  // Green stands in for brightness here
  const histogram = new Uint32Array(256);
  for (const offset of offsets) {
    const level = data[offset + 1] ?? 0;
    histogram[level] = (histogram[level] ?? 0) + 1;
  }
  const spread = 4;
  let mode = 0;
  let modeCount = -1;
  for (let level = 0; level < 256; level++) {
    let count = 0;
    for (let near = level - spread; near <= level + spread; near++) count += histogram[near] ?? 0;
    if (count > modeCount) {
      modeCount = count;
      mode = level;
    }
  }

  const colour = new Float32Array(3);
  let samples = 0;
  for (const offset of offsets) {
    if (Math.abs((data[offset + 1] ?? 0) - mode) > spread) continue;
    samples++;
    for (let c = 0; c < 3; c++) {
      colour[c] = (colour[c] ?? 0) + ((data[offset + c] ?? 0) - (colour[c] ?? 0)) / samples;
    }
  }
  return colour;
}

/**
 * Mark everything that is not bare bed (1 = content).
 *
 * The bed is grown from the scan border through neighbouring pixels that stay
 * close to a running estimate of its colour. It stops at the outline of
 * a photo, whatever is inside it, so a light photo on a light bed needs only a
 * faint edge, and gradual shading of the bed is followed rather than mistaken
 * for content.
 */
function findContent(image: WorkImage): Uint8Array {
  const { data, width, height } = image;
  const pixels = width * height;
  const colour = bedColour(image);
  const content = new Uint8Array(pixels).fill(1);
  const estimate = new Float32Array(pixels * 3);
  const queue = new Int32Array(pixels);
  let queued = 0;

  const isNear = (pixel: number, reference: Float32Array, at: number, limit: number) => {
    const offset = pixel * 3;
    return (
      Math.abs((data[offset] ?? 0) - (reference[at] ?? 0)) <= limit &&
      Math.abs((data[offset + 1] ?? 0) - (reference[at + 1] ?? 0)) <= limit &&
      Math.abs((data[offset + 2] ?? 0) - (reference[at + 2] ?? 0)) <= limit
    );
  };

  const isSmooth = (pixel: number): boolean => {
    const x = pixel % width;
    const row = pixel - x;
    const y = row / width;
    const left = row + Math.max(0, x - SMOOTH_REACH_PX);
    const right = row + Math.min(width - 1, x + SMOOTH_REACH_PX);
    const up = Math.max(0, y - SMOOTH_REACH_PX) * width + x;
    const down = Math.min(height - 1, y + SMOOTH_REACH_PX) * width + x;
    return (
      pixelDifference(data, left * 3, right * 3) <= BED_STEP &&
      pixelDifference(data, up * 3, down * 3) <= BED_STEP
    );
  };

  /** Add a pixel to the bed, given the estimate next to it. */
  const reach = (pixel: number, reference: Float32Array, at: number): void => {
    // Most of the bed is at its estimate already, which saves the smoothness check
    const adapt = !isNear(pixel, reference, at, 1) && isSmooth(pixel) ? BED_ADAPT : 0;
    for (let c = 0; c < 3; c++) {
      const previous = reference[at + c] ?? 0;
      estimate[pixel * 3 + c] = previous + adapt * ((data[pixel * 3 + c] ?? 0) - previous);
    }
    content[pixel] = 0;
    queue[queued++] = pixel;
  };

  // Start from the first bed-coloured pixel at or behind the border, so that
  // a shadow along the border does not hide the bed
  const seed = (start: number, step: number): void => {
    for (let depth = 0; depth <= BORDER_STRIP_PX; depth++) {
      const pixel = start + depth * step;
      if (pixel < 0 || pixel >= pixels) return;
      if (isNear(pixel, colour, 0, BED_STEP)) {
        if (content[pixel] === 1) reach(pixel, colour, 0);
        return;
      }
    }
  };
  for (let x = 0; x < width; x++) {
    seed(x, width);
    seed((height - 1) * width + x, -width);
  }
  for (let y = 0; y < height; y++) {
    seed(y * width, 1);
    seed(y * width + width - 1, -1);
  }

  const visit = (next: number, from: number): void => {
    if (
      content[next] === 1 &&
      isNear(next, estimate, from * 3, BED_STEP) &&
      isNear(next, colour, 0, BED_MAX_DRIFT)
    ) {
      reach(next, estimate, from * 3);
    }
  };
  for (let head = 0; head < queued; head++) {
    const pixel = queue[head] ?? 0;
    const x = pixel % width;
    if (x > 0) visit(pixel - 1, pixel);
    if (x < width - 1) visit(pixel + 1, pixel);
    if (pixel >= width) visit(pixel - width, pixel);
    if (pixel < pixels - width) visit(pixel + width, pixel);
  }

  // Where part of an outline matches the bed, the growth leaks into the photo
  // and covers both sides of the rest of it. The step across the outline is
  // still there, so put it back as content.
  const bed = content.slice();
  const restoreStep = (pixel: number, next: number): void => {
    if (bed[next] === 0 && pixelDifference(data, pixel * 3, next * 3) > BED_STEP) {
      content[pixel] = 1;
      content[next] = 1;
    }
  };
  for (let y = 0; y < height - 1; y++) {
    for (let x = 0; x < width - 1; x++) {
      const pixel = y * width + x;
      if (bed[pixel] === 1) continue;
      restoreStep(pixel, pixel + 1);
      restoreStep(pixel, pixel + width);
    }
  }

  return content;
}

/**
 * Clear content that starts at the scan border and ends within
 * BORDER_STRIP_PX of it: the edge of the lid, not a photo.
 */
function clearBorderStrips(content: Uint8Array, width: number, height: number): void {
  const source = content.slice();
  const clear = (start: number, step: number): void => {
    let depth = 0;
    while (depth <= BORDER_STRIP_PX && source[start + depth * step] === 1) depth++;
    if (depth > BORDER_STRIP_PX) return;
    for (let i = 0; i < depth; i++) content[start + i * step] = 0;
  };
  if (Math.min(width, height) <= BORDER_STRIP_PX) return;
  for (let x = 0; x < width; x++) {
    clear(x, width);
    clear((height - 1) * width + x, -width);
  }
  for (let y = 0; y < height; y++) {
    clear(y * width, 1);
    clear(y * width + width - 1, -1);
  }
}

/** Widen the span at `index` to take in `value`. */
function extend(spans: Span[], index: number, value: number): void {
  const span = spans[index];
  if (span) {
    span.first = Math.min(span.first, value);
    span.last = Math.max(span.last, value);
  } else {
    spans[index] = { first: value, last: value };
  }
}

/** Find the 8-connected pieces of the content mask. */
function findPieces(mask: Uint8Array, width: number, height: number): Piece[] {
  const content = mask.slice();
  const pieces: Piece[] = [];
  const stack: number[] = [];

  for (let start = 0; start < content.length; start++) {
    if (content[start] !== 1) continue;
    const top = Math.floor(start / width); // scan order: no pixel of the piece is higher
    const piece: Piece = {
      left: width,
      top,
      right: 0,
      bottom: 0,
      rows: [],
      columns: [],
      joined: false,
    };
    content[start] = 0;
    stack.push(start);

    for (let pixel = stack.pop(); pixel !== undefined; pixel = stack.pop()) {
      const x = pixel % width;
      const y = Math.floor(pixel / width);
      piece.left = Math.min(piece.left, x);
      piece.right = Math.max(piece.right, x + 1);
      piece.bottom = Math.max(piece.bottom, y + 1);
      extend(piece.rows, y - top, x);
      extend(piece.columns, x, y);
      for (let ny = Math.max(0, y - 1); ny <= Math.min(height - 1, y + 1); ny++) {
        for (let nx = Math.max(0, x - 1); nx <= Math.min(width - 1, x + 1); nx++) {
          const next = ny * width + nx;
          if (content[next] === 1) {
            content[next] = 0;
            stack.push(next);
          }
        }
      }
    }
    pieces.push(piece);
  }

  return pieces;
}

/**
 * Indexes of the thin stretches of a piece that have a photo-sized stretch on
 * both sides. Thin corners of a skewed photo are at the ends, so they stay.
 */
function bridgeIndexes(spans: Span[]): number[] {
  const bridges: number[] = [];
  let pending: number[] | undefined;
  spans.forEach((span, index) => {
    const length = span.last - span.first + 1;
    if (length >= MIN_SIZE_PX) {
      bridges.push(...(pending ?? []));
      pending = [];
    } else if (length <= BRIDGE_PX) {
      pending?.push(index);
    }
  });
  return bridges;
}

/**
 * Find the pieces of the mask, separating photos joined by a hair or the like.
 * A cut is kept only when it leaves more photos than before it: a thin strip
 * can also be the outline of a photo whose middle matches the bed.
 */
function findSeparatePieces(
  content: Uint8Array,
  width: number,
  height: number,
): { pieces: Piece[]; cuts: number } {
  let mask = content;
  let pieces = findPieces(mask, width, height);
  let cuts = 0;

  for (const piece of pieces.filter(isPhotoSized)) {
    const columns = bridgeIndexes(piece.columns);
    const rows = bridgeIndexes(piece.rows);
    if (columns.length === 0 && rows.length === 0) continue;

    const trial = mask.slice();
    for (const x of columns) {
      const span = piece.columns[x];
      for (let y = span?.first ?? 0; y <= (span?.last ?? -1); y++) trial[y * width + x] = 0;
    }
    for (const row of rows) {
      const span = piece.rows[row];
      const start = (piece.top + row) * width;
      trial.fill(0, start + (span?.first ?? 0), start + (span?.last ?? -1) + 1);
    }
    const separated = findPieces(trial, width, height);
    if (separated.filter(isPhotoSized).length > pieces.filter(isPhotoSized).length) {
      mask = trial;
      pieces = separated;
      cuts++;
    }
  }

  return { pieces, cuts };
}

const shorterSide = (piece: Piece): number =>
  Math.min(piece.right - piece.left, piece.bottom - piece.top);

const isPhotoSized = (piece: Piece): boolean => shorterSide(piece) >= MIN_SIZE_PX;

/** Whether two bounding boxes come within `gap` pixels of each other. */
const isWithin = (a: Piece, b: Piece, gap: number): boolean =>
  a.left - gap < b.right &&
  b.left - gap < a.right &&
  a.top - gap < b.bottom &&
  b.top - gap < a.bottom;

const contains = (outer: Piece, inner: Piece): boolean =>
  inner.left >= outer.left &&
  inner.right <= outer.right &&
  inner.top >= outer.top &&
  inner.bottom <= outer.bottom;

const join = (a: Piece, b: Piece): Piece => ({
  left: Math.min(a.left, b.left),
  top: Math.min(a.top, b.top),
  right: Math.max(a.right, b.right),
  bottom: Math.max(a.bottom, b.bottom),
  rows: [],
  columns: [],
  joined: true,
});

/**
 * Sort pieces into photos and skipped regions. Pieces inside a photo's box
 * belong to it. Pieces too small to be photos are joined with close neighbours
 * first: they are what remains of a photo whose outline partly matches the bed.
 */
function joinPieces(pieces: Piece[]): { photos: Piece[]; skipped: Piece[] } {
  const large = pieces.filter(isPhotoSized);
  const photos = large.filter(
    (piece) => !large.some((other) => other !== piece && contains(other, piece)),
  );

  const pending = pieces.filter(
    (piece) =>
      !isPhotoSized(piece) &&
      Math.max(piece.right - piece.left, piece.bottom - piece.top) >= FRAGMENT_GAP_PX &&
      !photos.some((photo) => contains(photo, piece)),
  );
  const groups: Piece[] = [];
  for (let group = pending.pop(); group !== undefined; group = pending.pop()) {
    for (let i = 0; i < pending.length; ) {
      const other = pending[i];
      if (other && isWithin(group, other, FRAGMENT_GAP_PX)) {
        group = join(group, other);
        pending.splice(i, 1);
        i = 0; // the larger box may now reach pieces already passed
      } else {
        i++;
      }
    }
    groups.push(group);
  }

  const skipped: Piece[] = [];
  for (const group of groups) {
    if (isPhotoSized(group)) {
      photos.push(group);
      continue;
    }
    // Dust next to a photo must not widen its box, so very small groups stay out
    const nearby = photos.findIndex((photo) => isWithin(photo, group, FRAGMENT_GAP_PX));
    const photo = photos[nearby];
    if (photo && shorterSide(group) >= MIN_FRAGMENT_PX) {
      photos[nearby] = join(photo, group);
    } else if (shorterSide(group) >= MIN_REPORTED_PX) {
      skipped.push(group);
    }
  }

  return { photos, skipped };
}

/**
 * Share of the tightest rectangle around a piece, at any angle, that the piece
 * fills. Gaps inside the piece count as filled.
 */
function rectangularity(piece: Piece): number {
  let area = 0;
  for (const row of piece.rows) area += row.last - row.first + 1;

  let smallest = Number.POSITIVE_INFINITY;
  for (let degrees = 0; degrees < 90; degrees++) {
    const cos = Math.cos((degrees * Math.PI) / 180);
    const sin = Math.sin((degrees * Math.PI) / 180);
    let minU = Number.POSITIVE_INFINITY;
    let maxU = Number.NEGATIVE_INFINITY;
    let minV = Number.POSITIVE_INFINITY;
    let maxV = Number.NEGATIVE_INFINITY;
    piece.rows.forEach((row, y) => {
      for (const x of [row.first, row.last]) {
        const u = x * cos + y * sin;
        const v = y * cos - x * sin;
        minU = Math.min(minU, u);
        maxU = Math.max(maxU, u);
        minV = Math.min(minV, v);
        maxV = Math.max(maxV, v);
      }
    });
    smallest = Math.min(smallest, (maxU - minU + 1) * (maxV - minV + 1));
  }
  return area / smallest;
}

const POSITION_ORDER: GridPosition[] = ['top-left', 'top-right', 'bottom-left', 'bottom-right'];

// A centre within this fraction of the page size from a midline counts as on it,
// so a centred photo does not change quadrant on a one-pixel edge shift.
const MIDLINE_TOLERANCE = 0.01;

/**
 * Assign grid positions to detected photos. Each position is used at most once:
 * the region nearest a quadrant's centre claims it, and a region whose own
 * quadrant is taken gets the free quadrant nearest its centre.
 * A centre on a midline counts as top / left.
 */
function assignGridPositions(
  regions: Region[],
  imageWidth: number,
  imageHeight: number,
): DetectedPhoto[] {
  const midX = imageWidth / 2;
  const midY = imageHeight / 2;
  const free = new Set<GridPosition>(POSITION_ORDER);

  const quadrantCentre = (position: GridPosition): { x: number; y: number } => ({
    x: position.endsWith('left') ? imageWidth / 4 : (imageWidth * 3) / 4,
    y: position.startsWith('top') ? imageHeight / 4 : (imageHeight * 3) / 4,
  });

  const distanceTo = (position: GridPosition, x: number, y: number): number => {
    const centre = quadrantCentre(position);
    return (centre.x - x) ** 2 + (centre.y - y) ** 2;
  };

  // The region closest to a quadrant's centre claims it first
  const candidates = regions
    .map((region) => {
      const centerX = region.x + region.width / 2;
      const centerY = region.y + region.height / 2;
      const isLeft = centerX <= midX + imageWidth * MIDLINE_TOLERANCE;
      const isTop = centerY <= midY + imageHeight * MIDLINE_TOLERANCE;
      const preferred: GridPosition = `${isTop ? 'top' : 'bottom'}-${isLeft ? 'left' : 'right'}`;
      return { region, centerX, centerY, preferred };
    })
    .sort(
      (a, b) =>
        distanceTo(a.preferred, a.centerX, a.centerY) -
        distanceTo(b.preferred, b.centerX, b.centerY),
    );

  const photos: DetectedPhoto[] = [];

  for (const { region, centerX, centerY, preferred } of candidates) {
    let position: GridPosition | undefined = free.has(preferred) ? preferred : undefined;
    if (!position) {
      let best = Number.POSITIVE_INFINITY;
      for (const candidate of free) {
        const distance = distanceTo(candidate, centerX, centerY);
        if (distance < best) {
          best = distance;
          position = candidate;
        }
      }
    }
    if (!position) break; // more regions than grid slots
    free.delete(position);

    const aspectRatio = region.width / region.height;
    const confidence = aspectRatio > 0.5 && aspectRatio < 2.0 ? 0.8 : 0.6;

    photos.push({
      image: Buffer.alloc(0),
      position,
      bounds: region,
      confidence,
    });
  }

  photos.sort((a, b) => POSITION_ORDER.indexOf(a.position) - POSITION_ORDER.indexOf(b.position));

  return photos;
}
