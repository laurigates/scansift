import { SCAN_CANCELLED_MESSAGE } from '@shared/constants';
import type { GridPosition, ScannerStatus, ScanState, ServerEvent } from '@shared/types';
import { io, type Socket } from 'socket.io-client';
import { create } from 'zustand';

interface PhotoPreview {
  position: GridPosition;
  thumbnail: string; // base64
  bounds: { width: number; height: number };
  confidence: number;
}

/** Slot order of `previews`: one entry per grid position, null when no photo was detected there. */
const GRID_POSITIONS: readonly GridPosition[] = [
  'top-left',
  'top-right',
  'bottom-left',
  'bottom-right',
];

type PreviewSlots = Array<PhotoPreview | null>;

const toPreviewSlots = (photos: readonly PhotoPreview[]): PreviewSlots => {
  const byPosition = new Map(photos.map((photo) => [photo.position, photo]));
  return GRID_POSITIONS.map((position) => byPosition.get(position) ?? null);
};

/** Stand-in scan id between the local scan:start and the server's first state:changed. */
const PENDING_SCAN_ID = 'pending';

const NOT_CONNECTED: ScanState = {
  status: 'error',
  message: 'Not connected to server',
  recoverable: true,
};

/** Id of the front scan the server holds while it waits for backs, a skip or a save. */
const heldFrontScanId = (state: ScanState): string | null => {
  if (state.status === 'ready_for_backs') return state.frontScanId;
  if (state.status === 'error') return state.batch?.frontScanId ?? null;
  return null;
};

/** Id of the running scan, or null when there is none or the server has not named it yet. */
export const cancellableScanId = (state: ScanState): string | null => {
  let scanId: string;
  switch (state.status) {
    case 'scanning_fronts':
    case 'processing_fronts':
      scanId = state.scanId;
      break;
    case 'scanning_backs':
    case 'processing_backs':
      scanId = state.backScanId;
      break;
    default:
      return null;
  }
  return scanId === PENDING_SCAN_ID ? null : scanId;
};

interface ScanStore {
  state: ScanState;
  socket: Socket | null;
  /** Always 4 slots, ordered as GRID_POSITIONS. */
  previews: PreviewSlots;
  /** Outcome to mention that is not a failure, such as a cancelled scan. */
  notice: string | null;
  connect: () => void;
  disconnect: () => void;
  startScan: (type: 'front' | 'back') => Promise<void>;
  skipBacks: () => Promise<void>;
  cancelScan: () => void;
  retrySave: () => void;
  checkScanner: () => Promise<ScannerStatus>;
  clearPreviews: () => void;
  reset: () => void;
}

export const useScanStore = create<ScanStore>((set, get) => ({
  state: { status: 'idle' },
  socket: null,
  previews: toPreviewSlots([]),
  notice: null,

  connect: () => {
    const existingSocket = get().socket;
    // `active` covers a socket that is still connecting or reconnecting.
    if (existingSocket?.connected || existingSocket?.active) return;

    const socket = io({
      autoConnect: true,
      reconnection: true,
      reconnectionAttempts: 5,
      reconnectionDelay: 1000,
    });

    socket.on('connect', () => {
      console.log('Connected to server');
    });

    socket.on('disconnect', () => {
      console.log('Disconnected from server');
    });

    // socket.io-client reports exhausted reconnection attempts on the Manager,
    // not on the socket. No further reconnect is attempted after this.
    socket.io.on('reconnect_failed', () => {
      set({
        state: {
          status: 'error',
          message: 'Lost connection to server',
          recoverable: false,
        },
      });
    });

    // The server sends its workflow state on connect and on every transition.
    socket.on('state:changed', (state: ScanState) => {
      // A notice stays until the workflow moves on.
      const resting = state.status === 'idle' || state.status === 'ready_for_backs';
      set(resting ? { state } : { state, notice: null });
    });

    socket.on('scan:progress', (data: ServerEvent & { type: 'scan:progress' }) => {
      set((store) => {
        if (
          store.state.status === 'processing_fronts' ||
          store.state.status === 'processing_backs'
        ) {
          return {
            state: { ...store.state, progress: data.progress },
          };
        }
        return store;
      });
    });

    socket.on('scan:complete', (data: ServerEvent & { type: 'scan:complete' }) => {
      set((store) => {
        if (store.state.status === 'processing_fronts') {
          return {
            state: {
              status: 'ready_for_backs',
              frontScanId: data.scanId,
              photosDetected: data.photos,
            },
          };
        }
        // The back scan's own completion is followed by saving; only the
        // batch's completion ends the workflow.
        if (store.state.status === 'processing_backs' && data.scanId !== store.state.backScanId) {
          return {
            state: {
              status: 'complete',
              batchId: data.scanId,
              photosSaved: data.photos,
            },
          };
        }
        return store;
      });
    });

    socket.on('scan:error', (data: ServerEvent & { type: 'scan:error' }) => {
      if (data.message === SCAN_CANCELLED_MESSAGE) {
        set({ notice: 'Scan cancelled' });
        return;
      }
      set((store) =>
        // The state:changed sent just before says more, such as held fronts.
        store.state.status === 'error' && store.state.message === data.message
          ? store
          : { state: { status: 'error', message: data.message, recoverable: true } },
      );
    });

    socket.on('photos:detected', (data: { scanId: string; previews: PhotoPreview[] }) => {
      set({ previews: toPreviewSlots(data.previews) });
    });

    set({ socket });
  },

  disconnect: () => {
    const { socket } = get();
    if (socket) {
      socket.disconnect();
      set({ socket: null });
    }
  },

  startScan: async (type) => {
    const { socket, state } = get();

    if (!socket?.connected) {
      set({ state: NOT_CONNECTED });
      return;
    }

    set({ notice: null });

    if (type === 'front') {
      socket.emit('scan:start', { scanType: type });
      set({
        state: {
          status: 'scanning_fronts',
          scanId: PENDING_SCAN_ID,
        },
      });
      return;
    }

    // A back scan needs a completed front scan to pair with.
    const frontScanId = heldFrontScanId(state);
    if (!frontScanId) {
      return;
    }

    socket.emit('scan:start', { scanType: type, frontScanId });
    set({
      state: {
        status: 'scanning_backs',
        frontScanId,
        backScanId: PENDING_SCAN_ID,
      },
    });
  },

  skipBacks: async () => {
    const { socket, state } = get();

    if (!socket?.connected) {
      set({ state: NOT_CONNECTED });
      return;
    }

    const frontScanId = heldFrontScanId(state);
    if (!frontScanId) {
      return;
    }

    // Set to saving state while server processes
    set({ state: { status: 'saving', batchId: frontScanId }, notice: null });

    // Emit skip-backs event
    socket.emit('scan:skip-backs', { frontScanId });
  },

  // The server answers with state:changed (idle, or ready_for_backs when it
  // still holds fronts) and the scan:error that becomes the notice.
  cancelScan: () => {
    const { socket, state } = get();
    const scanId = cancellableScanId(state);
    if (socket?.connected && scanId) {
      socket.emit('scan:cancel', { scanId });
    }
  },

  retrySave: () => {
    const { socket, state } = get();
    if (state.status !== 'error' || state.batch?.failed !== 'save') return;
    if (!socket?.connected) {
      set({ state: NOT_CONNECTED });
      return;
    }
    socket.emit('scan:save');
    set({ state: { status: 'saving', batchId: state.batch.frontScanId } });
  },

  checkScanner: async () => {
    try {
      const response = await fetch('/api/scanner/status');
      if (!response.ok) {
        throw new Error('Failed to fetch scanner status');
      }
      return (await response.json()) as ScannerStatus;
    } catch (error) {
      console.error('Error checking scanner:', error);
      return { available: false };
    }
  },

  clearPreviews: () => {
    set({ previews: toPreviewSlots([]) });
  },

  reset: () => {
    const { socket } = get();
    // Not while disconnected: socket.io would deliver it after reconnecting,
    // and drop a batch the server still holds.
    if (socket?.connected) {
      socket.emit('scan:reset');
    }
    set({ state: { status: 'idle' }, previews: toPreviewSlots([]), notice: null });
  },
}));
