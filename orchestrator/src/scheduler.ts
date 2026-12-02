import type { Action, RoomController, Session, SessionPhase } from './types.js';

export interface PlanOptions {
  preRollSec: number;
  postRollSec: number;
}

/** Per-session extra minutes granted from the status page ("+10 min overtime"). */
export type Extensions = ReadonlyMap<string, number>;

export function effectiveEnd(s: Session, opts: PlanOptions, ext: Extensions): number {
  return s.end.getTime() + opts.postRollSec * 1000 + (ext.get(s.sessionId) ?? 0) * 60_000;
}

/**
 * Pure planning step. Given today's sessions, the current time and what has
 * already happened, return the start/stop actions to take now. Never returns
 * two starts for the same room: if slots touch, the earlier session is stopped first.
 */
export function planActions(
  sessions: readonly Session[],
  now: Date,
  phases: ReadonlyMap<string, SessionPhase>,
  opts: PlanOptions,
  ext: Extensions = new Map(),
): Action[] {
  const t = now.getTime();
  const actions: Action[] = [];
  const busyRooms = new Set<string>();

  // Stops first, so a room freed this tick can start its next session in the same tick.
  for (const s of sessions) {
    if (phases.get(s.sessionId) === 'running') {
      if (t >= effectiveEnd(s, opts, ext)) actions.push({ kind: 'stop', session: s });
      else busyRooms.add(s.roomId);
    }
  }
  for (const s of sessions) {
    const phase = phases.get(s.sessionId) ?? 'pending';
    if (phase !== 'pending' || busyRooms.has(s.roomId)) continue;
    const openAt = s.start.getTime() - opts.preRollSec * 1000;
    if (t >= openAt && t < effectiveEnd(s, opts, ext)) {
      actions.push({ kind: 'start', session: s });
      busyRooms.add(s.roomId);
    }
  }
  return actions;
}

export interface Problem {
  roomId: string;
  sessionId?: string;
  kind?: 'offline' | 'no_disk' | 'low_disk' | 'recording_stopped' | 'stream_dropped';
  message: string;
}

/**
 * Health check for switchers and running sessions.
 * Flags offline switchers, missing/unmounted USB SSDs, low SSD space, and
 * recordings or streams that stopped mid-class so the executor can self-heal.
 */
export function checkHealth(
  sessions: readonly Session[],
  phases: ReadonlyMap<string, SessionPhase>,
  controllers: ReadonlyMap<string, RoomController>,
  minDiskMinutes = 120,
): Problem[] {
  const problems: Problem[] = [];
  for (const [roomId, c] of controllers) {
    if (!c.isConnected()) {
      problems.push({ roomId, kind: 'offline', message: 'switcher offline (check power and network cable)' });
      continue;
    }
    const diskPresent = c.hasDisk?.() ?? null;
    if (diskPresent === false) {
      problems.push({ roomId, kind: 'no_disk', message: 'no USB SSD detected on switcher (check USB-C drive; do not use USB-C as webcam)' });
      continue;
    }
    const left = c.diskMinutesLeft();
    if (left !== null && left < minDiskMinutes) {
      problems.push({ roomId, kind: 'low_disk', message: `local SSD has only ${left} min left, swap or clear it` });
    }
  }
  for (const s of sessions) {
    if (phases.get(s.sessionId) !== 'running') continue;
    const c = controllers.get(s.roomId);
    if (!c || !c.isConnected()) continue;
    if (!c.isRecording()) {
      problems.push({ roomId: s.roomId, sessionId: s.sessionId, kind: 'recording_stopped', message: 'local recording stopped during class' });
    }
    if (!c.isStreaming()) {
      problems.push({ roomId: s.roomId, sessionId: s.sessionId, kind: 'stream_dropped', message: 'stream to campus server dropped' });
    }
  }
  return problems;
}
