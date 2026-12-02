import { timingSafeEqual } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { AtemRoom } from './atem.js';
import { loadConfig } from './config.js';
import { Engine } from './engine.js';
import { PostProcessQueue } from './queue.js';
import { renderStatusPage, type RoomView } from './status.js';
import { parseTimetable, sessionsForDay, TimetableError } from './timetable.js';
import type { OrchestratorConfig, RoomConfig, RoomController, TimetableRow } from './types.js';

const log = (msg: string) => console.log(`${new Date().toISOString()} ${msg}`);

export async function postWebhook(url: string | undefined, text: string): Promise<void> {
  if (!url) return;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    // "text" is understood by Slack, Google Chat and Mattermost; Discord reads "content".
    body: JSON.stringify({ text: `[FV Capture] ${text}`, content: `[FV Capture] ${text}` }),
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) throw new Error(`webhook HTTP ${res.status}`);
}

function validToken(supplied: string | undefined, expected: string): boolean {
  if (!supplied) return false;
  const a = Buffer.from(supplied, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

export function handleHttpRequest(
  req: IncomingMessage,
  res: ServerResponse,
  cfg: OrchestratorConfig,
  engine: Engine,
  controllers: ReadonlyMap<string, RoomController>,
  queue: PostProcessQueue,
  roomMeta: ReadonlyMap<string, RoomConfig> = new Map(),
): void {
  const url = new URL(req.url ?? '/', 'http://local');
  const send = (code: number, body: string, type = 'application/json; charset=utf-8') => {
    res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store' });
    res.end(body);
  };

  const rooms: RoomView[] = [...controllers.values()].map((c) => ({
    roomId: c.roomId,
    name: roomMeta.get(c.roomId)?.name,
    connected: c.isConnected(),
    recording: c.isRecording(),
    streaming: c.isStreaming(),
    hasDisk: c.hasDisk?.() ?? null,
    diskMinutesLeft: c.diskMinutesLeft(),
  }));

  if (req.method === 'GET' && url.pathname === '/status') {
    return send(
      200,
      JSON.stringify(
        {
          rooms,
          sessions: engine.view(),
          queue: {
            pendingCount: queue.pendingCount(),
            jobs: queue.views(),
          },
        },
        null,
        2,
      ),
    );
  }
  if (req.method === 'GET' && url.pathname === '/') {
    return send(200, renderStatusPage(rooms, engine.view(), queue.views()), 'text/html; charset=utf-8');
  }
  if (req.method === 'POST') {
    const headerToken = typeof req.headers['x-fv-token'] === 'string' ? req.headers['x-fv-token'] : undefined;
    if (!validToken(headerToken, cfg.overrideToken)) {
      return send(401, '{"error":"bad token"}');
    }
    const m = /^\/rooms\/([A-Za-z0-9-]+)\/(extend|stop|adhoc)$/.exec(url.pathname);
    if (!m || !controllers.has(m[1]!)) {
      return send(404, '{"error":"unknown room or action"}');
    }
    const roomId = m[1]!;
    const minutes = Math.min(240, Math.max(1, Number(url.searchParams.get('minutes') ?? '10') || 10));
    if (m[2] === 'extend') {
      const id = engine.extend(roomId, minutes);
      return id ? send(200, JSON.stringify({ extended: id, minutes })) : send(409, '{"error":"nothing running"}');
    }
    if (m[2] === 'stop') {
      const id = engine.stopNow(roomId);
      return id ? send(200, JSON.stringify({ stopping: id })) : send(409, '{"error":"nothing running"}');
    }
    const course = url.searchParams.get('course') ?? 'Ad-hoc session';
    const faculty = url.searchParams.get('faculty') ?? '';
    const s = engine.addAdHoc(roomId, minutes, course, faculty);
    return send(200, JSON.stringify({ scheduled: s.sessionId, minutes, course: s.course }));
  }
  send(404, '{"error":"not found"}');
}

async function main(): Promise<void> {
  const cfgPath = process.argv[2] ?? '/etc/fv-capture/config.json';
  const cfg: OrchestratorConfig = loadConfig(readFileSync(cfgPath, 'utf8'));
  const roomIds = new Set(cfg.rooms.map((r) => r.id));
  const roomMeta = new Map(cfg.rooms.map((r) => [r.id, r]));

  const controllers = new Map<string, RoomController>();
  const atems: AtemRoom[] = [];
  for (const room of cfg.rooms) {
    const a = new AtemRoom(room, {
      rtmpBase: cfg.rtmpBase,
      publishUser: cfg.publishUser,
      publishPass: cfg.publishPass,
      streamBitrates: cfg.streamBitrates,
      log,
    });
    controllers.set(room.id, a);
    atems.push(a);
    a.connect().catch((e) => log(`[${room.id}] initial connect failed: ${String(e)} (will keep retrying)`));
  }

  const queue = new PostProcessQueue({
    command: cfg.postProcessCommand ?? [],
    maxConcurrent: cfg.maxConcurrentJobs,
    flushDelayMs: cfg.segmentFlushDelayMs,
    stateFilePath: cfg.queueStatePath,
    alertWebhookUrl: cfg.alertWebhookUrl,
    studioIngestUrl: cfg.studioIngestUrl,
    log,
    alert: (t) => postWebhook(cfg.alertWebhookUrl, t),
  });

  const engine = new Engine({
    controllers,
    preRollSec: cfg.preRollSec,
    postRollSec: cfg.postRollSec,
    log,
    alert: (t) => postWebhook(cfg.alertWebhookUrl, t),
    onSessionDone: (done) => queue.enqueue(done),
  });

  // Timetable hot reload: a broken edit is rejected and the last good version stays live.
  let rows: TimetableRow[] = [];
  let ttMtime = 0;
  let loadedDay = '';
  const refresh = (now: Date) => {
    const day = now.toDateString();
    let mtime = 0;
    try {
      mtime = statSync(cfg.timetablePath).mtimeMs;
    } catch (e) {
      log(`timetable unreadable: ${String(e)}`);
    }
    if (mtime !== ttMtime) {
      try {
        rows = parseTimetable(readFileSync(cfg.timetablePath, 'utf8'), roomIds);
        ttMtime = mtime;
        loadedDay = '';
        log(`timetable loaded: ${rows.length} rows`);
      } catch (e) {
        ttMtime = mtime;
        const msg = e instanceof TimetableError ? e.message : String(e);
        void postWebhook(cfg.alertWebhookUrl, `timetable edit rejected, previous version kept: ${msg}`).catch(() => {});
        log(`timetable rejected: ${msg}`);
      }
    }
    if (day !== loadedDay) {
      engine.setSessions(sessionsForDay(rows, now));
      loadedDay = day;
    }
  };

  const runCycle = async () => {
    const now = new Date();
    refresh(now);
    await engine.tick(now);
  };

  let ticking = false;
  // Run once immediately on startup rather than waiting 5s for the first tick.
  ticking = true;
  runCycle().catch((e) => log(`initial tick error: ${String(e)}`)).finally(() => {
    ticking = false;
  });

  const interval = setInterval(() => {
    if (ticking) return;
    ticking = true;
    runCycle().catch((e) => log(`tick error: ${String(e)}`)).finally(() => {
      ticking = false;
    });
  }, 5000);

  const server = createServer((req, res) => handleHttpRequest(req, res, cfg, engine, controllers, queue, roomMeta));
  server.listen(cfg.httpPort, () => log(`status wallboard & override API listening on :${cfg.httpPort}`));

  const shutdown = async () => {
    log('shutting down (recordings in progress continue on the switchers; queued jobs saved to disk)');
    clearInterval(interval);
    queue.close();
    server.close();
    await Promise.allSettled(atems.map((a) => a.close()));
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

// Only auto-run main() when executed as the CLI entrypoint (not when imported by unit tests).
const isEntrypoint = process.argv[1] && (process.argv[1].endsWith('/index.js') || process.argv[1].endsWith('/index.ts'));
if (isEntrypoint) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
