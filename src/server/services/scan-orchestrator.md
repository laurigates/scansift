# Scan Orchestrator Service

The `ScanOrchestrator` coordinates the complete photo scanning workflow, managing state transitions and integrating all processing modules.

## Overview

The orchestrator implements a state machine that guides users through the scanning process:

```text
idle → scanning_fronts → processing → ready_for_backs →
scanning_backs → pairing → saving → complete
```

## Features

- **State Management**: Tracks workflow state with type-safe state machine
- **Event Emission**: Real-time updates for UI integration via EventEmitter
- **Error Handling**: Categorized errors with recovery hints
- **Scanner Integration**: Automatic scanner discovery and communication
- **Photo Processing**: Integrates detection, cropping, enhancement, and pairing
- **Batch Management**: Pairs front/back photos and saves to filesystem

## Usage

### Basic Workflow

```typescript
import { createScanOrchestrator } from './services/scan-orchestrator';

const orchestrator = createScanOrchestrator({
  outputDirectory: './output/scans',
  scanTimeout: 30000,
});

// Check scanner availability
const isReady = await orchestrator.isScannerReady();

// Scan fronts
const frontResult = await orchestrator.startFrontScan({
  resolution: 300,
  colorMode: 'RGB24',
  format: 'image/jpeg',
});

// User flips photos...

// Scan backs
const backResult = await orchestrator.startBackScan();

// Pair and save
const batch = await orchestrator.completeBatch();
console.log(`Saved ${batch.pairsSaved} photo pairs`);
```

### State Tracking

```typescript
// Get current state
const state = orchestrator.getState();

// Listen to state changes
orchestrator.on('state:changed', (state) => {
  console.log('Current state:', state.status);
});
```

### Event Handling

The orchestrator emits the following events:

```typescript
// State changes
orchestrator.on('state:changed', (state: ScanState) => {
  // Update UI based on state
});

// Scan lifecycle
orchestrator.on('scan:started', (scanId: string, type: 'front' | 'back') => {
  console.log(`Scan ${scanId} started`);
});

orchestrator.on('scan:progress', (scanId: string, progress: number) => {
  console.log(`${progress}% complete`);
});

orchestrator.on('scan:complete', (scanId: string, photosDetected: number) => {
  console.log(`Detected ${photosDetected} photos`);
});

orchestrator.on('scan:error', (scanId: string, error: Error) => {
  console.error('Scan failed:', error);
});

// Batch completion
orchestrator.on('batch:complete', (result: BatchResult) => {
  console.log(`Batch saved: ${result.pairsSaved} pairs`);
});
```

## State Machine

### States

| State | Description | Next States |
|-------|-------------|-------------|
| `idle` | Ready to start scanning | `scanning_fronts` |
| `scanning_fronts` | Scanning front side | `processing_fronts`, `idle` (cancelled), `error` |
| `processing_fronts` | Detecting and enhancing photos | `ready_for_backs`, `idle` (cancelled), `error` |
| `ready_for_backs` | Fronts complete, ready for backs | `scanning_backs`, `saving` |
| `scanning_backs` | Scanning back side | `processing_backs`, `ready_for_backs` (cancelled), `saving` (skipped), `error` |
| `processing_backs` | Processing back photos | `saving` (with `autoSave`, or skipped), `ready_for_backs`, `error` |
| `saving` | Pairing and saving photos | `complete`, `error` |
| `complete` | Batch saved successfully | `idle` (reset), `scanning_fronts` |
| `error` | Error occurred | `idle` (reset); `scanning_fronts` without held fronts; `scanning_backs` or `saving` with them |

Every state except `saving` can go to `idle` through `reset()`.

### State Properties

Each state includes relevant data:

```typescript
type ScanState =
  | { status: 'idle' }
  | { status: 'scanning_fronts'; scanId: string }
  | { status: 'processing_fronts'; scanId: string; progress: number }
  | { status: 'ready_for_backs'; frontScanId: string; photosDetected: number }
  | { status: 'scanning_backs'; frontScanId: string; backScanId: string }
  | { status: 'processing_backs'; frontScanId: string; backScanId: string; progress: number }
  | { status: 'saving'; batchId: string }
  | { status: 'complete'; batchId: string; photosSaved: number }
  | { status: 'error'; message: string; recoverable: boolean; batch?: HeldBatch };

// Present when fronts are still held after the error
interface HeldBatch {
  frontScanId: string;
  photosDetected: number;
  failed: 'backs' | 'save';
}
```

## API Reference

### Constructor Options

```typescript
interface OrchestratorOptions {
  scanTimeout?: number;      // Scanner discovery timeout (default: 120000ms)
  outputDirectory?: string;  // Output directory (default: './scanned-photos')
}
```

### Methods

#### `isScannerReady(): Promise<boolean>`

Check if a scanner is available on the network.

```typescript
const isReady = await orchestrator.isScannerReady();
if (!isReady) {
  console.error('No scanner found');
}
```

#### `startFrontScan(options?: ScanOptions): Promise<ScanResult>`

Start scanning front sides of photos.

**Parameters:**

- `options` (optional): Scan settings
  - `resolution`: 300 or 600 DPI (default: 300)
  - `colorMode`: 'RGB24' or 'Grayscale8' (default: 'RGB24')
  - `format`: 'image/jpeg' or 'image/png' (default: 'image/jpeg')

**Returns:** `ScanResult` with detected photos

**Throws:**

- `Error`: Called in a state that does not allow it, or while fronts from a failed
  back scan or save are still held
- `ScannerError`: No scanner found
- `DetectionError`: No photos detected
- `ProcessingError`: Enhancement failed

#### `startBackScan(options?: ScanOptions, { autoSave }?): Promise<ScanResult>`

Start scanning back sides of photos. Must be called after `startFrontScan()`.
Also accepted after a failed back scan or save, which keep the fronts. With
`autoSave: true` the batch is paired and saved afterwards, without a separate
`completeBatch()` call.

**Returns:** `ScanResult` with detected photos

**Throws:** Same as `startFrontScan()`

#### `completeBatch(): Promise<BatchResult>`

Pair front and back photos, then save to filesystem. Rejected while a scan or
another save is running. After a failed save, a second call writes only the
pairs still missing.

**Returns:** `BatchResult` with save details

**Throws:**

- `StorageError`: Failed to save photos

#### `cancelScan(scanId: string): Promise<boolean>`

Cancel the scan in flight, in any phase before saving. A cancelled front scan
returns to `idle`, a cancelled back scan to `ready_for_backs`. Emits one
`scan:error` with the message "Scan cancelled by user".

#### `skipBacks(): Promise<boolean>`

Pair and save the fronts only, abandoning a back scan in flight.

#### `getState(): ScanState`

Get current workflow state.

#### `reset(): void`

Reset orchestrator to idle state, dropping held fronts and abandoning a scan in
flight. Throws while a batch is being saved.

## Integration Points

The orchestrator integrates with these modules:

### Scanner Discovery

```typescript
import { discoverScanners } from './scanner/discovery';
```

- Discovers eSCL scanners on network
- Fetches scanner capabilities

### Photo Detection

```typescript
import { detectPhotos } from '../detection/photo-detector';
```

- Detects 1-4 photos using edge detection
- Assigns grid positions (top-left, top-right, etc.)

### Photo Cropping

```typescript
import { cropPhoto } from '../processing/cropper';
```

- Extracts each detected region from the raw scan as JPEG (quality 92)
- Clamps a region that overruns the scan to the scan's edge
- A region the cropper rejects (start outside the scan, or under 100px after
  clamping) fails the scan with `ProcessingError`

### Image Enhancement

```typescript
import { enhancePhoto, PRESET_STANDARD } from '../processing/enhancer';
```

- Applies sharpening, normalization, white balance
- Converts to high-quality JPEG

### Photo Pairing

```typescript
import { pairPhotos } from '../processing/pairing';
```

Position-based pairing algorithm:

- Matches front/back by grid position
- Handles missing backs gracefully
- Emits pairs in grid order (top-left, top-right, bottom-left, bottom-right),
  which is the order of the saved `photo-NNN-{position}` files
- Keeps the first photo when two share a position, and logs a warning for
  duplicates, a front/back count mismatch, and backs without a front

## Error Handling

### Error Types

| Error | Recoverable | Meaning |
|-------|-------------|---------|
| `ScannerError` | Yes | Scanner unavailable or connection failed |
| `DetectionError` | Yes | No photos detected (adjust placement) |
| `ProcessingError` | Yes | Enhancement failed (retry) |
| `StorageError` | No | Disk full or permission denied |

### Recovery

```typescript
try {
  await orchestrator.startFrontScan();
} catch (error) {
  const state = orchestrator.getState();

  if (state.status === 'error' && state.recoverable) {
    console.log('Recoverable error - you can retry');
  } else {
    console.log('Fatal error - cannot continue');
  }
}
```

After a failed front scan, call `startFrontScan()` again. A failed back scan or
save keeps the scanned fronts (`state.batch` is set): retry with
`startBackScan()` or `completeBatch()`. `reset()` discards the fronts.

## Output Structure

Photos are organized by the date OCR extracted (the back's date wins over
the front's). Photos without a date go to `unknown/`:

```text
./scanned-photos/
  ├── raw/                              # unprocessed scans
  └── processed/
      ├── 1987/
      │   └── 06/
      │       ├── 1987-06-14_001_front.jpg
      │       ├── 1987-06-14_001_back.jpg
      │       ├── 1987-06-14_001.json   # sidecar: batch, position, dates, OCR output
      │       └── ...
      └── unknown/
          ├── unknown_001_front.jpg
          ├── unknown_001.json
          └── ...
```

`NNN` is per date (or per `unknown/`) and continues across batches. Dated
photos carry the date in the EXIF `DateTimeOriginal` and `DateTime` tags.
`BatchResult.outputDirectory` is the `processed/` directory.

## Configuration

### Default Settings

```typescript
const DEFAULT_SCAN_OPTIONS = {
  resolution: 300,        // 300 DPI
  colorMode: 'RGB24',     // Full color
  format: 'image/jpeg',   // JPEG format
};

const DEFAULT_OUTPUT_DIR = './scanned-photos';
const DEFAULT_SCAN_TIMEOUT = 120000; // 2 minutes
```

### PNG Archival Copy

Off by default. The constructor option `archivalPng: true` (set by the server
from the environment variable `ARCHIVE_PNG=true`) writes a lossless PNG beside
each JPEG under the same base name, e.g. `1987-06-14_001_front.png`. The PNG
is encoded from the enhanced image before JPEG compression; the scan itself is
still fetched from the scanner as JPEG. The PNG carries no EXIF date.

### Enhancement Preset

Uses `PRESET_STANDARD` by default:

- Normalization: ✓
- Sharpening: ✓
- White balance: ✓
- JPEG quality: 95

## Examples

See `scan-orchestrator.example.ts` for:

- Full workflow with front/back scanning
- Fronts-only workflow
- Event-driven UI integration

## Future Enhancements

Planned improvements:

- [ ] Resume interrupted batches
- [ ] Advanced pairing using image similarity
- [ ] Parallel processing for multiple photos
- [ ] Real-time preview during scanning

## Testing

The orchestrator is designed for integration testing:

```typescript
// Mock scanner for testing
const orchestrator = createScanOrchestrator({
  outputDirectory: './tmp/test-output',
  scanTimeout: 5000,
});

// Test state transitions
expect(orchestrator.getState().status).toBe('idle');
await orchestrator.startFrontScan(mockOptions);
expect(orchestrator.getState().status).toBe('ready_for_backs');
```

## License

Part of the PhotoScan project.
