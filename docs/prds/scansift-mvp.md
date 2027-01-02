---
id: PRD-001
title: ScanSift Product Requirements
status: Accepted
date: 2026-03-05
last_reviewed: 2026-04-25
source: docs/prds/photoscan-mvp-longform.md
---

# PRD-001: ScanSift

> **Note:** This PRD has been reconciled against the implementation as of
> 2026-04-25. Items not yet built are kept for roadmap visibility but marked
> with a Status column and called out in the "Known Drift / Implementation
> Notes" section near the bottom. Status legend:
>
> - ✅ Implemented
> - ⚠️ Partial — see notes
> - ❌ Not implemented (roadmap)

## Problem Statement

Digitizing physical photo collections with a flatbed scanner is slow and inefficient. Users must
scan one photo at a time, move between scanner and computer repeatedly, and manually capture
metadata (dates, names) written on photo backs. The result is low throughput, broken workflow,
and lost historical context.

## Solution

ScanSift is a local-network web application that turns a single flatbed scan into up to four
individually cropped and enhanced photos. Users control scanning from a mobile device while
standing at the scanner. Photo backs are scanned in a second pass, automatically paired with
fronts by grid position, and OCR-processed to extract date metadata.

## User Personas

| Persona | Context | Key Need |
|---------|---------|----------|
| Family Historian | 2000+ inherited photos | Preserve backs, organize by date, 1-hour sessions |
| Efficiency Optimizer | Personal archive | Minimal intervention, batch automation |

## User Stories (MVP scope)

| ID | Story | Priority | Status |
|----|-------|----------|--------|
| US-1.1 | Scan 4 photos at once on flatbed | P0 | ✅ Implemented |
| US-1.2 | Trigger scan from mobile phone | P0 | ✅ Implemented |
| US-1.3 | Scan fronts then backs, auto-pair by position | P0 | ✅ Implemented |
| US-1.4 | Real-time progress feedback with thumbnails | P0 | ✅ Implemented |
| US-2.1 | Auto-crop and deskew detected photos | P0 | ✅ Implemented — each detected photo is cropped and deskewed on its own, up to ±30° (FR-5.2) |
| US-2.2 | Automatic contrast / white-balance enhancement | P1 | ✅ Implemented |
| US-3.1 | OCR date extraction from photo backs | P1 | ✅ Implemented |
| US-3.3 | Date-based folder organization, sidecar JSON | P1 | ✅ Implemented |

## Scan Workflow State Machine

```text
IDLE
  -> SCANNING_FRONTS  (user taps Scan Fronts)
  -> PROCESSING_FRONTS
  -> READY_FOR_BACKS  (prompt: flip photos)
  -> SCANNING_BACKS   (user taps Scan Backs)
  -> PROCESSING_BACKS
  -> SAVING
  -> COMPLETE -> IDLE

Any stage -> ERROR -> retry or skip
```

## Functional Requirements

### FR-1: Network Scanner Integration

| ID | Requirement | Status |
|----|-------------|--------|
| FR-1.1 | Discover eSCL-compatible scanners on local network via mDNS (`_uscan._tcp`) | ✅ Implemented |
| FR-1.2 | Communicate with scanner using eSCL/AirPrint protocol (HTTP + XML) | ✅ Implemented |
| FR-1.3 | Support 300 DPI (default) and 600 DPI (high quality) | ✅ Implemented |
| FR-1.4 | Report scanner status: ready / busy / error / offline | ✅ Implemented |

### FR-2: Photo Detection

| ID | Requirement | Status |
|----|-------------|--------|
| FR-2.1 | Detect 1-4 photos per flatbed scan | ✅ Implemented |
| FR-2.2 | Detect photo edges in the scan | ✅ Implemented — segmentation of the scanner bed on a 100 DPI copy read through Sharp (`photo-detector.ts`), tested on synthetic scans only; the planned OpenCV.js Canny and contour analysis was not used |
| FR-2.3 | Handle portrait and landscape orientations, rotation up to 45 deg | ⚠️ Partial — both orientations work; detection finds photos at any angle but reports axis-aligned boxes, and deskew stops at ±30° by decision (see FR-5.2 under Known Drift) |
| FR-2.4 | Assign grid positions (top-left, top-right, bottom-left, bottom-right) | ✅ Implemented |
| FR-2.5 | Output per-photo confidence score | ✅ Implemented |

### FR-3: Front/Back Pairing

| ID | Requirement | Status |
|----|-------------|--------|
| FR-3.1 | Match fronts to backs by grid position | ✅ Implemented |
| FR-3.2 | Tolerate position deviation up to 10% | ✅ Implemented — photo centre may shift up to 10% of the scan width and height |
| FR-3.3 | Gracefully handle missing backs (save front-only) | ✅ Implemented |

### FR-4: Web Interface

| ID | Requirement | Status |
|----|-------------|--------|
| FR-4.1 | Responsive UI accessible from mobile (iOS 14+ Safari, Android Chrome 90+) | ✅ Implemented |
| FR-4.2 | Touch targets minimum 44x44pt | ✅ Implemented |
| FR-4.3 | Real-time progress via Socket.IO | ✅ Implemented |
| FR-4.4 | Thumbnail preview grid (2x2) after detection | ✅ Implemented |
| FR-4.5 | Works fully offline on local network | ✅ Implemented |

### FR-5: Image Processing Pipeline

| ID | Requirement | Status |
|----|-------------|--------|
| FR-5.1 | Crop to detected bounds with 2% margin (Sharp) | ⚠️ Partial — crops to detected bounds; 2% margin not applied |
| FR-5.2 | Deskew rotation correction | ✅ Implemented — `estimateSkewAngle` in `deskew.ts` (supported range ±30°, less for photos longer than about 1.7:1), applied by the orchestrator for estimates of 0.5° or more |
| FR-5.3 | Auto white-balance and contrast normalization | ✅ Implemented |
| FR-5.4 | Save as JPEG (quality 95%) with optional PNG archival | ✅ Implemented — PNG archival is opt-in (`ARCHIVE_PNG=true`), written as `.png` beside each `.jpg` |
| FR-5.5 | Preserve original unprocessed scan in `originals/` | ⚠️ Partial — preserved under `raw/` (path drift), not `originals/` |

### FR-6: OCR and Metadata

| ID | Requirement | Status |
|----|-------------|--------|
| FR-6.1 | OCR photo backs with Tesseract.js | ✅ Implemented — `extractMetadata` (`src/server/processing/ocr.ts`) runs on fronts and backs when a batch completes |
| FR-6.2 | Parse date patterns (MM/DD/YYYY, Month Year, etc.) | ✅ Implemented — `chrono-node`; the back's date wins over the front's |
| FR-6.3 | Write extracted date to EXIF tags and sidecar JSON | ✅ Implemented — EXIF `DateTimeOriginal`/`DateTime` and sidecar `photoDate` (`src/server/processing/organizer.ts`) |
| FR-6.4 | Preserve all extracted text even when no date is found | ✅ Implemented — `extractedText` in the sidecar JSON (`organizer.ts`) |

### FR-7: File Organization

| ID | Requirement | Status |
|----|-------------|--------|
| FR-7.1 | Output structure: `processed/YYYY/MM/YYYY-MM-DD_NNN_front.jpg` | ✅ Implemented — `NNN` is per date and continues across batches |
| FR-7.2 | Undated photos land in `processed/unknown/` | ✅ Implemented — named `unknown_NNN_{front\|back}.jpg` |
| FR-7.3 | Sidecar JSON per photo with all metadata | ✅ Implemented — one `.json` per front/back pair |
| FR-7.4 | SQLite database indexes all scanned photos (Drizzle ORM) | ✅ Implemented — `ScanOrchestrator.completeBatch()` writes `batches`, `photos` and `pairs` rows (`src/server/db/schema.ts`) |

## Non-Functional Requirements

| Category | Requirement |
|----------|-------------|
| Performance | Scan-to-save cycle <= 60s for 4 photos at 300 DPI |
| Performance | Photo detection <= 15s; preview generation <= 5s |
| Performance | UI page load <= 1s on local network |
| Throughput | 100+ photos/hour target |
| Reliability | Scanner errors must not crash application; partial results saved |
| Storage | ~5 MB per photo pair; warn at 80% disk capacity |
| Privacy | Local-only; no cloud uploads |
| Accessibility | WCAG 2.1 AA; minimum 4.5:1 contrast; screen reader support |
| Compatibility | macOS 12+, Ubuntu 20.04+, Debian 11+, Windows 10/11 |
| Test coverage | >= 80% for core scanning logic |

## API Surface (REST + Socket.IO)

### REST endpoints (actual, as of 2026-04-25)

| Method | Path | Description |
|--------|------|-------------|
| GET | /api/scanner/discover | Discover eSCL scanners on the local network (mDNS) |
| GET | /api/scanner/status | Scanner availability, model, and eSCL state |
| POST | /api/scan/front | Scan the fronts pass (optional `resolution` body) |
| POST | /api/scan/back | Scan the backs pass (must follow a front scan) |
| POST | /api/scan/complete | Pair fronts/backs and persist the batch |
| POST | /api/scan/reset | Reset orchestrator to IDLE |
| GET | /api/scan/state | Current scan workflow state |
| GET | /api/scan/previews | Thumbnail array for the most recent front-scan detections |
| GET | /api/scan/preview/:position | Full-resolution base64 preview for one detected photo |

> Source of truth: `src/server/routes/scan-routes.ts`. The earlier
> `/api/scan/start`, `/api/scan/pair`, `/api/scan/status/:id`, and `/api/stats`
> endpoints listed in prior PRD revisions were never implemented and have been
> superseded by the routes above.

### Socket.IO events

**Server → Client (emitted by `src/server/websocket/socket-handler.ts`):**

| Event | Payload | Notes |
|-------|---------|-------|
| `state:changed` | `ScanState` | Emitted on any orchestrator state transition; also sent on connect with current state |
| `scan:progress` | `{ scanId, progress }` | Progress updates during a scan |
| `scan:complete` | `{ scanId, photos }` | Emitted on per-scan completion *and* on batch completion (re-uses event with `batchId` as `scanId`) |
| `scan:error` | `{ scanId, message }` | Emitted on orchestrator scan errors |
| `scanner:status` | `{ available }` | Sent on connect and after status checks |
| `photos:detected` | `{ scanId, previews }` | Emitted with thumbnail previews after a successful front scan |
| `batch:complete` | (internal listener; surfaces as `scan:complete`) | Triggered when `completeBatch()` succeeds |

**Client → Server:**

| Event | Payload | Notes |
|-------|---------|-------|
| `scan:start` | `{ scanType: 'front' \| 'back' }` | Triggers `startFrontScan()` / `startBackScan()` |
| `scan:cancel` | `{ scanId }` | Calls `cancelScan(scanId)`: eSCL DELETE on the job, state back to `idle`, one `scan:error` ("Scan cancelled by user"). ⚠️ No client code emits it yet |
| `scan:skip-backs` | `{ frontScanId }` | Calls `skipBacks()`, which cancels an in-flight back scan's eSCL job; the payload is ignored |

## Out of Scope (MVP)

- AI-powered scratch removal or colorization
- User accounts / multi-user access
- Cloud backup or remote access
- ADF (automatic document feeder) support
- USB-connected scanner support

## Success Criteria

- Photo detection accuracy >= 95%
- Front/back pairing accuracy >= 90%
- OCR date extraction success >= 70%
- Scan cycle time <= 60s
- Usability rating >= 4.0/5.0 from beta testers
- Zero photo data loss on processing failure

## Post-MVP Roadmap

| Phase | Timeline | Focus |
|-------|----------|-------|
| Phase 2 | 3-6 months | Advanced AI restoration, scratch removal |
| Phase 3 | 6-9 months | Face/name recognition, smart search |
| Phase 4 | 9-12 months | Optional cloud backup, export formats |
| Phase 5 | 12+ months | ADF support, multiple scanner models |

## Known Drift / Implementation Notes

This section captures the gaps between this PRD and the code as of
2026-04-25. It exists so future readers can see at a glance which
requirements still need implementation work.

- **OCR (US-3.1, FR-6.1–6.4) reads English only.** `ocr.ts` loads Tesseract's
  `eng` model and parses dates with chrono-node's default (English) parser. If
  OCR fails for a photo, the photo is saved without a date.
- **Auto-deskew (FR-5.2) corrects one angle per detected region, up to ±30°.**
  `src/server/processing/deskew.ts` estimates the skew of each crop and the
  orchestrator passes it to `enhancePhoto` as `rotation`. The range was chosen
  from the geometry of that step: after rotating, `enhancePhoto` keeps the
  largest upright rectangle inside the rotated crop. For a crop that fits the
  photo this is exactly the photo while tan(skew) is at most short side / long
  side, and past that it cuts the ends off. The limit is 33.7° for a 2:3 print
  and 35.5° for 5:7; at 40° a 2:3 print would lose 10% of its area and at 45°
  17%. Photos longer than about 1.7:1 reach the limit before 30° (26.6° for
  1:2). An estimate past either limit is not applied, so the photo is saved
  skewed but whole. On 960 synthetic crops skewed by 0.8° to 30° (crops taken
  by the detector, 360 of them with a neighbouring photo in a corner), 34
  were left skewed, 32 of them past the limit for their shape. The other
  estimates were 0.1° off or less on average and 0.4° at worst, which cost at
  most 2.7% of a photo's area. None of 400 straight photos, many with strong
  diagonal content, was rotated. The estimator has not been run on output from
  a real scanner.
- **Rotation beyond ±30° (FR-2.3) is not handled.** FR-2.3 asks for 45 deg. The
  detector finds a photo at any angle but reports an upright bounding box, and a
  photo lying at a larger angle is saved as that box, with the bed in its
  corners. Going further needs the photo's angle from the detector and a crop
  to the photo's own rectangle. Near 45° the estimate also cannot tell which
  way up the photo is.
- **2% crop margin (FR-5.1) is unimplemented.** `cropPhoto` in
  `src/server/processing/cropper.ts`, which the orchestrator calls for every
  detected photo, extracts the raw detected bounds with no inset/outset margin.
- **`originals/` path drift (FR-5.5).** Raw scans are saved to
  `{outputDirectory}/raw/{scanId}-{front|back}.jpg`, not `originals/`. The
  intent (preserve unprocessed scan) is met; only the directory name differs.
- **PNG archival (FR-5.4) is opt-in and lossless from the enhancement stage
  only.** With `ARCHIVE_PNG=true` each photo also gets a `.png` under the same
  base name, encoded from the enhanced image before JPEG compression. The
  scanner source is still fetched as JPEG, so the PNG does not undo the
  scanner's compression. The PNG carries no EXIF date and is not listed in the
  sidecar. JPEG quality is `95` (mozjpeg), not the `92` originally specified —
  this PRD has been updated to match reality.
- **`scan:cancel` has no client caller.** The server handler cancels the eSCL
  job and returns the orchestrator to `idle`, but the client has no cancel
  action and holds the placeholder scan id `'pending'`, so the UI cannot
  cancel a scan.
- **`scan:skip-backs` does not pair or save.** The server handler cancels an
  in-flight back scan's eSCL job and nothing else. The user-facing "skip
  backs" path relies on calling `POST /api/scan/complete` without a back scan,
  which is supported.
- **Removed/renamed REST endpoints.** Earlier PRD revisions advertised
  `/api/scan/start`, `/api/scan/pair`, `/api/scan/status/:id`, and `/api/stats`.
  None of these exist in code; the API surface table above lists the actual
  routes.
