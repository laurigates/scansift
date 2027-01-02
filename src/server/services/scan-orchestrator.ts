/**
 * Scan Orchestration Service
 *
 * Coordinates the full scanning workflow using a state machine pattern:
 * idle → scanning_fronts → processing_fronts → ready_for_backs → scanning_backs → processing_backs → saving → complete
 *
 * Manages state transitions and integrates all processing modules:
 * - Scanner discovery and communication
 * - Photo detection from scanned images
 * - Image enhancement and cropping
 * - Front/back pairing
 * - Saving to filesystem
 */

import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PROGRESS_WEIGHTS, SCAN_CANCELLED_MESSAGE, TIMEOUTS } from '@shared/constants';
// Import types
import type {
  BatchResult,
  CroppedPhoto,
  DetectedPhoto,
  EnhancementOptions,
  HeldBatch,
  PhotoMetadata,
  PhotoPair,
  ScanOptions,
  ScanResult,
  ScanState,
} from '@/shared/types';
import { batches, type Db, pairs, photos } from '../db';
import { detectPhotos as defaultDetectPhotos } from '../detection/photo-detector';
import { DetectionError, ProcessingError, ScannerError, StorageError } from '../errors';
import { logger } from '../logger';
import { cropPhoto as defaultCropPhoto } from '../processing/cropper';
import { estimateSkewAngle as defaultEstimateSkewAngle } from '../processing/deskew';
import { enhancePhoto as defaultEnhancePhoto, PRESET_STANDARD } from '../processing/enhancer';
import { extractMetadata as defaultExtractMetadata } from '../processing/ocr';
import {
  buildOutputPaths,
  buildSidecar,
  nextSequence,
  outputDirectoryFor,
  outputPrefix,
  PROCESSED_DIR,
  resolvePhotoDate,
  writeExifDate,
} from '../processing/organizer';
import { pairPhotos } from '../processing/pairing';
// Import existing modules
import {
  type DiscoveredScanner,
  cancelScanJob as defaultCancelScanJob,
  discoverScanners as defaultDiscoverScanners,
  performScan as defaultEsclPerformScan,
  type ScanProgressCallback,
} from './scanner';

/**
 * Injectable dependencies for ScanOrchestrator. Used for testing.
 * In production code, leave undefined to use the real implementations.
 */
export interface OrchestratorDependencies {
  discoverScanners?: typeof defaultDiscoverScanners;
  performScan?: typeof defaultEsclPerformScan;
  detectPhotos?: typeof defaultDetectPhotos;
  cropPhoto?: typeof defaultCropPhoto;
  estimateSkewAngle?: typeof defaultEstimateSkewAngle;
  enhancePhoto?: typeof defaultEnhancePhoto;
  extractMetadata?: typeof defaultExtractMetadata;
  cancelScanJob?: typeof defaultCancelScanJob;
  /**
   * Database handle for persisting batches, photos and pairs. When omitted,
   * nothing is persisted (no database file is opened on the caller's behalf).
   */
  db?: Db;
}

/**
 * Constructor options for ScanOrchestrator.
 */
export interface ScanOrchestratorOptions {
  scanTimeout?: number;
  outputDirectory?: string;
  /**
   * Also write a lossless PNG of each enhanced photo beside its JPEG
   * (FR-5.4). Off by default: a PNG is several times the size of the JPEG.
   */
  archivalPng?: boolean;
  deps?: OrchestratorDependencies;
}

/**
 * File paths written by savePair for one photo pair.
 */
interface SavedPairPaths {
  frontPath: string;
  backPath?: string;
}

/**
 * A batch whose save has started. Kept when the save fails, so a retry
 * continues after the last pair written instead of writing all pairs again.
 */
interface PendingSave {
  batchId: string;
  /** The back scan the pairs were built from. */
  back: ScanResult | null;
  photoPairs: PhotoPair[];
  /** Paths of the pairs already written, in photoPairs order. */
  savedPaths: SavedPairPaths[];
}

/**
 * Events emitted by the orchestrator for UI updates
 */
export interface OrchestratorEvents {
  'state:changed': (state: ScanState) => void;
  'scan:started': (scanId: string, type: 'front' | 'back') => void;
  'scan:progress': (scanId: string, progress: number) => void;
  'scan:complete': (scanId: string, photosDetected: number) => void;
  'scan:error': (scanId: string, error: Error) => void;
  'batch:complete': (result: BatchResult) => void;
}

/**
 * Default scan options
 */
const DEFAULT_SCAN_OPTIONS: ScanOptions = {
  resolution: 300,
  colorMode: 'RGB24',
  format: 'image/jpeg',
};

/**
 * Default output directory for saved photos
 */
const DEFAULT_OUTPUT_DIR = './scanned-photos';

/**
 * Smallest estimated skew, in degrees, that is corrected. Rotating resamples
 * the photo and crops its border, so smaller estimates are left alone.
 */
const MIN_DESKEW_DEGREES = 0.5;

/**
 * Present a processed DetectedPhoto in the shape pairPhotos takes.
 */
const toCroppedPhoto = (photo: DetectedPhoto): CroppedPhoto => ({
  image: photo.image,
  position: photo.position,
  bounds: photo.bounds,
  originalBounds: photo.bounds,
  ...(photo.archivalImage && { archivalImage: photo.archivalImage }),
});

/**
 * Scan Orchestrator Service
 *
 * Manages the complete scanning workflow with state tracking and event emission.
 */
export class ScanOrchestrator extends EventEmitter {
  private state: ScanState = { status: 'idle' };
  private currentScanner: DiscoveredScanner | null = null;
  private _frontScanResult: ScanResult | null = null;
  private backScanResult: ScanResult | null = null;
  private scanTimeout: number;
  private outputDirectory: string;
  private discoverScanners: typeof defaultDiscoverScanners;
  private esclPerformScan: typeof defaultEsclPerformScan;
  private detectPhotos: typeof defaultDetectPhotos;
  private cropPhoto: typeof defaultCropPhoto;
  private estimateSkewAngle: typeof defaultEstimateSkewAngle;
  private enhancePhoto: typeof defaultEnhancePhoto;
  private extractMetadata: typeof defaultExtractMetadata;
  private cancelScanJob: typeof defaultCancelScanJob;
  private db: Db | undefined;
  /** Options for every enhancePhoto call; asks for a PNG when archival is on. */
  private enhancementOptions: EnhancementOptions;
  /** When the current batch's front scan was requested; null between batches. */
  private batchStartedAt: Date | null = null;

  private pendingSave: PendingSave | null = null;

  /**
   * In-flight scans, keyed by scanId, from the start of startFrontScan or
   * startBackScan until it stores a result, fails or is cancelled. jobUrl is
   * set only while an eSCL job exists, which is what a cancel has to DELETE.
   */
  private activeScans = new Map<string, { jobUrl?: string }>();
  // scanIds abandoned by abortScan() whose startFrontScan/startBackScan call
  // has not unwound yet. Entries are removed when that call's catch runs.
  private cancelledScans = new Set<string>();

  constructor(options?: ScanOrchestratorOptions) {
    super();
    this.enhancementOptions = options?.archivalPng
      ? { ...PRESET_STANDARD, archivalPng: true }
      : PRESET_STANDARD;
    this.scanTimeout = options?.scanTimeout ?? TIMEOUTS.SCAN_TIMEOUT_MS;
    this.outputDirectory = options?.outputDirectory ?? DEFAULT_OUTPUT_DIR;
    this.discoverScanners = options?.deps?.discoverScanners ?? defaultDiscoverScanners;
    this.esclPerformScan = options?.deps?.performScan ?? defaultEsclPerformScan;
    this.detectPhotos = options?.deps?.detectPhotos ?? defaultDetectPhotos;
    this.cropPhoto = options?.deps?.cropPhoto ?? defaultCropPhoto;
    this.estimateSkewAngle = options?.deps?.estimateSkewAngle ?? defaultEstimateSkewAngle;
    this.enhancePhoto = options?.deps?.enhancePhoto ?? defaultEnhancePhoto;
    this.extractMetadata = options?.deps?.extractMetadata ?? defaultExtractMetadata;
    this.cancelScanJob = options?.deps?.cancelScanJob ?? defaultCancelScanJob;
    this.db = options?.deps?.db;
  }

  /**
   * Get current workflow state
   */
  getState(): ScanState {
    return this.state;
  }

  /**
   * Get current front scan result (read-only access)
   */
  getFrontScanResult(): ScanResult | null {
    return this._frontScanResult;
  }

  /**
   * Check if scanner is ready
   */
  async isScannerReady(): Promise<boolean> {
    try {
      const scanners = await this.discoverScanners(TIMEOUTS.QUICK_DISCOVERY_TIMEOUT_MS);
      this.currentScanner = scanners[0] ?? null;
      return this.currentScanner !== null;
    } catch {
      return false;
    }
  }

  /**
   * Start front scan operation
   *
   * @param options - Scan options (resolution, color mode, format)
   * @returns Promise resolving to scan result with detected photos
   * @throws ScannerError if no scanner found
   * @throws DetectionError if no photos detected
   */
  async startFrontScan(options?: ScanOptions): Promise<ScanResult> {
    // Validate state. After an error, held fronts have to be saved or reset
    // first; an error without them has nothing to lose.
    const { status } = this.state;
    const canStart =
      status === 'idle' ||
      status === 'complete' ||
      (status === 'error' && this._frontScanResult === null);
    if (!canStart) {
      throw new Error(`Cannot start front scan from state: ${this.state.status}`);
    }

    const scanId = randomUUID();
    const mergedOptions = { ...DEFAULT_SCAN_OPTIONS, ...options };
    this.batchStartedAt = new Date();
    this.activeScans.set(scanId, {});

    try {
      // Update state to scanning
      this.updateState({ status: 'scanning_fronts', scanId });
      this.emit('scan:started', scanId, 'front');

      // Discover scanner
      const scanner = await this.ensureScanner();
      this.throwIfCancelled(scanId);

      // Perform scan
      const rawImage = await this.performScan(scanner, mergedOptions, scanId, 'front');
      this.throwIfCancelled(scanId);

      // Save raw scan
      const rawImagePath = await this.saveRawScan(rawImage, scanId, 'front');
      this.throwIfCancelled(scanId);

      // Update state to processing
      this.updateState({
        status: 'processing_fronts',
        scanId,
        progress: 0,
      });

      // Detect photos
      this.emit('scan:progress', scanId, PROGRESS_WEIGHTS.DETECTION_COMPLETE);
      const detectionResult = await this.detectPhotos(rawImage, mergedOptions.resolution);
      this.throwIfCancelled(scanId);

      if (detectionResult.photos.length === 0) {
        throw new DetectionError('No photos detected in scan', 0);
      }

      this.emit('scan:progress', scanId, PROGRESS_WEIGHTS.ENHANCEMENT_COMPLETE);

      // Crop and enhance photos
      const detectedPhotos = await this.cropAndEnhancePhotos(
        rawImage,
        detectionResult.photos,
        scanId,
      );
      this.throwIfCancelled(scanId);

      this.emit('scan:progress', scanId, 100);

      // Create scan result
      const scanResult: ScanResult = {
        scanId,
        photosDetected: detectedPhotos.length,
        rawImagePath,
        timestamp: new Date(),
        detectedPhotos,
        ...(detectionResult.imageDimensions && {
          imageDimensions: detectionResult.imageDimensions,
        }),
      };

      // Store for later pairing
      this._frontScanResult = scanResult;

      // Update state to ready for backs
      this.updateState({
        status: 'ready_for_backs',
        frontScanId: scanId,
        photosDetected: detectedPhotos.length,
      });

      this.emit('scan:complete', scanId, detectedPhotos.length);

      return scanResult;
    } catch (error) {
      // Whoever cancelled the scan already set the state and emitted.
      if (this.cancelledScans.delete(scanId)) {
        throw new Error(SCAN_CANCELLED_MESSAGE);
      }
      this.handleError(scanId, error as Error);
      throw error;
    } finally {
      this.activeScans.delete(scanId);
    }
  }

  /**
   * Start back scan operation
   *
   * Must be called after front scan completes. Also accepted after a failed
   * back scan or save, as long as the fronts are still held.
   *
   * @param options - Scan options (uses same as front scan if not specified)
   * @param behaviour.autoSave - Go straight on to pairing and saving, without
   *   returning to ready_for_backs for a separate completeBatch() call
   * @returns Promise resolving to scan result with detected photos
   * @throws Error if front scan hasn't been completed
   * @throws ScannerError if no scanner found
   */
  async startBackScan(
    options?: ScanOptions,
    { autoSave = false }: { autoSave?: boolean } = {},
  ): Promise<ScanResult> {
    // Validate state
    if (!this.isHoldingFronts()) {
      throw new Error(
        `Cannot start back scan from state: ${this.state.status}. Must complete front scan first.`,
      );
    }

    if (!this._frontScanResult) {
      throw new Error('No front scan result available');
    }

    const scanId = randomUUID();
    const mergedOptions = { ...DEFAULT_SCAN_OPTIONS, ...options };
    this.activeScans.set(scanId, {});
    let scanResult: ScanResult;

    try {
      // Update state to scanning backs
      this.updateState({
        status: 'scanning_backs',
        frontScanId: this._frontScanResult.scanId,
        backScanId: scanId,
      });
      this.emit('scan:started', scanId, 'back');

      // Discover scanner
      const scanner = await this.ensureScanner();
      this.throwIfCancelled(scanId);

      // Perform scan
      const rawImage = await this.performScan(scanner, mergedOptions, scanId, 'back');
      this.throwIfCancelled(scanId);

      // Save raw scan
      const rawImagePath = await this.saveRawScan(rawImage, scanId, 'back');
      this.throwIfCancelled(scanId);

      // Update state to processing
      this.updateState({
        status: 'processing_backs',
        frontScanId: this._frontScanResult.scanId,
        backScanId: scanId,
        progress: 0,
      });

      // Detect photos
      this.emit('scan:progress', scanId, PROGRESS_WEIGHTS.DETECTION_COMPLETE);
      const detectionResult = await this.detectPhotos(rawImage, mergedOptions.resolution);
      this.throwIfCancelled(scanId);

      if (detectionResult.photos.length === 0) {
        throw new DetectionError('No photos detected in back scan', 0);
      }

      this.emit('scan:progress', scanId, PROGRESS_WEIGHTS.ENHANCEMENT_COMPLETE);

      // Crop and enhance photos
      const detectedPhotos = await this.cropAndEnhancePhotos(
        rawImage,
        detectionResult.photos,
        scanId,
      );
      this.throwIfCancelled(scanId);

      this.emit('scan:progress', scanId, 100);

      // Create scan result
      scanResult = {
        scanId,
        photosDetected: detectedPhotos.length,
        rawImagePath,
        timestamp: new Date(),
        detectedPhotos,
        ...(detectionResult.imageDimensions && {
          imageDimensions: detectionResult.imageDimensions,
        }),
      };

      // Store for pairing
      this.backScanResult = scanResult;

      this.emit('scan:complete', scanId, detectedPhotos.length);

      // Without autoSave the caller finishes the batch with completeBatch()
      if (!autoSave) {
        this.updateState({
          status: 'ready_for_backs',
          frontScanId: this._frontScanResult.scanId,
          photosDetected: this._frontScanResult.photosDetected,
        });
      }
    } catch (error) {
      // Whoever cancelled the scan already set the state and emitted.
      if (this.cancelledScans.delete(scanId)) {
        throw new Error(SCAN_CANCELLED_MESSAGE);
      }
      this.handleError(scanId, error as Error, 'backs');
      throw error;
    } finally {
      this.activeScans.delete(scanId);
    }

    if (autoSave) {
      await this.saveBatch(this._frontScanResult);
    }
    return scanResult;
  }

  /**
   * Complete batch: pair fronts with backs and save to filesystem
   *
   * After a failed save, calling it again writes only the pairs still missing.
   *
   * @returns Promise resolving to batch result
   * @throws Error if no front scan available, or while scanning or saving
   */
  async completeBatch(): Promise<BatchResult> {
    if (!this._frontScanResult) {
      throw new Error('No front scan result available to complete batch');
    }
    if (!this.isHoldingFronts()) {
      throw new Error(`Cannot complete batch from state: ${this.state.status}`);
    }
    return this.saveBatch(this._frontScanResult);
  }

  /**
   * Reset orchestrator to idle state, abandoning any scan in flight.
   *
   * @throws Error while a batch is being saved: its files are already being
   *   written, and the save ends in complete or error on its own
   */
  reset(): void {
    if (this.state.status === 'saving') {
      throw new Error('Cannot reset from state: saving');
    }
    for (const scanId of [...this.activeScans.keys()]) {
      void this.abortScan(scanId);
    }
    this.clearBatch();
    this.updateState({ status: 'idle' });
  }

  // ============================================================================
  // Private helper methods
  // ============================================================================

  /**
   * Whether the workflow is waiting, with fronts in hand, for the next step:
   * scan backs, skip them, or save.
   */
  private isHoldingFronts(): boolean {
    const { status } = this.state;
    return this._frontScanResult !== null && (status === 'ready_for_backs' || status === 'error');
  }

  private clearBatch(): void {
    this._frontScanResult = null;
    this.backScanResult = null;
    this.batchStartedAt = null;
    this.pendingSave = null;
  }

  /**
   * Pair the fronts with the current back scan, if any, run OCR and save.
   * Callers check the state; the switch to `saving` here is synchronous.
   */
  private async saveBatch(front: ScanResult): Promise<BatchResult> {
    const back = this.backScanResult;
    if (this.pendingSave?.back !== back) {
      this.pendingSave = null;
    }
    const batchId = this.pendingSave?.batchId ?? randomUUID();

    try {
      this.updateState({ status: 'saving', batchId });

      this.pendingSave ??= {
        batchId,
        back,
        photoPairs: await this.pairAndRead(front, back),
        savedPaths: [],
      };
      const { photoPairs, savedPaths } = this.pendingSave;

      // Photos are organized by extracted date under processed/
      const batchDir = join(this.outputDirectory, PROCESSED_DIR);

      // Save pairs one at a time: each pair's sequence number is read from
      // the files already in its target directory.
      for (const pair of photoPairs.slice(savedPaths.length)) {
        savedPaths.push(await this.savePair(pair, batchId, front.timestamp));
      }

      this.persistBatch(batchId, batchDir, photoPairs, savedPaths);

      const result: BatchResult = {
        batchId,
        pairsSaved: savedPaths.length,
        totalPhotos: front.photosDetected + (back?.photosDetected ?? 0),
        outputDirectory: batchDir,
        timestamp: new Date(),
      };

      // Stays complete, so the result can be shown, until reset() or the next
      // front scan.
      this.clearBatch();
      this.updateState({
        status: 'complete',
        batchId,
        photosSaved: savedPaths.length,
      });

      this.emit('batch:complete', result);

      return result;
    } catch (error) {
      this.handleError(batchId, error as Error, 'save');
      throw error;
    }
  }

  /**
   * Pair fronts with backs and read text and dates from every photo side.
   */
  private async pairAndRead(front: ScanResult, back: ScanResult | null): Promise<PhotoPair[]> {
    // pairPhotos logs its own warnings (duplicate positions, count mismatch,
    // backs without a front). With the dimensions of both scans it tolerates a
    // photo shifting between the two passes.
    const frontDimensions = front.imageDimensions;
    const backDimensions = back?.imageDimensions;
    const { pairs: photoPairs } = pairPhotos(
      front.detectedPhotos.map(toCroppedPhoto),
      (back?.detectedPhotos ?? []).map(toCroppedPhoto),
      {
        ...(frontDimensions && { frontDimensions }),
        ...(backDimensions && { backDimensions }),
      },
    );

    // Enrich pairs with OCR metadata (run in parallel across all photo sides)
    await Promise.all(
      photoPairs
        .flatMap((pair) => (pair.back ? [pair.front, pair.back] : [pair.front]))
        .map(async (side) => {
          side.metadata = await this.enrichWithOcr(side.image);
        }),
    );

    return photoPairs;
  }

  /**
   * Update state and emit change event
   */
  private updateState(newState: ScanState): void {
    this.state = newState;
    this.emit('state:changed', newState);
  }

  /**
   * Handle error and update state. Fronts already scanned are kept and named
   * in the error state, together with the step that failed.
   */
  private handleError(scanId: string, error: Error, failed: HeldBatch['failed'] = 'backs'): void {
    const front = this._frontScanResult;
    const isRecoverable =
      error instanceof ScannerError ||
      error instanceof DetectionError ||
      error instanceof ProcessingError;

    this.updateState({
      status: 'error',
      message: error.message,
      recoverable: isRecoverable,
      ...(front && {
        batch: { frontScanId: front.scanId, photosDetected: front.photosDetected, failed },
      }),
    });

    this.emit('scan:error', scanId, error);
  }

  /**
   * Ensure scanner is available
   */
  private async ensureScanner(): Promise<DiscoveredScanner> {
    if (!this.currentScanner) {
      const scanners = await this.discoverScanners(this.scanTimeout);
      if (scanners.length === 0) {
        throw new ScannerError('No scanner found on network');
      }
      this.currentScanner = scanners[0] ?? null;
    }
    if (!this.currentScanner) {
      throw new ScannerError('No scanner available');
    }
    return this.currentScanner;
  }

  /**
   * Perform actual scan operation using eSCL protocol
   *
   * @param scanner - The discovered scanner
   * @param options - Scan options
   * @param scanId - Unique scan identifier for logging
   * @param type - Whether this is a front or back scan
   * @returns Promise resolving to scanned image buffer
   */
  private async performScan(
    scanner: DiscoveredScanner,
    options: ScanOptions,
    scanId: string,
    type: 'front' | 'back',
  ): Promise<Buffer> {
    logger.info(
      { scanId, type, scanner: scanner.name, resolution: options.resolution },
      'Starting scan',
    );

    // Progress callback that maps eSCL stages to overall progress
    const progressCallback: ScanProgressCallback = (stage, progress) => {
      if (this.cancelledScans.has(scanId)) return;
      let overallProgress = 0;
      switch (stage) {
        case 'initiating':
          overallProgress = Math.round(progress * PROGRESS_WEIGHTS.INITIATING);
          break;
        case 'scanning':
          overallProgress =
            PROGRESS_WEIGHTS.SCANNING_OFFSET + Math.round(progress * PROGRESS_WEIGHTS.SCANNING);
          break;
        case 'downloading':
          overallProgress =
            PROGRESS_WEIGHTS.DOWNLOADING_OFFSET +
            Math.round(progress * PROGRESS_WEIGHTS.DOWNLOADING);
          break;
      }
      this.emit('scan:progress', scanId, overallProgress);
    };

    // Record the job URL as soon as the eSCL job is created, so a cancel can
    // DELETE it. A scan cancelled before this point deletes it right away.
    const onJobCreated = (jobUrl: string) => {
      const active = this.activeScans.get(scanId);
      if (active) {
        active.jobUrl = jobUrl;
      } else {
        void this.deleteJob(jobUrl);
      }
    };

    try {
      // Perform the actual scan using eSCL protocol
      const imageBuffer = await this.esclPerformScan(
        scanner,
        options,
        this.scanTimeout,
        progressCallback,
        onJobCreated,
      );

      logger.info(
        { scanId, sizeMB: (imageBuffer.length / 1024 / 1024).toFixed(2) },
        'Scan complete',
      );

      return imageBuffer;
    } finally {
      // The job is over; a later cancel has nothing to DELETE.
      delete this.activeScans.get(scanId)?.jobUrl;
    }
  }

  /**
   * Cancel an in-flight scan by scanId, in any phase from discovery to
   * processing.
   *
   * A cancelled front scan goes back to idle. A cancelled back scan goes back
   * to ready_for_backs with the fronts kept. Resolves once the eSCL DELETE, if
   * one was needed, is done; the state changes before that. A scanId that
   * matches no scan in flight is a no-op.
   *
   * @returns true if a matching scan was cancelled, false otherwise.
   */
  async cancelScan(scanId: string): Promise<boolean> {
    if (!this.activeScans.has(scanId)) {
      logger.debug({ scanId }, 'cancelScan called for unknown scanId');
      return false;
    }

    logger.info({ scanId }, 'Cancelling scan');
    const jobDeleted = this.abortScan(scanId);

    const front = this._frontScanResult;
    this.updateState(
      front
        ? {
            status: 'ready_for_backs',
            frontScanId: front.scanId,
            photosDetected: front.photosDetected,
          }
        : { status: 'idle' },
    );
    this.emit('scan:error', scanId, new Error(SCAN_CANCELLED_MESSAGE));

    await jobDeleted;
    return true;
  }

  /**
   * Abandon an in-flight scan and DELETE its eSCL job, if it has one.
   *
   * The scan's own call settles later (a document, a scanner error or a
   * timeout). The mark makes startFrontScan/startBackScan stop there without
   * storing a result, touching the state or emitting. The caller sets the
   * state that follows.
   */
  private abortScan(scanId: string): Promise<void> {
    const jobUrl = this.activeScans.get(scanId)?.jobUrl;
    this.cancelledScans.add(scanId);
    this.activeScans.delete(scanId);
    return jobUrl ? this.deleteJob(jobUrl) : Promise.resolve();
  }

  /** DELETE an eSCL job, best effort. */
  private async deleteJob(jobUrl: string): Promise<void> {
    try {
      await this.cancelScanJob(jobUrl);
    } catch (error) {
      logger.warn({ jobUrl, err: error }, 'Failed to delete scan job');
    }
  }

  /**
   * Stop a scan that was abandoned while the awaited step was running.
   */
  private throwIfCancelled(scanId: string): void {
    if (this.cancelledScans.has(scanId)) {
      throw new Error(SCAN_CANCELLED_MESSAGE);
    }
  }

  /**
   * Skip the backs: pair and save the front scans only. Accepted while fronts
   * are waiting for backs, after a failed back scan, and during a back scan,
   * which is abandoned first.
   *
   * @returns true once the batch is saved, false when there is nothing to skip
   * @throws StorageError when the save fails; the fronts are kept
   */
  async skipBacks(): Promise<boolean> {
    const { status } = this.state;
    const front = this._frontScanResult;
    const scanningBacks = status === 'scanning_backs' || status === 'processing_backs';
    if (!front || !(scanningBacks || this.isHoldingFronts())) {
      logger.warn({ state: status }, 'skipBacks called without fronts waiting for backs');
      return false;
    }

    // Not awaited: an unresponsive scanner must not hold up the save.
    for (const scanId of [...this.activeScans.keys()]) {
      void this.abortScan(scanId);
    }

    logger.info('skipBacks: saving fronts only');
    this.backScanResult = null;
    await this.saveBatch(front);
    return true;
  }

  /**
   * Save raw scan to temporary storage
   */
  private async saveRawScan(
    buffer: Buffer,
    scanId: string,
    type: 'front' | 'back',
  ): Promise<string> {
    const rawDir = join(this.outputDirectory, 'raw');
    await mkdir(rawDir, { recursive: true });

    const filename = `${scanId}-${type}.jpg`;
    const filepath = join(rawDir, filename);

    await writeFile(filepath, buffer);
    return filepath;
  }

  /**
   * Crop, deskew and enhance detected photos
   */
  private async cropAndEnhancePhotos(
    rawImage: Buffer,
    detectedPhotos: DetectedPhoto[],
    _scanId: string,
  ): Promise<DetectedPhoto[]> {
    const processed: DetectedPhoto[] = [];

    for (const photo of detectedPhotos) {
      try {
        // Extract region from raw image. cropPhoto clamps a region that
        // overruns the scan and throws on one it cannot use; cropAllPhotos is
        // not used because it drops such photos silently.
        const cropped = await this.cropPhoto(rawImage, photo.bounds);

        // Straighten (FR-5.2) and enhance the cropped photo
        const skew = await this.estimateSkewAngle(cropped);
        const enhanced = await this.enhancePhoto(
          cropped,
          Math.abs(skew) >= MIN_DESKEW_DEGREES
            ? { ...this.enhancementOptions, rotation: skew }
            : this.enhancementOptions,
        );

        // Update photo with processed image
        processed.push({
          ...photo,
          image: enhanced.buffer,
          ...(enhanced.archivalBuffer && { archivalImage: enhanced.archivalBuffer }),
        });
      } catch (error) {
        logger.error({ position: photo.position, err: error }, 'Failed to process photo');
        throw new ProcessingError(`Failed to enhance photo at ${photo.position}`);
      }
    }

    return processed;
  }

  /**
   * Run OCR on a single image buffer and attach metadata.
   * Errors are caught and logged — a failed OCR never aborts the batch.
   */
  private async enrichWithOcr(image: Buffer): Promise<PhotoMetadata> {
    try {
      return await this.extractMetadata(image);
    } catch (error) {
      logger.warn({ err: error }, 'OCR enrichment failed for photo; continuing without metadata');
      return { confidence: 0, words: [] };
    }
  }

  /**
   * Write the batch, one photos row per pair and one pairs row per pair in a
   * single transaction. A photos row models one physical photo (front plus
   * optional back), so pairs.back_photo_id stays null.
   *
   * Errors are caught and logged — the files are already on disk, so a failed
   * database write never aborts the batch.
   */
  private persistBatch(
    batchId: string,
    batchDir: string,
    photoPairs: PhotoPair[],
    savedPaths: SavedPairPaths[],
  ): void {
    const db = this.db;
    const front = this._frontScanResult;
    if (!db || !front) {
      return;
    }

    try {
      const back = this.backScanResult;
      const scanDate = front.timestamp.toISOString();
      const detectionConfidence = new Map(
        front.detectedPhotos.map((photo) => [photo.position, photo.confidence]),
      );

      db.transaction((tx) => {
        tx.insert(batches)
          .values({
            id: batchId,
            startedAt: (this.batchStartedAt ?? front.timestamp).toISOString(),
            completedAt: new Date().toISOString(),
            status: 'complete',
            outputDirectory: batchDir,
          })
          .run();

        photoPairs.forEach((pair, index) => {
          const paths = savedPaths[index];
          if (!paths) {
            throw new Error(`No saved paths for pair ${index}`);
          }
          // Text is normally written on the back, so back OCR wins over front.
          const backMeta = pair.back?.metadata;
          const frontMeta = pair.front.metadata;
          const textMeta = backMeta?.extractedText
            ? backMeta
            : frontMeta?.extractedText
              ? frontMeta
              : undefined;
          const photoDate = backMeta?.extractedDate ?? frontMeta?.extractedDate;

          const photoRow = tx
            .insert(photos)
            .values({
              batchId,
              frontFilePath: paths.frontPath,
              backFilePath: paths.backPath ?? null,
              originalFrontPath: front.rawImagePath,
              originalBackPath: pair.back && back ? back.rawImagePath : null,
              scanDate,
              photoDate: photoDate?.toISOString() ?? null,
              extractedText: textMeta?.extractedText ?? null,
              gridPosition: pair.position,
              // OCR confidence of the side the text came from; without OCR
              // text, the front's detection confidence.
              confidenceScore:
                textMeta?.confidence ?? detectionConfidence.get(pair.position) ?? null,
            })
            .returning({ id: photos.id })
            .get();

          tx.insert(pairs).values({ batchId, frontPhotoId: photoRow.id, backPhotoId: null }).run();
        });
      });
    } catch (error) {
      logger.error(
        { batchId, err: error },
        'Failed to persist batch to database; photos remain on disk',
      );
    }
  }

  /**
   * Save a photo pair and its sidecar JSON to the date-based layout:
   * processed/YYYY/MM/YYYY-MM-DD_NNN_{front|back}.jpg, or processed/unknown/
   * when no date was extracted. The extracted date is written to EXIF.
   * A side that carries an archival PNG gets it written under the same base
   * name with a .png extension; the PNG gets no EXIF date.
   */
  private async savePair(
    pair: PhotoPair,
    batchId: string,
    scanTimestamp: Date,
  ): Promise<SavedPairPaths> {
    try {
      const photoDate = resolvePhotoDate(pair);
      const directory = outputDirectoryFor(this.outputDirectory, photoDate);
      await mkdir(directory, { recursive: true });

      const sequence = await nextSequence(directory, outputPrefix(photoDate));
      const paths = buildOutputPaths(this.outputDirectory, photoDate, sequence);
      const withDate = (image: Buffer): Promise<Buffer> | Buffer =>
        photoDate ? writeExifDate(image, photoDate) : image;

      // Save front
      await writeFile(paths.frontPath, await withDate(pair.front.image));
      if (pair.front.archivalImage) {
        await writeFile(paths.frontArchivalPath, pair.front.archivalImage);
      }

      // Save back if available
      const saved: SavedPairPaths = { frontPath: paths.frontPath };
      if (pair.back) {
        await writeFile(paths.backPath, await withDate(pair.back.image));
        saved.backPath = paths.backPath;
        if (pair.back.archivalImage) {
          await writeFile(paths.backArchivalPath, pair.back.archivalImage);
        }
      }

      const sidecar = buildSidecar(pair, paths, batchId, scanTimestamp);
      await writeFile(paths.sidecarPath, `${JSON.stringify(sidecar, null, 2)}\n`);

      logger.debug({ sequence, directory }, 'Saved photo pair');
      return saved;
    } catch (error) {
      throw new StorageError(
        `Failed to save photo pair: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}

/**
 * Create a new scan orchestrator instance
 */
export const createScanOrchestrator = (options?: ScanOrchestratorOptions): ScanOrchestrator => {
  return new ScanOrchestrator(options);
};
