/**
 * OCR processing module for extracting text and dates from photo images.
 *
 * Uses Tesseract.js for text recognition and chrono-node for date parsing.
 * Returns a PhotoMetadata record that can be attached to CroppedPhoto / Photo
 * records flowing through the scan pipeline.
 *
 * @module ocr
 */

import { parse } from 'chrono-node';
import Tesseract from 'tesseract.js';
import type { DatePrecision, PhotoMetadata } from '@/shared/types';
import { OcrError } from '../errors';
import { logger } from '../logger';

/**
 * Minimum word confidence threshold (0–100) below which words are excluded
 * from the aggregated text and word list.
 */
const MIN_WORD_CONFIDENCE = 30;

/**
 * Reference dates for chrono-node. Two of them, so that a year taken from the
 * reference date can be told from one that is in the text.
 */
const REFERENCE_DATES = [new Date(2000, 0, 1, 12), new Date(2010, 0, 1, 12)] as const;

/** An abbreviated year: '87 (also with a typographic apostrophe or backtick). */
const APOSTROPHE_YEAR = /(?<!\w)['\u2018\u2019`](\d{2})(?!\w)/g;

/**
 * Write '87 as 1987, which chrono-node does not read. A photo cannot be from
 * the future, so the century is the latest one that does not put it there.
 */
const expandApostropheYears = (text: string): string =>
  text.replace(APOSTROPHE_YEAR, (_, digits: string) => {
    const year = 2000 + Number(digits);
    return String(year > new Date().getFullYear() ? year - 100 : year);
  });

/**
 * Find the first date in `text` whose year is written in the text.
 *
 * chrono-node completes partial expressions from a reference date: "June 14"
 * gets the nearest year and "yesterday" a full date. Such a year says nothing
 * about the photo, so those expressions are skipped. A missing day or month
 * is reported through the precision instead, and set to the 1st / January.
 * chrono-node does not parse a bare year ("1985", "Summer 1985").
 */
const findPhotoDate = (rawText: string): { date: Date; precision: DatePrecision } | undefined => {
  const text = expandApostropheYears(rawText);
  const [results, others] = REFERENCE_DATES.map((reference) => parse(text, reference));
  const match = results?.find((result) =>
    others?.some(
      (other) =>
        other.index === result.index && other.start.get('year') === result.start.get('year'),
    ),
  );
  const start = match?.start;
  const parsedYear = start?.get('year');
  if (!start || parsedYear == null) {
    return undefined;
  }

  // chrono-node reads 6/14/49 as 2049. A future year written in full is
  // misread text, not a date.
  let year = parsedYear;
  if (year > new Date().getFullYear()) {
    if (match.text.includes(String(year))) {
      return undefined;
    }
    year -= 100;
  }

  if (!start.isCertain('month')) {
    return { date: new Date(year, 0, 1, 12), precision: 'year' };
  }
  if (!start.isCertain('day')) {
    return { date: new Date(year, (start.get('month') ?? 1) - 1, 1, 12), precision: 'month' };
  }
  const date = start.date();
  date.setFullYear(year);
  return { date, precision: 'day' };
};

/**
 * Extract text and date metadata from a photo image buffer.
 *
 * Runs Tesseract OCR on the image and attempts to parse any date expression
 * found in the extracted text using chrono-node. The function always resolves
 * (never throws on empty / unreadable input) — it returns a zero-confidence
 * PhotoMetadata when no text is found, and propagates OcrError only for
 * hard failures (e.g., corrupt image that Tesseract cannot open).
 *
 * @param image - JPEG or PNG buffer to analyse
 * @returns Resolved PhotoMetadata with extractedText, extractedDate (and its
 *   precision), confidence, words
 * @throws OcrError if Tesseract cannot process the image at all
 */
export async function extractMetadata(image: Buffer): Promise<PhotoMetadata> {
  if (image.length === 0) {
    logger.debug('OCR skipped: empty image buffer');
    return { confidence: 0, words: [] };
  }

  let worker: Tesseract.Worker | null = null;

  try {
    // Suppress Tesseract's internal progress logging — we use our own.
    worker = await Tesseract.createWorker('eng', Tesseract.OEM.LSTM_ONLY, {
      logger: () => undefined,
    });

    const { data } = await worker.recognize(image);

    // Collect high-confidence words
    const words = data.words
      .filter((w) => w.confidence >= MIN_WORD_CONFIDENCE)
      .map((w) => ({ text: w.text, confidence: w.confidence / 100 }));

    const extractedText = data.text.trim();

    if (!extractedText) {
      logger.debug('OCR complete: no text found in image');
      return { confidence: data.confidence / 100, words: [] };
    }

    logger.debug(
      { textLength: extractedText.length, confidence: data.confidence },
      'OCR complete: text extracted',
    );

    const photoDate = findPhotoDate(extractedText);

    if (photoDate) {
      logger.info(
        { extractedDate: photoDate.date, precision: photoDate.precision },
        'OCR date extracted',
      );
    }

    const result: PhotoMetadata = {
      extractedText,
      confidence: data.confidence / 100,
      words,
    };
    if (photoDate) {
      result.extractedDate = photoDate.date;
      result.extractedDatePrecision = photoDate.precision;
    }
    return result;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.error({ err: error }, 'OCR failed');
    throw new OcrError(`OCR processing failed: ${message}`);
  } finally {
    if (worker) {
      await worker.terminate();
    }
  }
}
