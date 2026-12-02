import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../src/config.js';
import { Engine } from '../src/engine.js';
import { handleHttpRequest } from '../src/index.js';
import { PostProcessQueue } from '../src/queue.js';
import { checkHealth, planActions } from '../src/scheduler.js';
import { parseTimetable, sessionsForDay, TimetableError } from '../src/timetable.js';
import type { CompletedSession, RoomController, Session, SessionPhase } from '../src/types.js';

const ROOMS = new Set(['RM101', 'RM204', 'LAB3']);
const CSV = `room_id,days,start,end,course,faculty
# comment lines are ignored
RM101,Mon|Wed|Fri,09:30,10:30,"MBA-601 Corporate Finance, Sec A",Dr. A. Rao
RM101,Mon,10:30,11:30,MBA-602 Marketing,Prof. S. Iyer
RM204,Tue|Thu,14:00,15:30,MBA-610 Analytics,Dr. K. Menon
`;
// 2026-12-07 is a Monday.
const MONDAY = new Date(2026, 11, 7, 8, 0, 0);
const opts = { preRollSec: 60, postRollSec: 300 };

describe('timetable', () => {
  it('parses rows, quoted commas and day lists', () => {
    const rows = parseTimetable(CSV, ROOMS);
    expect(rows).toHaveLength(3);
    expect(rows[0]!.course).toBe('MBA-601 Corporate Finance, Sec A');
    expect(rows[0]!.days).toEqual([1, 3, 5]);
    expect(rows[0]!.startMin).toBe(570);
  });

  it('rejects unknown rooms, bad times and overlaps with the line number', () => {
    expect(() => parseTimetable('room_id,days,start,end,course,faculty\nRM999,Mon,09:00,10:00,X,Y', ROOMS))
      .toThrow(/line 2: unknown room/);
    expect(() => parseTimetable('room_id,days,start,end,course,faculty\nRM101,Mon,10:00,09:00,X,Y', ROOMS))
      .toThrow(TimetableError);
    expect(() => parseTimetable('room_id,days,start,end,course,faculty\nRM101,Mon,25:00,26:00,X,Y', ROOMS))
      .toThrow(/out of range/);
    expect(() => parseTimetable(
      'room_id,days,start,end,course,faculty\nRM101,Mon,09:00,10:00,A,Y\nRM101,Mon|Tue,09:30,10:30,B,Y', ROOMS,
    )).toThrow(/overlapping/);
    expect(() => parseTimetable('wrong,header\n', ROOMS)).toThrow(/header/);
  });

  it('expands only the sessions for that weekday with stable ids', () => {
    const s = sessionsForDay(parseTimetable(CSV, ROOMS), MONDAY);
    expect(s.map((x) => x.sessionId)).toEqual(['RM101_20261207_0930', 'RM101_20261207_1030']);
    const tue = sessionsForDay(parseTimetable(CSV, ROOMS), new Date(2026, 11, 8));
    expect(tue.map((x) => x.roomId)).toEqual(['RM204']);
  });
});

describe('planner', () => {
  const sessions = sessionsForDay(parseTimetable(CSV, ROOMS), MONDAY);
  const at = (h: number, m: number, s = 0) => new Date(2026, 11, 7, h, m, s);

  it('starts one minute before the bell and not earlier', () => {
    expect(planActions(sessions, at(9, 28, 59), new Map(), opts)).toEqual([]);
    const a = planActions(sessions, at(9, 29, 0), new Map(), opts);
    expect(a).toEqual([{ kind: 'start', session: sessions[0] }]);
  });

  it('back-to-back classes: keeps recording the first through its grace, then hands over', () => {
    const phases = new Map<string, SessionPhase>([['RM101_20261207_0930', 'running']]);
    expect(planActions(sessions, at(10, 31), phases, opts)).toEqual([]);
    const a = planActions(sessions, at(10, 35), phases, opts);
    expect(a.map((x) => `${x.kind}:${x.session.sessionId}`)).toEqual([
      'stop:RM101_20261207_0930', 'start:RM101_20261207_1030',
    ]);
  });

  it('honours overtime extensions', () => {
    const phases = new Map<string, SessionPhase>([['RM101_20261207_0930', 'running']]);
    const ext = new Map([['RM101_20261207_0930', 10]]);
    expect(planActions(sessions, at(10, 40), phases, opts, ext).filter((x) => x.kind === 'stop')).toEqual([]);
    expect(planActions(sessions, at(10, 45), phases, opts, ext)[0]!.kind).toBe('stop');
  });

  it('does not start a session whose window has fully passed (server was down)', () => {
    expect(planActions(sessions, at(12, 0), new Map(), opts)).toEqual([]);
  });
});

class FakeRoom implements RoomController {
  recording = false;
  streaming = false;
  connected = true;
  diskPresent: boolean | null = true;
  disk: number | null = 600;
  failNextBegin = false;
  begun: string[] = [];
  constructor(readonly roomId: string) {}
  isConnected() { return this.connected; }
  isRecording() { return this.recording; }
  isStreaming() { return this.streaming; }
  hasDisk() { return this.diskPresent; }
  diskMinutesLeft() { return this.disk; }
  async begin(id: string) {
    if (this.failNextBegin) { this.failNextBegin = false; throw new Error('boom'); }
    this.begun.push(id); this.recording = true; this.streaming = true;
  }
  async finish() { this.recording = false; this.streaming = false; }
}

describe('engine', () => {
  const sessions: Session[] = sessionsForDay(parseTimetable(CSV, ROOMS), MONDAY);
  const at = (h: number, m: number) => new Date(2026, 11, 7, h, m, 0);

  function make() {
    const rm101 = new FakeRoom('RM101');
    const rm204 = new FakeRoom('RM204');
    const alerts: string[] = [];
    const done: CompletedSession[] = [];
    const engine = new Engine({
      controllers: new Map<string, RoomController>([['RM101', rm101], ['RM204', rm204]]),
      ...opts,
      log: () => {},
      alert: async (t) => { alerts.push(t); },
      onSessionDone: (d) => done.push(d),
      alertCooldownMs: 60_000,
    });
    engine.setSessions(sessions);
    return { engine, rm101, rm204, alerts, done };
  }

  it('runs a full day and fires post-processing once per session', async () => {
    const { engine, rm101, done } = make();
    await engine.tick(at(9, 29));
    expect(rm101.begun).toEqual(['RM101_20261207_0930']);
    await engine.tick(at(10, 35));
    await engine.tick(at(11, 35));
    expect(rm101.begun).toEqual(['RM101_20261207_0930', 'RM101_20261207_1030']);
    expect(done.map((d) => d.session.sessionId)).toEqual(['RM101_20261207_0930', 'RM101_20261207_1030']);
    expect(rm101.recording).toBe(false);
  });

  it('passes the actual extended captureEnd and expectedDurationSec on overtime (fixes overtime cutoff)', async () => {
    const { engine, done } = make();
    await engine.tick(at(9, 29));
    expect(engine.extend('RM101', 25, at(10, 20))).toBe('RM101_20261207_0930');
    // Still running at 10:50 (10:30 + 25m overtime + 5m grace = 11:00)
    await engine.tick(at(10, 50));
    expect(done).toHaveLength(0);
    await engine.tick(at(11, 0));
    expect(done).toHaveLength(1);
    expect(done[0]!.captureStart).toEqual(at(9, 29));
    expect(done[0]!.captureEnd).toEqual(at(11, 0));
    // Scheduled 60m + 25m overtime = 85m (5100s)
    expect(done[0]!.expectedDurationSec).toBe(5100);
    expect(done[0]!.stoppedEarly).toBe(false);
  });

  it('marks manual stopNow as stoppedEarly so intentional early ends do not trigger false SHORT alerts', async () => {
    const { engine, done } = make();
    await engine.tick(at(9, 29));
    expect(engine.stopNow('RM101')).toBe('RM101_20261207_0930');
    await engine.tick(at(9, 59));
    expect(done).toHaveLength(1);
    expect(done[0]!.stoppedEarly).toBe(true);
    expect(done[0]!.captureEnd).toEqual(at(9, 59));
    expect(done[0]!.expectedDurationSec).toBe(30 * 60);
  });

  it('retries a failed start on the next tick and alerts once within the cooldown', async () => {
    const { engine, rm101, alerts } = make();
    rm101.failNextBegin = true;
    await engine.tick(at(9, 29));
    expect(alerts).toHaveLength(1);
    await engine.tick(at(9, 30));
    expect(rm101.begun).toEqual(['RM101_20261207_0930']);
  });

  it('restarts a recording or stream dropped mid-class and raises an alert', async () => {
    const { engine, rm101, alerts } = make();
    await engine.tick(at(9, 29));
    rm101.recording = false;
    await engine.tick(at(9, 50));
    expect(rm101.recording).toBe(true);
    expect(alerts.some((a) => a.includes('local recording stopped'))).toBe(true);

    rm101.streaming = false;
    await engine.tick(at(10, 5));
    expect(rm101.streaming).toBe(true);
    expect(alerts.some((a) => a.includes('stream to campus server dropped'))).toBe(true);
  });

  it('health check flags offline switchers, missing USB SSDs and low disk', () => {
    const a = new FakeRoom('RM101'); a.connected = false;
    const b = new FakeRoom('RM204'); b.disk = 30;
    const c = new FakeRoom('LAB3'); c.diskPresent = false;
    const p = checkHealth([], new Map(), new Map<string, RoomController>([
      ['RM101', a], ['RM204', b], ['LAB3', c],
    ]));
    expect(p.map((x) => `${x.roomId}:${x.kind}`)).toEqual([
      'RM101:offline',
      'RM204:low_disk',
      'LAB3:no_disk',
    ]);
  });
});

describe('post-process GPU queue', () => {
  it('runs multiple simultaneous bell completions strictly sequentially and forwards webhook + studio url', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fv-queue-test-'));
    try {
      let active = 0;
      let maxActive = 0;
      const seenArgs: string[][] = [];
      const queue = new PostProcessQueue({
        command: ['/usr/bin/python3', '/opt/fv-capture/worker/fv_postprocess.py'],
        maxConcurrent: 1,
        flushDelayMs: 0,
        stateFilePath: join(dir, 'queue.json'),
        alertWebhookUrl: 'https://hooks.example.org/qc',
        studioIngestUrl: 'http://127.0.0.1:4100/api/v1/capture/ingest',
        log: () => {},
        alert: async () => {},
        runner: async (_cmd, args) => {
          active++;
          maxActive = Math.max(maxActive, active);
          seenArgs.push(args);
          await new Promise((r) => setTimeout(r, 25));
          active--;
          return {
            code: 0,
            stdout: JSON.stringify({ session: args[3], qc_ok: true, flags: [] }),
            stderr: '',
          };
        },
      });

      const mkDone = (roomId: string): CompletedSession => ({
        session: {
          sessionId: `${roomId}_20261207_0930`,
          roomId,
          course: 'MBA-601',
          faculty: 'Dr. Rao',
          start: new Date('2026-12-07T04:00:00Z'),
          end: new Date('2026-12-07T05:00:00Z'),
        },
        captureStart: new Date('2026-12-07T03:59:00Z'),
        captureEnd: new Date('2026-12-07T05:05:00Z'),
        expectedDurationSec: 3600,
        stoppedEarly: false,
      });

      // Simulate 5 rooms all finishing at the 10:30 AM bell simultaneously
      for (const r of ['RM101', 'RM204', 'LAB3', 'RM302', 'B201']) {
        queue.enqueue(mkDone(r), Date.now() - 1000);
      }
      await queue.drainForTests();

      expect(maxActive).toBe(1);
      expect(seenArgs).toHaveLength(5);
      expect(seenArgs[0]).toContain('--webhook');
      expect(seenArgs[0]).toContain('https://hooks.example.org/qc');
      expect(seenArgs[0]).toContain('--studio-ingest-url');
      expect(seenArgs[0]).toContain('http://127.0.0.1:4100/api/v1/capture/ingest');
      expect(queue.views().filter((v) => v.state === 'completed')).toHaveLength(5);
      queue.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('HTTP wallboard & overrides', () => {
  it('serves HTML wallboard, JSON status, and constant-time token-protected overrides', async () => {
    const cfg = loadConfig(JSON.stringify({
      rooms: [{ id: 'RM204', name: 'Hybrid Studio', atemIp: '192.168.40.22' }],
      rtmpBase: 'rtmp://192.168.40.10:1935/fv',
      publishUser: 'atem',
      publishPass: 'secret',
      overrideToken: '0123456789abcdef01234567',
      timetablePath: '/etc/fv-capture/timetable.csv',
    }));
    const rm204 = new FakeRoom('RM204');
    const controllers = new Map<string, RoomController>([['RM204', rm204]]);
    const queue = new PostProcessQueue({
      command: [],
      log: () => {},
      alert: async () => {},
    });
    const engine = new Engine({
      controllers,
      preRollSec: 60,
      postRollSec: 300,
      log: () => {},
      alert: async () => {},
    });

    const srv = createServer((req, res) => handleHttpRequest(req, res, cfg, engine, controllers, queue));
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const addr = srv.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const base = `http://127.0.0.1:${port}`;

    try {
      const htmlRes = await fetch(`${base}/`);
      expect(htmlRes.status).toBe(200);
      expect(await htmlRes.text()).toContain('Classroom Capture Wallboard');

      const badAuth = await fetch(`${base}/rooms/RM204/adhoc?minutes=45`, {
        method: 'POST',
        headers: { 'x-fv-token': 'wrong-token' },
      });
      expect(badAuth.status).toBe(401);

      const okAdhoc = await fetch(`${base}/rooms/RM204/adhoc?minutes=45&course=Finance+Lab`, {
        method: 'POST',
        headers: { 'x-fv-token': cfg.overrideToken },
      });
      expect(okAdhoc.status).toBe(200);

      await engine.tick(new Date());
      expect(rm204.recording).toBe(true);

      const statusRes = await fetch(`${base}/status`);
      const statusJson = await statusRes.json() as { rooms: Array<{ recording: boolean }>; sessions: Array<{ course: string }> };
      expect(statusJson.rooms[0]!.recording).toBe(true);
      expect(statusJson.sessions[0]!.course).toBe('Finance Lab');
    } finally {
      queue.close();
      srv.close();
    }
  });
});

describe('config', () => {
  const good = {
    rooms: [{ id: 'RM101', name: 'MBA Hall', atemIp: '192.168.40.21', defaultProgramInput: 1 }],
    rtmpBase: 'rtmp://192.168.40.10:1935/fv/',
    publishUser: 'atem',
    publishPass: 'x',
    overrideToken: '0123456789abcdef',
    timetablePath: '/etc/fv-capture/timetable.csv',
  };
  it('fills defaults (port 4200, maxConcurrentJobs 1) and trims the rtmp base', () => {
    const c = loadConfig(JSON.stringify(good));
    expect(c.rtmpBase).toBe('rtmp://192.168.40.10:1935/fv');
    expect(c.preRollSec).toBe(60);
    expect(c.httpPort).toBe(4200);
    expect(c.maxConcurrentJobs).toBe(1);
    expect(c.streamBitrates).toEqual([4_000_000, 6_000_000]);
  });
  it('rejects bad IPs, duplicate rooms, invalid defaultProgramInput and short tokens', () => {
    expect(() => loadConfig(JSON.stringify({ ...good, rooms: [{ id: 'RM101', name: '', atemIp: '300.1.1.1' }] }))).toThrow(ConfigError);
    expect(() => loadConfig(JSON.stringify({ ...good, rooms: [{ id: 'RM101', name: '', atemIp: '192.168.40.21', defaultProgramInput: 99 }] }))).toThrow(/defaultProgramInput/);
    expect(() => loadConfig(JSON.stringify({ ...good, rooms: [good.rooms[0], { ...good.rooms[0], atemIp: '192.168.40.22' }] }))).toThrow(/duplicate room/);
    expect(() => loadConfig(JSON.stringify({ ...good, overrideToken: 'short' }))).toThrow(/overrideToken/);
  });
});
