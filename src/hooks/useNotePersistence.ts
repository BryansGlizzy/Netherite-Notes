import { useRef, useState, useCallback, useEffect } from 'react';
import { Note } from '../types';
import * as db from '../services/storage';

export type SaveStatus = 'saved' | 'saving' | 'offline';

interface DebouncedTimerEntry {
  timer: ReturnType<typeof setTimeout>;
  firstAt: number;
}

interface QueuedSave {
  snapshot: Note;
  updates: Partial<Note>;
  keepalive?: boolean;
}

interface UseNotePersistenceOptions {
  notesRef: React.MutableRefObject<Note[]>;
  setNotes: React.Dispatch<React.SetStateAction<Note[]>>;
  broadcast: (type: string, payload: unknown) => void;
  isOnline: boolean;
}

const STATE_DEBOUNCE_MS = 150;
const WS_DEBOUNCE_MS = 350;
const WS_MAX_WAIT_MS = 1200;
const SAVE_DEBOUNCE_MS = 700;
const SAVE_MAX_WAIT_MS = 3000;

/**
 * Manages debounced React state updates, throttled WebSocket broadcasts, and
 * serialized IndexedDB/HTTP note persistence with lifecycle flush on tab hide.
 */
export function useNotePersistence({
  notesRef,
  setNotes,
  broadcast,
  isOnline,
}: UseNotePersistenceOptions) {
  const [saveStatus, setSaveStatus] = useState<SaveStatus>(isOnline ? 'saved' : 'offline');

  const isOnlineRef = useRef(isOnline);
  isOnlineRef.current = isOnline;

  const broadcastRef = useRef(broadcast);
  broadcastRef.current = broadcast;

  const pendingStateRef = useRef<Map<string, Partial<Note> & { updatedAt: number }>>(new Map());
  const pendingWsRef = useRef<Map<string, Partial<Note> & { updatedAt: number }>>(new Map());
  const pendingSaveRef = useRef<Map<string, Partial<Note> & { updatedAt: number }>>(new Map());

  const stateTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const wsTimersRef = useRef<Map<string, DebouncedTimerEntry>>(new Map());
  const saveTimersRef = useRef<Map<string, DebouncedTimerEntry>>(new Map());

  const inFlightRef = useRef<Map<string, Promise<void>>>(new Map());
  const queuedAfterFlightRef = useRef<Map<string, QueuedSave>>(new Map());

  const updateStatus = useCallback((next: SaveStatus) => {
    setSaveStatus((prev) => (prev === next ? prev : next));
  }, []);

  useEffect(() => {
    if (pendingSaveRef.current.size === 0 && inFlightRef.current.size === 0) {
      updateStatus(isOnline ? 'saved' : 'offline');
    } else if (!isOnline) {
      updateStatus('offline');
    }
  }, [isOnline, updateStatus]);

  const buildSnapshot = useCallback(
    (noteId: string, extra?: Partial<Note>): Note | null => {
      const base = notesRef.current.find((n) => n.id === noteId);
      if (!base) return null;
      return {
        ...base,
        ...(pendingStateRef.current.get(noteId) || {}),
        ...(pendingSaveRef.current.get(noteId) || {}),
        ...(extra || {}),
      };
    },
    [notesRef]
  );

  const applyPendingState = useCallback(
    (noteId: string) => {
      const timer = stateTimersRef.current.get(noteId);
      if (timer) {
        clearTimeout(timer);
        stateTimersRef.current.delete(noteId);
      }

      const patch = pendingStateRef.current.get(noteId);
      if (!patch) return;
      pendingStateRef.current.delete(noteId);

      setNotes((prev) => prev.map((n) => (n.id === noteId ? { ...n, ...patch } : n)));
    },
    [setNotes]
  );

  const sendPendingWs = useCallback(
    (noteId: string) => {
      const entry = wsTimersRef.current.get(noteId);
      if (entry) {
        clearTimeout(entry.timer);
        wsTimersRef.current.delete(noteId);
      }

      const patch = pendingWsRef.current.get(noteId);
      if (!patch) return;
      pendingWsRef.current.delete(noteId);

      const snapshot = buildSnapshot(noteId, patch);
      if (snapshot) {
        broadcastRef.current('UPDATE', { note: snapshot });
      }
    },
    [buildSnapshot]
  );

  const runSave = useCallback(
    (noteId: string, snapshot: Note, updates: Partial<Note>, keepalive?: boolean) => {
      const promise = (async () => {
        try {
          await db.updateNote(noteId, updates, { keepalive, fullNote: snapshot });
        } catch (err) {
          console.error('Update failed', err);
        } finally {
          inFlightRef.current.delete(noteId);
          const queued = queuedAfterFlightRef.current.get(noteId);
          if (queued) {
            queuedAfterFlightRef.current.delete(noteId);
            runSave(noteId, queued.snapshot, queued.updates, queued.keepalive);
          } else if (pendingSaveRef.current.size === 0 && inFlightRef.current.size === 0) {
            updateStatus(isOnlineRef.current ? 'saved' : 'offline');
          }
        }
      })();

      inFlightRef.current.set(noteId, promise);
    },
    [updateStatus]
  );

  const persistPending = useCallback(
    (noteId: string, opts?: { keepalive?: boolean }) => {
      const entry = saveTimersRef.current.get(noteId);
      if (entry) {
        clearTimeout(entry.timer);
        saveTimersRef.current.delete(noteId);
      }

      const patch = pendingSaveRef.current.get(noteId);
      if (!patch) return;
      pendingSaveRef.current.delete(noteId);

      const snapshot = buildSnapshot(noteId, patch);
      if (!snapshot) return;

      if (opts?.keepalive) {
        void db
          .updateNote(noteId, patch, { keepalive: true, fullNote: snapshot })
          .catch((err) => console.error('Keepalive update failed', err));
        return;
      }

      if (inFlightRef.current.has(noteId)) {
        const existingQueue = queuedAfterFlightRef.current.get(noteId);
        queuedAfterFlightRef.current.set(noteId, {
          snapshot,
          updates: { ...(existingQueue?.updates || {}), ...patch },
        });
        return;
      }

      runSave(noteId, snapshot, patch, false);
    },
    [buildSnapshot, runSave]
  );

  const flushNote = useCallback(
    (noteId: string, opts?: { keepalive?: boolean }) => {
      applyPendingState(noteId);
      sendPendingWs(noteId);
      persistPending(noteId, opts);
    },
    [applyPendingState, persistPending, sendPendingWs]
  );

  const flushAll = useCallback(
    (opts?: { keepalive?: boolean }) => {
      const ids = new Set<string>([
        ...pendingStateRef.current.keys(),
        ...pendingWsRef.current.keys(),
        ...pendingSaveRef.current.keys(),
      ]);
      ids.forEach((id) => flushNote(id, opts));
    },
    [flushNote]
  );

  const discardNote = useCallback((noteId: string) => {
    const st = stateTimersRef.current.get(noteId);
    if (st) clearTimeout(st);
    stateTimersRef.current.delete(noteId);

    const wt = wsTimersRef.current.get(noteId);
    if (wt) clearTimeout(wt.timer);
    wsTimersRef.current.delete(noteId);

    const pt = saveTimersRef.current.get(noteId);
    if (pt) clearTimeout(pt.timer);
    saveTimersRef.current.delete(noteId);

    pendingStateRef.current.delete(noteId);
    pendingWsRef.current.delete(noteId);
    pendingSaveRef.current.delete(noteId);
    queuedAfterFlightRef.current.delete(noteId);
  }, []);

  const scheduleUpdate = useCallback(
    (noteId: string, updates: Partial<Note>, opts?: { immediate?: boolean }) => {
      if (!notesRef.current.some((n) => n.id === noteId)) return;

      const patch = { ...updates, updatedAt: Date.now() };
      pendingStateRef.current.set(noteId, {
        ...(pendingStateRef.current.get(noteId) || {}),
        ...patch,
      });
      pendingWsRef.current.set(noteId, {
        ...(pendingWsRef.current.get(noteId) || {}),
        ...patch,
      });
      pendingSaveRef.current.set(noteId, {
        ...(pendingSaveRef.current.get(noteId) || {}),
        ...patch,
      });

      updateStatus(isOnlineRef.current ? 'saving' : 'offline');

      if (opts?.immediate) {
        flushNote(noteId);
        return;
      }

      // 1. Debounced React state sync
      const existingStateTimer = stateTimersRef.current.get(noteId);
      if (existingStateTimer) clearTimeout(existingStateTimer);
      stateTimersRef.current.set(
        noteId,
        setTimeout(() => applyPendingState(noteId), STATE_DEBOUNCE_MS)
      );

      // 2. Debounced WebSocket broadcast with maxWait
      const existingWs = wsTimersRef.current.get(noteId);
      const wsNow = Date.now();
      const wsFirstAt = existingWs ? existingWs.firstAt : wsNow;
      if (existingWs) clearTimeout(existingWs.timer);
      const wsDelay = Math.max(0, Math.min(WS_DEBOUNCE_MS, WS_MAX_WAIT_MS - (wsNow - wsFirstAt)));
      wsTimersRef.current.set(noteId, {
        firstAt: wsFirstAt,
        timer: setTimeout(() => sendPendingWs(noteId), wsDelay),
      });

      // 3. Debounced IndexedDB + HTTP persistence with maxWait
      const existingSave = saveTimersRef.current.get(noteId);
      const saveNow = Date.now();
      const saveFirstAt = existingSave ? existingSave.firstAt : saveNow;
      if (existingSave) clearTimeout(existingSave.timer);
      const saveDelay = Math.max(0, Math.min(SAVE_DEBOUNCE_MS, SAVE_MAX_WAIT_MS - (saveNow - saveFirstAt)));
      saveTimersRef.current.set(noteId, {
        firstAt: saveFirstAt,
        timer: setTimeout(() => persistPending(noteId), saveDelay),
      });
    },
    [applyPendingState, flushNote, notesRef, persistPending, sendPendingWs, updateStatus]
  );

  // Flush unsaved edits when tab hides or unloads (mobile app switch / browser close).
  useEffect(() => {
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        flushAll({ keepalive: true });
      }
    };
    const handlePageHide = () => {
      flushAll({ keepalive: true });
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('pagehide', handlePageHide);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('pagehide', handlePageHide);
      flushAll({ keepalive: true });
    };
  }, [flushAll]);

  return {
    saveStatus,
    scheduleUpdate,
    flushNote,
    flushAll,
    discardNote,
  };
}
