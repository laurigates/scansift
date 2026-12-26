# ScanSift recipes. `just` lists them. They wrap the package.json scripts CI runs.

# List recipes
default:
    @just --list

# Install dependencies at the versions in bun.lock
[group('dev')]
install:
    bun install --frozen-lockfile

# Start the API server and the Vite client
[group('dev')]
dev:
    bun run dev

# Build the server and the client into dist/
[group('dev')]
build:
    bun run build

# Run the production build
[group('dev')]
start: build
    bun run start

# Remove build output, coverage and test reports
[group('dev')]
clean:
    rm -rf dist coverage playwright-report test-results

# Run the unit and server tests
[group('quality')]
test:
    bun run test

# Run the tests with coverage, as CI does
[group('quality')]
coverage:
    bun run test:coverage

# Run the Playwright end-to-end tests
[group('quality')]
test-e2e:
    bun run test:e2e

# Check lint rules, formatting and types without changing files
[group('quality')]
lint:
    bun run lint
    bun run format:check
    bun run type-check

# Fix lint findings and format the code
[group('quality')]
format:
    bun run check

# Lint, then test with coverage
[group('quality')]
check: lint docs-check coverage

# Check that the docs agree with each other, as CI does
[group('quality')]
docs-check:
    bash scripts/check-docs-consistency.sh

# Find scanners on the network
[group('scanner')]
discover:
    bun run scanner:discover

# Scan one page with a discovered scanner
[group('scanner')]
scan-test:
    bun run scanner:test
