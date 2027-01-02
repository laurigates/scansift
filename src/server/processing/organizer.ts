/**
 * Output organization for processed photos.
 *
 * Decides where a photo pair is written (date-based layout, FR-7.1/7.2),
 * builds its sidecar JSON (FR-7.3) and writes the extracted date to EXIF
 * (FR-6.3). Path and sidecar construction are pure; only nextSequence reads
 * the filesystem and only writeExifDate touches image files.
 *
 * @module organizer
 */

import { readdir } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { crc32 } from 'node:zlib';
import type { DatePrecision, GridPosition, PhotoMetadata, PhotoPair } from '@/shared/types';

/** Directory under the output root that holds the organized photos. */
export const PROCESSED_DIR = 'processed';

/** Directory (and file name prefix) for photos without an extracted date. */
const UNKNOWN_NAME = 'unknown';

/**
 * Where one photo pair is written.
 */
export interface OutputPaths {
  directory: string;
  frontPath: string;
  backPath: string;
  /** PNG archival copy of the front; written only when archival is on. */
  frontArchivalPath: string;
  /** PNG archival copy of the back; written only when archival is on. */
  backArchivalPath: string;
  sidecarPath: string;
}

/**
 * OCR output of one side of a photo as stored in the sidecar.
 */
export interface SidecarOcr {
  extractedText: string | null;
  /** Same format as `Sidecar.photoDate`. */
  extractedDate: string | null;
  confidence: number;
  words: Array<{ text: string; confidence: number }>;
}

/**
 * Sidecar JSON written next to each photo pair.
 */
export interface Sidecar {
  batchId: string;
  gridPosition: GridPosition;
  /** ISO-8601 timestamp of the front scan. */
  scanDate: string;
  /**
   * Local calendar date the photo was dated to, as far as it is known:
   * YYYY-MM-DD, YYYY-MM or YYYY. Null for an undated photo.
   */
  photoDate: string | null;
  /** Precision of `photoDate`, or null for an undated photo. */
  photoDatePrecision: DatePrecision | null;
  /** File name of the front image, relative to the sidecar. */
  front: string;
  /** File name of the back image, or null for a front-only pair. */
  back: string | null;
  /** File name of the front's archival PNG, or null when there is none. */
  frontArchival: string | null;
  /** File name of the back's archival PNG, or null when there is none. */
  backArchival: string | null;
  ocr: { front: SidecarOcr | null; back: SidecarOcr | null };
}

const pad = (value: number, width: number): string => String(value).padStart(width, '0');

/** Number of date fields (year, month, day) known at each precision. */
const KNOWN_FIELDS: Record<DatePrecision, number> = { year: 1, month: 2, day: 3 };

/**
 * The known parts of a date: year, month and day, zero-padded. They come from
 * the local calendar fields. chrono-node returns local-time dates, so
 * toISOString() could shift the day across the UTC boundary.
 */
const knownDateParts = (date: Date, precision: DatePrecision): string[] =>
  [pad(date.getFullYear(), 4), pad(date.getMonth() + 1, 2), pad(date.getDate(), 2)].slice(
    0,
    KNOWN_FIELDS[precision],
  );

/**
 * Format a date as YYYY-MM-DD, YYYY-MM or YYYY, depending on its precision.
 */
export const formatPhotoDate = (date: Date, precision: DatePrecision = 'day'): string =>
  knownDateParts(date, precision).join('-');

/**
 * OCR output of the side a pair is dated by. Dates are normally written on
 * the back, so back OCR wins over front.
 */
const datedSide = (pair: PhotoPair): PhotoMetadata | undefined =>
  pair.back?.metadata?.extractedDate ? pair.back.metadata : pair.front.metadata;

/**
 * The date a pair is organized under.
 */
export const resolvePhotoDate = (pair: PhotoPair): Date | undefined =>
  datedSide(pair)?.extractedDate;

/**
 * Precision of the date returned by resolvePhotoDate.
 */
export const resolvePhotoDatePrecision = (pair: PhotoPair): DatePrecision =>
  datedSide(pair)?.extractedDatePrecision ?? 'day';

/**
 * File name prefix shared by every file of a photo dated to `date`
 * (YYYY-MM-DD, or shorter for a lower precision), or the undated prefix.
 */
export const outputPrefix = (date: Date | undefined, precision: DatePrecision = 'day'): string =>
  date ? formatPhotoDate(date, precision) : UNKNOWN_NAME;

/**
 * Directory a photo dated to `date` is written to: YYYY/MM, or YYYY when only
 * the year is known.
 */
export const outputDirectoryFor = (
  root: string,
  date: Date | undefined,
  precision: DatePrecision = 'day',
): string =>
  date
    ? join(root, PROCESSED_DIR, ...knownDateParts(date, precision).slice(0, 2))
    : join(root, PROCESSED_DIR, UNKNOWN_NAME);

/**
 * Build the output paths for one photo pair.
 *
 * Dated:      {root}/processed/YYYY/MM/YYYY-MM-DD_NNN_front.jpg
 * Month only: {root}/processed/YYYY/MM/YYYY-MM_NNN_front.jpg
 * Year only:  {root}/processed/YYYY/YYYY_NNN_front.jpg
 * Undated:    {root}/processed/unknown/unknown_NNN_front.jpg
 */
export const buildOutputPaths = (
  root: string,
  date: Date | undefined,
  sequence: number,
  precision: DatePrecision = 'day',
): OutputPaths => {
  const directory = outputDirectoryFor(root, date, precision);
  const base = `${outputPrefix(date, precision)}_${pad(sequence, 3)}`;
  return {
    directory,
    frontPath: join(directory, `${base}_front.jpg`),
    backPath: join(directory, `${base}_back.jpg`),
    frontArchivalPath: join(directory, `${base}_front.png`),
    backArchivalPath: join(directory, `${base}_back.png`),
    sidecarPath: join(directory, `${base}.json`),
  };
};

/**
 * Next free sequence number for `prefix` in `directory`: one past the highest
 * NNN among existing `{prefix}_NNN...` files, so a later batch never
 * overwrites an earlier one. A missing directory counts as empty.
 *
 * Not safe against concurrent writers to the same directory.
 */
export const nextSequence = async (directory: string, prefix: string): Promise<number> => {
  let entries: string[];
  try {
    entries = await readdir(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return 1;
    }
    throw error;
  }

  const highest = entries.reduce((max, entry) => {
    if (!entry.startsWith(`${prefix}_`)) {
      return max;
    }
    const match = /^(\d+)[_.]/.exec(entry.slice(prefix.length + 1));
    return match?.[1] ? Math.max(max, Number(match[1])) : max;
  }, 0);

  return highest + 1;
};

const toSidecarOcr = (metadata: PhotoMetadata | undefined): SidecarOcr | null =>
  metadata
    ? {
        extractedText: metadata.extractedText ?? null,
        extractedDate: metadata.extractedDate
          ? formatPhotoDate(metadata.extractedDate, metadata.extractedDatePrecision)
          : null,
        confidence: metadata.confidence,
        words: metadata.words ?? [],
      }
    : null;

/**
 * Build the sidecar JSON for one photo pair. Text is kept whether or not a
 * date was found (FR-6.4).
 */
export const buildSidecar = (
  pair: PhotoPair,
  paths: OutputPaths,
  batchId: string,
  scanTimestamp: Date,
): Sidecar => {
  const photoDate = resolvePhotoDate(pair);
  const precision = resolvePhotoDatePrecision(pair);
  return {
    batchId,
    gridPosition: pair.position,
    scanDate: scanTimestamp.toISOString(),
    photoDate: photoDate ? formatPhotoDate(photoDate, precision) : null,
    photoDatePrecision: photoDate ? precision : null,
    front: basename(paths.frontPath),
    back: pair.back ? basename(paths.backPath) : null,
    frontArchival: pair.front.archivalImage ? basename(paths.frontArchivalPath) : null,
    backArchival: pair.back?.archivalImage ? basename(paths.backArchivalPath) : null,
    ocr: {
      front: toSidecarOcr(pair.front.metadata),
      back: toSidecarOcr(pair.back?.metadata),
    },
  };
};

/**
 * EXIF data as a TIFF structure: DateTime in IFD0, DateTimeOriginal in the
 * Exif IFD. Big-endian; every offset counts from the start of the structure.
 */
const buildExifTiff = (date: Date): Buffer => {
  const exifDate =
    `${pad(date.getFullYear(), 4)}:${pad(date.getMonth() + 1, 2)}:${pad(date.getDate(), 2)} ` +
    `${pad(date.getHours(), 2)}:${pad(date.getMinutes(), 2)}:${pad(date.getSeconds(), 2)}\0`;

  // An IFD with two entries is 2 + 2 * 12 + 4 = 30 bytes.
  const IFD0 = 8;
  const EXIF_IFD = IFD0 + 30;
  const DATE_TIME = EXIF_IFD + 30;
  const DATE_TIME_ORIGINAL = DATE_TIME + exifDate.length;
  const ASCII = 2;
  const LONG = 4;
  const UNDEFINED = 7;

  const tiff = Buffer.alloc(DATE_TIME_ORIGINAL + exifDate.length);
  const writeEntry = (at: number, tag: number, type: number, count: number, value: number) => {
    tiff.writeUInt16BE(tag, at);
    tiff.writeUInt16BE(type, at + 2);
    tiff.writeUInt32BE(count, at + 4);
    tiff.writeUInt32BE(value, at + 8);
  };

  tiff.write('MM\0*', 0, 'latin1');
  tiff.writeUInt32BE(IFD0, 4);
  tiff.writeUInt16BE(2, IFD0);
  writeEntry(IFD0 + 2, 0x0132, ASCII, exifDate.length, DATE_TIME);
  writeEntry(IFD0 + 14, 0x8769, LONG, 1, EXIF_IFD);
  tiff.writeUInt16BE(2, EXIF_IFD);
  // ExifVersion is mandatory; its four characters ("0232") are stored inline.
  writeEntry(EXIF_IFD + 2, 0x9000, UNDEFINED, 4, 0x30323332);
  writeEntry(EXIF_IFD + 14, 0x9003, ASCII, exifDate.length, DATE_TIME_ORIGINAL);
  tiff.write(exifDate, DATE_TIME, 'latin1');
  tiff.write(exifDate, DATE_TIME_ORIGINAL, 'latin1');
  return tiff;
};

const EXIF_HEADER = Buffer.from('Exif\0\0', 'latin1');

/**
 * Insert an EXIF APP1 segment into a JPEG, after the JFIF APP0 segment when
 * there is one. An EXIF segment already present is replaced.
 */
const insertJpegExif = (jpeg: Buffer, tiff: Buffer): Buffer => {
  const header = Buffer.from([0xff, 0xe1, 0, 0]);
  header.writeUInt16BE(2 + EXIF_HEADER.length + tiff.length, 2);

  // APPn and COM segments precede everything that affects decoding.
  const jfif: Buffer[] = [];
  const others: Buffer[] = [];
  let offset = 2;
  while (offset + 4 <= jpeg.length && jpeg[offset] === 0xff) {
    const marker = jpeg[offset + 1] ?? 0;
    if ((marker < 0xe0 || marker > 0xef) && marker !== 0xfe) {
      break;
    }
    const end = offset + 2 + jpeg.readUInt16BE(offset + 2);
    const segment = jpeg.subarray(offset, end);
    if (marker === 0xe0) {
      jfif.push(segment);
    } else if (marker !== 0xe1 || !segment.subarray(4, 10).equals(EXIF_HEADER)) {
      others.push(segment);
    }
    offset = end;
  }

  return Buffer.concat([
    jpeg.subarray(0, 2),
    ...jfif,
    header,
    EXIF_HEADER,
    tiff,
    ...others,
    jpeg.subarray(offset),
  ]);
};

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** End of the IHDR chunk, which is always first and always 25 bytes long. */
const PNG_IHDR_END = PNG_SIGNATURE.length + 25;

/**
 * Insert an eXIf chunk into a PNG, right after the IHDR chunk. The archival
 * PNGs come from enhancePhoto, which writes no eXIf chunk of its own.
 */
const insertPngExif = (png: Buffer, tiff: Buffer): Buffer => {
  const typeAndData = Buffer.concat([Buffer.from('eXIf', 'latin1'), tiff]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(tiff.length);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(typeAndData));
  return Buffer.concat([
    png.subarray(0, PNG_IHDR_END),
    length,
    typeAndData,
    crc,
    png.subarray(PNG_IHDR_END),
  ]);
};

/**
 * Write `date` to the EXIF DateTimeOriginal and DateTime tags of a JPEG or PNG.
 *
 * The EXIF data is inserted into the existing bytes. The image data is
 * copied as is, so dated and undated photos both keep the single JPEG encode
 * of enhancePhoto.
 *
 * EXIF has no widely supported way to leave out the day, so a month-only date
 * is written as the 1st of the month and a year-only date as January 1st, at
 * 12:00:00. The sidecar's photoDatePrecision tells such a date from a real one.
 *
 * @throws if the buffer is neither a JPEG nor a PNG
 */
export const writeExifDate = async (image: Buffer, date: Date): Promise<Buffer> => {
  if (image.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) {
    return insertPngExif(image, buildExifTiff(date));
  }
  if (image[0] !== 0xff || image[1] !== 0xd8) {
    throw new Error('Cannot write EXIF date: not a JPEG or PNG image');
  }
  return insertJpegExif(image, buildExifTiff(date));
};
