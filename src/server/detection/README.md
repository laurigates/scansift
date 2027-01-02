# Photo Detection Module

This module finds 1-4 photos on a flatbed scan by separating them from the scanner bed, on pixels read through Sharp.

## Algorithm Overview

1. **Downscale**: Decode the scan to RGB at about 100 DPI and apply a 3×3 median filter. Every later step works on this copy, so a letter-size bed takes under 1 megapixel at any scan DPI
2. **Bed Colour**: Take the most common level on three frames at 0", 0.25" and 0.5" from the scan border
3. **Bed Growth**: Starting at the border, mark neighbouring pixels as bed while each is within 9 grey levels (per channel) of a running estimate of the bed next to it. The estimate follows gradual shading, so a lid shadow or uneven light is bed. The growth stops at the outline of a photo, so the photo's content does not matter. Everything not reached is content
4. **Outline Repair**: Where an outline matches the bed the growth leaks into the photo. Steps between two bed pixels are put back as content, which keeps the rest of the outline
5. **Border Strips**: Clear content that starts at the scan border and is at most 0.25" deep (the edge of the lid)
6. **Pieces**: Group content into connected pieces. A strip up to 0.1" thick that joins two photos, such as a hair, is cut. Small pieces within 0.1" of each other, or of a photo, are joined. Pieces under 2" × 2" are skipped
7. **Scale Back**: Convert the bounding boxes of the four largest pieces to scan pixels
8. **Position Assignment**: Assign each region a distinct grid position (top-left, top-right, bottom-left, bottom-right). The region nearest a quadrant's centre claims it; a region whose quadrant is taken gets the nearest free one. A centre within 1% of the page size of a midline counts as top / left
9. **Sorting**: Sort detected photos by position for consistent ordering

Connected pieces are used rather than an XY cut because they also separate layouts that no straight line across the scan divides, and skewed photos whose bounding boxes overlap.

## Warnings

`warnings` in the result lists what was found but not returned, or is doubtful. The detector also logs it, because the scan orchestrator does not read the field.

- No photos detected
- More than four photos found; the ones not returned are listed
- A region over 0.5" × 0.5" skipped for being smaller than 2" × 2"
- Separate pieces joined into one photo
- Photos separated by cutting a thin strip
- A region that fills less than 90% of its tightest rotated rectangle (touching photos, or part of a photo missing)

## Limits

Tested on synthetic scans only; no scans from a real scanner were available, and the thresholds are not tuned to one.

- A photo needs an outline at least about 12 grey levels from the bed (14-18 on a noisy scan). Below that it is not found, or only its darker content is. A white print border that matches the bed is cropped off.
- Photos that touch along an edge are returned as one region. There is a warning only if the result is not a rectangle.
- Bounds are accurate to about 0.04" (12 px at 300 DPI) when the outline is visible.

## Files

- **`photo-detector.ts`**: Main detection algorithm implementation
- **`README.md`**: This file

## Usage

```typescript
import { detectPhotos } from '@/server/detection/photo-detector';
import type { DetectionResult } from '@/shared/types';

// Load image buffer (from scanner or file)
const imageBuffer: Buffer = /* ... */;
const dpi = 300; // Scan resolution

try {
  const result: DetectionResult = await detectPhotos(imageBuffer, dpi);

  console.log(`Detected ${result.photos.length} photos`);
  console.log(`Processing time: ${result.processingTime}ms`);

  result.photos.forEach((photo) => {
    console.log(`  Position: ${photo.position}`);
    console.log(`  Bounds: x=${photo.bounds.x}, y=${photo.bounds.y}, w=${photo.bounds.width}, h=${photo.bounds.height}`);
    console.log(`  Confidence: ${photo.confidence}`);
  });

  if (result.warnings) {
    result.warnings.forEach((warning) => console.warn(warning));
  }
} catch (error) {
  console.error('Detection failed:', error);
}
```

## Configuration

### Supported DPI Values

- 100, 150, 200, 300, 600, 1200 DPI

### Minimum Photo Size

- 2" × 2" at the scan DPI
  - At 300 DPI: 600 × 600 pixels
  - At 600 DPI: 1200 × 1200 pixels

### Detection Parameters

Named constants at the top of `photo-detector.ts`, in hundredths of an inch or grey levels.

## Testing

### Unit Tests

Located in `tests/detection/photo-detector.test.ts`:

- Single photo detection
- Multiple photo detection (2-4 photos)
- Grid position assignment
- DPI handling
- Edge cases (empty scanner, invalid images, too-small regions)
- Segmentation: close, minimum-size, mixed-size, skewed, light and border-touching photos, uneven backgrounds, warnings

### Running Tests

```bash
# Run all detection tests
bun test tests/detection/

# Run with coverage
bun test --coverage tests/detection/

```

## Performance

About 0.2 s for a letter-size scan at 300, 600 or 1200 DPI (4-core Linux VM). The size of the working buffers does not depend on the DPI.

## Future Improvements

1. **Machine Learning**: Use a trained model for more accurate photo detection
2. **Perspective Correction**: Detect and correct skewed photos
3. **Multi-threading**: Process detection in parallel for multiple images
4. **Photo Separation**: Detect multiple photos that are touching or overlapping
