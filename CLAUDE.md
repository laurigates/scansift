# CLAUDE.md — ScanSift

## Project Overview

ScanSift is a network-enabled batch photo scanning application for digitizing physical photo collections. It discovers eSCL-compatible scanners on the local network, scans photos in batch, detects and crops individual photos from multi-photo scans, and extracts dates via OCR.

## Tech Stack

- **Runtime**: Bun
- **Language**: TypeScript (strict mode, ES2022 target)
- **Server**: Fastify with Socket.IO for real-time updates
- **Client**: React 19 with Vite, Tailwind CSS
- **State Management**: Zustand
- **Image Processing**: Sharp
- **OCR**: Tesseract.js, with chrono-node for dates (English only, see PRD-001 known drift)
- **Database**: SQLite with Drizzle ORM
- **Testing**: Bun test (unit/integration), Playwright (E2E)
- **Linting/Formatting**: Biome (version pinned in `package.json`)
- **CI/CD**: GitHub Actions (test, container build, release-please)

## Common Commands

`just --list` shows recipes for the common ones; `just check` runs CI's tests, lint and docs consistency check (CI also runs markdownlint and a link check).

```bash
# Development
bun install              # Install dependencies
bun run dev              # Start dev server (API + Vite client)
bun run dev:server       # API server only (hot reload)
bun run dev:client       # Vite client only

# Building
bun run build            # Build server + client
bun run start            # Run production build (port 3000)

# Testing
bun test                 # Run unit/integration tests
bun test --watch         # Watch mode
bun test --coverage      # With coverage
bun run test:integration # Integration tests only
bun run test:e2e         # Playwright E2E tests
bun run test:e2e:ui      # Playwright UI mode

# Code Quality
bun run check            # Biome check (lint + format, auto-fix)
bun run format           # Biome format (auto-fix)
bun run format:check     # Biome format (check only)
tsc --noEmit             # Type checking

# Scanner Utilities
bun run scanner:discover # Discover scanners on network
bun run scanner:test     # Test scan with a discovered scanner
```

## Project Structure

```text
src/
├── client/              # React frontend (Vite)
│   ├── components/      # UI components (ScanButton, PhotoPreview, ScannerStatus)
│   ├── stores/          # Zustand state stores
│   └── styles/          # Tailwind CSS
├── server/              # Fastify backend
│   ├── detection/       # Photo detection via Sharp-based Sobel edge detection
│   ├── processing/      # Cropping, deskew, enhancement, pairing, OCR, file organization
│   ├── routes/          # REST API endpoints (/api/...)
│   ├── db/              # SQLite schema and migrations (Drizzle)
│   ├── services/        # Scanner discovery (mDNS), eSCL client, scan orchestrator
│   ├── types/           # Fastify type augmentation
│   └── websocket/       # Socket.IO event handlers
└── shared/              # Shared types and constants
tests/
├── client/ db/ detection/ processing/ routes/ scanner/ services/ websocket/
│                        # Unit and server tests, by module
├── integration/         # Full scan flow against a fake eSCL scanner
├── e2e/                 # Playwright E2E tests
└── setup.ts             # Global test setup (in-memory SQLite database)
scripts/                 # Developer utility scripts
```

## Architecture

- **Client ↔ Server**: REST for commands, Socket.IO for real-time scan progress
- **Scanner Communication**: eSCL protocol over HTTP (industry standard for network scanners)
- **Scanner Discovery**: Bonjour/mDNS via `bonjour-service`
- **Image Pipeline**: Scan → Detect photos (Sharp) → Crop (Sharp) → Deskew and enhance → Pair → OCR → Store

## Code Conventions

- **Formatting**: Biome — spaces, 2-width indent, 100-char line width, single quotes, always semicolons, trailing commas
- **Commits**: Conventional Commits enforced via pre-commit hook
- **TypeScript**: Strict mode with `noUncheckedIndexedAccess` and `exactOptionalPropertyTypes`
- **Path aliases**: `@/*` → `src/*`, `@server/*`, `@client/*`, `@shared/*`
- **Logging**: Pino (structured JSON logging)
- **Validation**: Zod schemas for runtime type checking
- **Error handling**: Custom error types in `src/server/errors.ts`

## Pre-commit Hooks

Managed by `pre-commit` (Python-based). Hooks run automatically on commit:

1. Trailing whitespace / EOF fixer / YAML/JSON checks
2. Conventional commit message validation
3. Biome check (lint + format)
4. Gitleaks secret detection

Install hooks: `bun install` runs `scripts/install-hooks.sh`, which calls `pre-commit install` if the hooks are missing

## Known Limitations

- Integration test suite for full scan flow landed in PR #20; E2E tests (tests/e2e/happy-path.spec.ts) exist but main test is currently `.skip` pending real scanner/browser harness
- Coverage is reported, but no threshold is enforced (see `bunfig.toml`)

## Docker

Multi-stage build using `oven/bun:1-alpine`. Exposes port 3000 with a `/api/health` endpoint for health checks. Published to GHCR via CI.

## Blueprint

Blueprint Development state (format version **3.5.0**, standalone) lives under `docs/`:

- `docs/blueprint/manifest.json` — blueprint config, document index, task registry
- `docs/blueprint/README.md` — blueprint overview and command reference
- `docs/blueprint/work-orders/` — task packages for subagent execution (git-ignored)
- `docs/blueprint/ai_docs/` — curated AI-context documentation
- `docs/prds/` — Product Requirements Documents (PRD-001 = `scansift-mvp.md`)
- `docs/adrs/` — Architecture Decision Records (0001-runtime, 0002-image-pipeline, 0003-biome)
- `docs/prps/` — Product Requirement Prompts (empty; add with `/blueprint:prp-create`)

Use `/blueprint:status` to inspect and `/blueprint:upgrade` to bump the format.
