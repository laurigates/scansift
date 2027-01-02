/**
 * Photo cropping functionality for extracting individual photos from scanned images.
 * Uses Sharp for high-performance image extraction with quality preservation.
 *
 * @example
 * ```typescript
 * const { image, bounds } = await cropPhoto(scanBuffer, {
 *   x: 100, y: 100, width: 800, height: 600
 * });
 * ```
 *
 * @module cropper
 */

import sharp, { type Sharp } from 'sharp';

/**
 * Minimum photo dimension to prevent extracting noise or invalid regions.
 * Photos smaller than this in either dimension will be rejected.
 */
export const MIN_PHOTO_SIZE = 100; // pixels

/**
 * zlib level for the crop. The crop only lives in memory until it is enhanced,
 * so speed matters more than size.
 */
const PNG_COMPRESSION_LEVEL = 1;

/**
 * Bounds for image extraction.
 */
interface Bounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * Result of cropping one region.
 */
export interface CropResult {
  /** The cropped region as a lossless PNG */
  image: Buffer;
  /** The region that was extracted: the requested one clamped to the scan */
  bounds: Bounds;
}

/**
 * Validate image buffer is not empty or undefined.
 *
 * @param imageBuffer - Buffer to validate
 * @throws Error if buffer is invalid
 */
function validateImageBuffer(imageBuffer: Buffer): void {
  if (!imageBuffer || imageBuffer.length === 0) {
    throw new Error('Invalid image buffer: buffer is empty or undefined');
  }
}

/**
 * Validate and clamp bounds to ensure they're within image dimensions.
 *
 * @param bounds - Requested extraction bounds
 * @param imageWidth - Source image width
 * @param imageHeight - Source image height
 * @returns Clamped bounds that fit within image
 * @throws Error if bounds are completely invalid or too small
 */
function validateAndClampBounds(bounds: Bounds, imageWidth: number, imageHeight: number): Bounds {
  // Reject negative positions
  if (bounds.x < 0 || bounds.y < 0) {
    throw new Error(`Invalid bounds: position cannot be negative (x: ${bounds.x}, y: ${bounds.y})`);
  }

  // Reject zero or negative dimensions
  if (bounds.width <= 0 || bounds.height <= 0) {
    throw new Error(
      `Invalid bounds: dimensions must be positive (width: ${bounds.width}, height: ${bounds.height})`,
    );
  }

  // Check if starting position is beyond image
  if (bounds.x >= imageWidth || bounds.y >= imageHeight) {
    throw new Error(
      `Invalid bounds: starting position (${bounds.x}, ${bounds.y}) is beyond image dimensions (${imageWidth}x${imageHeight})`,
    );
  }

  // Clamp dimensions to fit within image
  const clampedWidth = Math.min(bounds.width, imageWidth - bounds.x);
  const clampedHeight = Math.min(bounds.height, imageHeight - bounds.y);

  // Check minimum size after clamping
  if (clampedWidth < MIN_PHOTO_SIZE || clampedHeight < MIN_PHOTO_SIZE) {
    throw new Error(
      `Region too small after clamping: ${clampedWidth}x${clampedHeight} (minimum: ${MIN_PHOTO_SIZE}x${MIN_PHOTO_SIZE})`,
    );
  }

  return {
    x: bounds.x,
    y: bounds.y,
    width: clampedWidth,
    height: clampedHeight,
  };
}

/**
 * Extract a single photo region from a scanned image.
 *
 * @param imageBuffer - Source image buffer (JPEG, PNG, etc.)
 * @param bounds - Region to extract (x, y, width, height)
 * @returns The cropped image and the bounds it was taken from
 * @throws Error if buffer is invalid, bounds are invalid, or extraction fails
 */
export async function cropPhoto(imageBuffer: Buffer, bounds: Bounds): Promise<CropResult> {
  // Validate input buffer
  validateImageBuffer(imageBuffer);

  // Load image and get dimensions
  let sharpInstance: Sharp;
  try {
    sharpInstance = sharp(imageBuffer);
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : 'Unknown error';
    throw new Error(`Failed to load image: ${errorMessage}`);
  }

  const metadata = await sharpInstance.metadata();
  const imageWidth = metadata.width;
  const imageHeight = metadata.height;

  if (!imageWidth || !imageHeight) {
    throw new Error('Failed to read image dimensions');
  }

  // Validate and clamp bounds
  const validBounds = validateAndClampBounds(bounds, imageWidth, imageHeight);

  // Extract region using Sharp's extract operation
  try {
    const image = await sharpInstance
      .extract({
        left: validBounds.x,
        top: validBounds.y,
        width: validBounds.width,
        height: validBounds.height,
      })
      .png({ compressionLevel: PNG_COMPRESSION_LEVEL })
      .toBuffer();

    return { image, bounds: validBounds };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : 'Unknown error';
    throw new Error(`Failed to extract photo region: ${errorMessage}`);
  }
}
