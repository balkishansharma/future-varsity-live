import { checkHealth, planActions, type Extensions } from './scheduler.js';
import type { CompletedSession, RoomController, Session, SessionPhase } from './types.js';

export interface EngineDeps {
  controllers: ReadonlyMap<string, RoomController>;
  preRollSec: number;
  postRollSec: number;
  alert: (text: string) => Promise<void>;
  log: (msg: string) => void;
  /** Called after a session stops with accurate start/end/overtime metadata. */
  onSessionDone?: (done: CompletedSession) => void;
  /** Minimum gap between repeated alerts for the same problem. */
  alertCooldownMs?: number;
}

export interface SessionView {
  sessionId: string;
  roomId: string;
  course: string;
  faculty: string;
  start: string;
  end: string;
  phase: SessionPhase;
  extraMinutes: number;
}

/**
 * Stateful executor around the pure planner. Call tick() every few seconds.
 * Failures never throw out of tick(): they are logged, alerted and retried
 * on the next tick, so one bad room cannot stall the other twenty-four.
 */
export class Engine {
  private sessions: Session[] = [];
  private readonly phases = new Map<string, SessionPhase>();
  private readonly extensions = new Map<string, number>();
  private readonly startedAt = new Map<string, Date>();
  private readonly stoppedEarlyIds = new Set<string>();
  private readonly lastAlert = new Map<string, number>();
  private readonly cooldown: number;

  constructor(private readonly deps: EngineDeps) {
    this.cooldown = deps.alertCooldownMs ?? 10 * 60_000;
  }

  setSessions(sessions: Session[]): void {
    const incomingIds = new Set(sessions.map((s) => s.sessionId));
    // Preserve any currently running session (e.g. ad-hoc or midnight crossover) until it finishes.
    const carryRunning = this.sessions.filter(
      (s) => !incomingIds.has(s.sessionId) && this.phases.get(s.sessionId) === 'running',
    );
    this.sessions = [...carryRunning, ...sessions];
    const activeIds = new Set(this.sessions.map((s) => s.sessionId));
    for (const [id, ph] of this.phases) {
      if (!activeIds.has(id) && ph !== 'running') {
        this.phases.delete(id);
        this.extensions.delete(id);
        this.startedAt.delete(id);
        this.stoppedEarlyIds.delete(id);
      }
    }
  }

  extend(roomId: string, minutes: number, now = new Date()): string | null {
    const s = this.runningIn(roomId);
    if (!s) return null;
    this.extensions.set(s.sessionId, (this.extensions.get(s.sessionId) ?? 0) + minutes);
    this.deps.log(`[${roomId}] ${s.sessionId} extended by ${minutes} min at ${now.toISOString()}`);
    return s.sessionId;
  }

  /** Ad-hoc session (workshop, extra tutorial) started from the status page. */
  addAdHoc(roomId: string, minutes: number, course = 'Ad-hoc session', faculty = '', now = new Date()): Session {
    const pad = (n: number) => String(n).padStart(2, '0');
    const id = `${roomId}_${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}_adhoc`;
    const s: Session = {
      sessionId: id,
      roomId,
      course: course.trim() || 'Ad-hoc session',
      faculty: faculty.trim(),
      start: now,
      end: new Date(now.getTime() + minutes * 60_000),
    };
    this.sessions = [...this.sessions, s];
    return s;
  }

  stopNow(roomId: string): string | null {
    const s = this.runningIn(roomId);
    if (!s) return null;
    this.stoppedEarlyIds.add(s.sessionId);
    // Pull the end forward so the planner issues the stop on the next tick.
    this.extensions.set(s.sessionId, -1e6);
    return s.sessionId;
  }

  private runningIn(roomId: string): Session | undefined {
    return this.sessions.find((s) => s.roomId === roomId && this.phases.get(s.sessionId) === 'running');
  }

  view(): SessionView[] {
    return this.sessions.map((s) => ({
      sessionId: s.sessionId,
      roomId: s.roomId,
      course: s.course,
      faculty: s.faculty,
      start: s.start.toISOString(),
      end: s.end.toISOString(),
      phase: this.phases.get(s.sessionId) ?? 'pending',
      extraMinutes: Math.max(0, this.extensions.get(s.sessionId) ?? 0),
    }));
  }

  async tick(now = new Date()): Promise<void> {
    const ext: Extensions = this.extensions;
    const actions = planActions(this.sessions, now, this.phases, this.deps, ext);
    for (const a of actions) {
      const c = this.deps.controllers.get(a.session.roomId);
      if (!c) continue;
      try {
        if (a.kind === 'start') {
          await c.begin(a.session.sessionId);
          this.phases.set(a.session.sessionId, 'running');
          if (!this.startedAt.has(a.session.sessionId)) {
            this.startedAt.set(a.session.sessionId, now);
          }
          this.deps.log(`[${a.session.roomId}] started ${a.session.sessionId} (${a.session.course})`);
        } else {
          await c.finish();
          this.completeSession(a.session, now);
        }
      } catch (e) {
        await this.raise(
          `${a.session.roomId}:${a.kind}`,
          `${a.session.roomId}: could not ${a.kind} ${a.session.course}: ${String(e)}`,
          now,
        );
        if (a.kind === 'stop' && !c.isRecording()) {
          // Switcher is already idle (manual stop or power loss): close and post-process anyway.
          this.completeSession(a.session, now);
        }
      }
    }

    // Refresh remaining SSD duration on active switchers before health evaluation.
    for (const c of this.deps.controllers.values()) {
      await c.refreshStatus?.().catch(() => {});
    }

    for (const p of checkHealth(this.sessions, this.phases, this.deps.controllers)) {
      await this.raise(`${p.roomId}:${p.message}`, `${p.roomId}: ${p.message}`, now);
      if (p.sessionId && (p.kind === 'recording_stopped' || p.kind === 'stream_dropped')) {
        // Self-heal: restart recording (using _partN filename) or dropped stream without losing the class.
        const c = this.deps.controllers.get(p.roomId);
        try {
          await c?.begin(p.sessionId);
        } catch {
          // Reported above; retried automatically on the next tick.
        }
      }
    }
  }

  private completeSession(s: Session, now: Date): void {
    this.phases.set(s.sessionId, 'done');
    const captureStart = this.startedAt.get(s.sessionId) ?? new Date(s.start.getTime() - this.deps.preRollSec * 1000);
    const captureEnd = now;
    const stoppedEarly = this.stoppedEarlyIds.has(s.sessionId);
    const extraMin = Math.max(0, this.extensions.get(s.sessionId) ?? 0);
    const scheduledSec = Math.max(1, (s.end.getTime() - s.start.getTime()) / 1000 + extraMin * 60);
    const actualSec = Math.max(1, (captureEnd.getTime() - captureStart.getTime()) / 1000);
    const expectedDurationSec = stoppedEarly ? actualSec : scheduledSec;

    this.deps.log(
      `[${s.roomId}] stopped ${s.sessionId} (window ${captureStart.toISOString()} -> ${captureEnd.toISOString()}, expected=${Math.round(expectedDurationSec)}s)`,
    );
    this.deps.onSessionDone?.({
      session: s,
      captureStart,
      captureEnd,
      expectedDurationSec,
      stoppedEarly,
    });
  }

  private async raise(key: string, text: string, now: Date): Promise<void> {
    this.deps.log(`ALERT ${text}`);
    const last = this.lastAlert.get(key) ?? 0;
    if (now.getTime() - last < this.cooldown) return;
    this.lastAlert.set(key, now.getTime());
    try {
      await this.deps.alert(text);
    } catch (e) {
      this.deps.log(`alert delivery failed: ${String(e)}`);
    }
  }
}
