/**
 * Server entry for the Playwright tests.
 *
 * Runs the real server from source, with two libraries replaced before it is
 * loaded:
 *   - bonjour-service, so discovery finds only the fake scanner the tests
 *     start on E2E_SCANNER_PORT, never a real one on the network;
 *   - tesseract.js, which would download its language model on first use.
 */

import { EventEmitter } from 'node:events';

const scannerPort = Number(process.env.E2E_SCANNER_PORT);

class FakeBonjour {
  find() {
    const browser = Object.assign(new EventEmitter(), { stop: () => undefined });
    queueMicrotask(() =>
      browser.emit('up', {
        name: 'Fake eSCL Scanner',
        host: '127.0.0.1',
        port: scannerPort,
        addresses: ['127.0.0.1'],
        txt: { ty: 'Fake eSCL Scanner' },
      }),
    );
    return browser;
  }
  destroy() {}
}

const fakeTesseract = {
  OEM: { LSTM_ONLY: 1 },
  createWorker: async () => ({
    recognize: async () => ({ data: { text: '', confidence: 0, words: [] } }),
    terminate: async () => undefined,
  }),
};

Bun.plugin({
  name: 'e2e-stubs',
  setup(build) {
    build.module('bonjour-service', () => ({
      exports: { default: FakeBonjour },
      loader: 'object',
    }));
    build.module('tesseract.js', () => ({ exports: { default: fakeTesseract }, loader: 'object' }));
  },
});

const { createApp } = await import('../../src/server/index');
const app = await createApp();
await app.listen({ port: Number(process.env.PORT), host: '127.0.0.1' });
