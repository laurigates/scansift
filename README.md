<p align="center">
  <img src="assets/icon-512.png" alt="ScanSift" width="128" height="128">
</p>

<h1 align="center">ScanSift</h1>

<p align="center">
  Network-enabled batch photo scanning application for digitizing physical photo collections.
</p>

<p align="center">
  <a href="https://github.com/laurigates/scansift/blob/main/LICENSE"><img src="https://img.shields.io/github/license/laurigates/scansift" alt="License"></a>
  <a href="https://github.com/laurigates/scansift"><img src="https://img.shields.io/github/stars/laurigates/scansift" alt="GitHub stars"></a>
  <img src="https://img.shields.io/badge/runtime-Bun-f9f1e1" alt="Bun">
  <img src="https://img.shields.io/badge/TypeScript-5.9-blue" alt="TypeScript">
</p>

## Features

- **Scanner Discovery**: Automatic detection of eSCL-compatible scanners via mDNS/Bonjour
- **Photo Detection**: Intelligent detection and cropping of multiple photos per scan using edge analysis
- **Batch Processing**: Scan multiple photos at once and automatically separate them
- **Real-time Progress**: WebSocket-based UI updates during scanning and processing
- **Date Extraction**: OCR-based detection of dates from photo backs

## Tech Stack

- **Runtime**: [Bun](https://bun.sh)
- **Server**: Fastify with Socket.IO
- **Client**: React 19 with Vite, Tailwind CSS
- **Image Processing**: Sharp
- **OCR**: Tesseract.js, with chrono-node for dates
- **State Management**: Zustand
- **Database**: SQLite with Drizzle ORM
- **Testing**: Bun test, Playwright

## Getting Started

### Prerequisites

- [Bun](https://bun.sh) >= 1.0
- An eSCL-compatible scanner on your network

### Installation

```bash
bun install
```

### Development

`just --list` shows recipes for the common commands.

```bash
# Start development server (API + client)
bun run dev

# Or run separately
bun run dev:server  # API server with hot reload
bun run dev:client  # Vite dev server
```

### Scanner Utilities

```bash
# Discover scanners on your network
bun run scanner:discover

# Test scanning with a discovered scanner
bun run scanner:test
```

### Testing

```bash
bun test                 # Run all tests
bun test --watch         # Watch mode
bun test --coverage      # With coverage
bun run test:e2e         # Playwright E2E tests
```

The E2E tests need Google Chrome installed, and `bunx playwright install webkit`
for the `Mobile Safari` project. They use ports 3100 and 3101; set `E2E_PORT` to
move them.

### Building

```bash
bun run build    # Build server and client
bun run start    # Run production build
```

## Project Structure

```text
src/
├── client/           # React frontend
│   ├── components/   # UI components
│   ├── stores/       # Zustand state stores
│   └── styles/       # CSS and Tailwind
├── server/           # Fastify backend
│   ├── detection/    # Photo detection (Sharp, Sobel edges)
│   ├── processing/   # Image processing pipeline
│   ├── routes/       # REST API endpoints
│   ├── services/     # Scanner client, scan orchestrator
│   └── websocket/    # Real-time event handlers
└── shared/           # Shared types and constants
```

## Documentation

- [Photo detection](src/server/detection/README.md) - How photos are found in a scan

## License

[MIT](LICENSE)
