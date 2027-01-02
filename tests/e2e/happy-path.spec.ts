/**
 * Browser tests of the scan workflow.
 *
 * playwright.config.ts builds the client in development mode, so React's
 * warnings reach the console and StrictMode runs effects twice, and starts the real server through
 * tests/e2e/server.ts. The scanner is the fake eSCL server, started here so a
 * test can make it slow or make it fail. Files land in E2E_OUTPUT_DIR.
 */

import { readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, type Page, test } from '@playwright/test';
import { type FakeScanner, startFakeScanner } from '../integration/fake-escl-server';

const outputDir = process.env.E2E_OUTPUT_DIR ?? '';
/** Polls once per second, so this scan stays in flight for several seconds. */
const SLOW_SCAN = ['Processing', 'Processing', 'Processing', 'Processing', 'Idle'] as const;

let scanner: FakeScanner;
let consoleProblems: string[];

const savedFiles = async (): Promise<string[]> => {
  const files = await readdir(join(outputDir, 'processed'), { recursive: true }).catch(() => []);
  return files.filter((file) => file.endsWith('.jpg')).sort();
};

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const skipButton = (page: Page) => page.getByRole('button', { name: /^skip scanning backs/i });

const scanFronts = async (page: Page) => {
  await button(page, 'Scan Fronts').click();
  await expect(page.getByText('4 photos ready')).toBeVisible({ timeout: 20_000 });
};

test.beforeAll(async () => {
  scanner = await startFakeScanner({}, Number(process.env.E2E_SCANNER_PORT));
});

test.afterAll(async () => {
  await scanner.stop();
  await rm(outputDir, { recursive: true, force: true });
});

test.beforeEach(async ({ page, request }) => {
  scanner.configure({ stateSequence: ['Processing', 'Idle'], failNthDocumentDownload: null });
  await request.post('/api/scan/reset');
  await rm(join(outputDir, 'processed'), { recursive: true, force: true });

  // React reports its warnings through console.error.
  consoleProblems = [];
  page.on('console', (message) => {
    if (message.type() === 'error' || message.type() === 'warning') {
      consoleProblems.push(message.text());
    }
  });
  page.on('pageerror', (error) => consoleProblems.push(String(error)));

  await page.goto('/');
  // Two discovery rounds of 5 s each run before the status is known.
  await expect(page.getByText('Scanner Connected')).toBeVisible({ timeout: 20_000 });
});

test.afterEach(() => {
  expect(consoleProblems).toEqual([]);
});

test('page loads with header, scanner status, and primary scan button', async ({ page }) => {
  await expect(page.getByRole('heading', { name: /photoscan/i })).toBeVisible();
  await expect(page.getByTestId('scanner-status')).toBeVisible();
  await expect(button(page, 'Scan Fronts')).toBeEnabled();
  await expect(page.getByRole('button', { name: /refresh scanner status/i })).toBeVisible();
});

test('front and back scans are paired and saved, and a new batch can follow', async ({ page }) => {
  await scanFronts(page);

  // Previews: the lightbox covers the viewport and closes again.
  await page.getByRole('button', { name: 'View Top Left photo in full size' }).click();
  const lightbox = page.getByRole('dialog', { name: 'Full size photo view' });
  expect(await lightbox.boundingBox()).toMatchObject({ x: 0, y: 0, ...page.viewportSize() });
  await page.getByRole('button', { name: 'Close lightbox' }).click();
  await expect(lightbox).toBeHidden();

  await button(page, 'Scan Backs').click();
  await expect(page.getByText('Batch complete!')).toBeVisible({ timeout: 20_000 });
  await expect(page.getByText('4 photos saved successfully')).toBeVisible();

  const files = await savedFiles();
  expect(files.filter((file) => file.endsWith('_front.jpg'))).toHaveLength(4);
  expect(files.filter((file) => file.endsWith('_back.jpg'))).toHaveLength(4);

  // The result stays on screen, also for a page opened afterwards.
  await page.waitForTimeout(1000);
  await expect(page.getByText('Batch complete!')).toBeVisible();
  await page.reload();
  await expect(page.getByText('Batch complete!')).toBeVisible();

  await page.getByRole('button', { name: 'Start a new batch of photos' }).click();
  await expect(page.getByText('Batch complete!')).toBeHidden();
  await scanFronts(page);
});

test('skip backs saves the fronts without further clicks', async ({ page }) => {
  await scanFronts(page);
  await skipButton(page).click();

  await expect(page.getByText('4 photos saved successfully')).toBeVisible();
  const files = await savedFiles();
  expect(files).toHaveLength(4);
  expect(files.every((file) => file.endsWith('_front.jpg'))).toBe(true);
});

test('a front scan can be cancelled and started again', async ({ page }) => {
  scanner.configure({ stateSequence: [...SLOW_SCAN] });
  await button(page, 'Scan Fronts').click();
  await button(page, 'Cancel scan').click();

  await expect(page.getByText('Scan cancelled', { exact: true })).toBeVisible();
  await expect(page.getByText(/^Error/)).toBeHidden();

  scanner.configure({ stateSequence: ['Processing', 'Idle'] });
  await scanFronts(page);
});

test('cancelling a back scan keeps the fronts', async ({ page }) => {
  await scanFronts(page);
  scanner.configure({ stateSequence: [...SLOW_SCAN] });
  await button(page, 'Scan Backs').click();
  await button(page, 'Cancel scan').click();

  await expect(page.getByText('Scan cancelled', { exact: true })).toBeVisible();
  await expect(page.getByText('4 photos ready')).toBeVisible();

  // The cancelled scan's document still arrives; nothing may come of it.
  await page.waitForTimeout(6000);
  await expect(page.getByText('4 photos ready')).toBeVisible();

  await skipButton(page).click();
  await expect(page.getByText('4 photos saved successfully')).toBeVisible();
  expect(await savedFiles()).toHaveLength(4);
});

test('a failed back scan shows the error and can be retried', async ({ page }) => {
  await scanFronts(page);
  scanner.configure({ failNthDocumentDownload: 1 });
  await button(page, 'Scan Backs').click();

  await expect(page.getByText(/^Error/)).toBeVisible({ timeout: 20_000 });
  await expect(page.getByText(/4 scanned fronts are kept/)).toBeVisible();
  await expect(skipButton(page)).toBeVisible();

  await button(page, 'Scan Backs').click();
  await expect(page.getByText('4 photos saved successfully')).toBeVisible({ timeout: 20_000 });
  expect(await savedFiles()).toHaveLength(8);
});
