# Image Processing Module

This directory contains image processing utilities for the PhotoScan application.

## Modules

### `enhancer.ts`

High-performance image enhancement pipeline for scanned photos using Sharp.

**Key Features:**

- Auto white balance correction
- Contrast/brightness normalization
- Sharpening filters for slightly blurry scans
- Gamma correction for faded photos
- Rotation by a given angle; after a rotation that is not a multiple of 90°, the
  output is cropped to the rectangle inscribed in the rotated image
- High-quality JPEG output (95% quality)

**Presets:**

- `PRESET_LIGHT` - Minimal processing (sharpen only)
- `PRESET_STANDARD` - Standard workflow (normalize + sharpen + white balance)
- `PRESET_VINTAGE` - Aggressive restoration for old faded photos (includes gamma correction)

**Performance:**

- Efficient pipeline chaining minimizes memory overhead
- Processing time tracked for monitoring
- Optimized for typical scan sizes (300-600 DPI)

**Example:**

```typescript
import { enhancePhoto, PRESET_STANDARD } from './processing/enhancer';

const result = await enhancePhoto(imageBuffer, PRESET_STANDARD);
console.log(`Enhanced in ${result.processingTime}ms`);
console.log(`Applied ${result.appliedEnhancements.length} enhancements`);
```

### `deskew.ts`

`estimateSkewAngle(image)` returns the angle, in degrees, to rotate a crop by to
straighten it (positive is clockwise, as in sharp's `rotate()`), or 0 when it
has no confident estimate. It searches ±30° on a 400px greyscale copy and accepts
an angle of 1° or more only if the outline of a photo at that angle is visible on
at least three sides, so diagonal lines in the content are not followed. It skips
angles at which the crop `enhancePhoto` makes after rotating would cut the photo;
see FR-5.2 in `docs/prds/scansift-mvp.md` for the range. A crop with wide plain
margins is corrected only up to ±10°, and only on a light bed. The scan
orchestrator passes estimates of 0.5° or more to `enhancePhoto` as `rotation`.

## Testing

All modules have comprehensive unit tests in `tests/processing/`.

Run tests:

```bash
bun test tests/processing/
```

## Type Definitions

Enhancement types are defined in `src/shared/types.ts`:

- `EnhancementOptions` - Configuration options for enhancement pipeline
- `EnhancementResult` - Result object with enhanced buffer and metadata
- `AppliedEnhancement` - Details about each enhancement applied
