import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { CompletedSession } from './types.js';

export interface QueuedJobRecord {
  sessionId: string;
  roomId: string;
  course: string;
  faculty: string;
  captureStartIso: string;
  captureEndIso: string;
  expectedDurationSec: number;
  enqueuedAtMs: number;
}

export interface JobOutcomeView {
  sessionId: string;
  roomId: string;
  course: string;
  state: 'queued' | 'running' | 'completed' | 'failed';
  qcOk?: boolean;
  flags?: string[];
  error?: string;
  finishedAt?: string;
}

export interface PostProcessQueueOptions {
  command: string[];
  maxConcurrent?: number;
  flushDelayMs?: number;
  stateFilePath?: string;
  alertWebhookUrl?: string;
  studioIngestUrl?: string;
  log: (msg: string) => void;
  alert: (msg: string) => Promise<void>;
  /** Injectable runner for fast deterministic unit tests. */
  runner?: (cmd: string[], args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>;
}

function defaultSpawnRunner(cmd: string[], args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd[0]!, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
      if (stdout.length > 32_000) stdout = stdout.slice(-32_000);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
      if (stderr.length > 32_000) stderr = stderr.slice(-32_000);
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

/**
 * Bounded, disk-persisted post-processing queue.
 * Ensures that when 5 to 25 classes end at the same bell, GPU-heavy H.265 NVENC
 * and faster-whisper jobs execute sequentially instead of crashing with CUDA OOM.
 */
export class PostProcessQueue {
  private readonly pending: QueuedJobRecord[] = [];
  private readonly running = new Map<string, QueuedJobRecord>();
  private readonly recent: JobOutcomeView[] = [];
  private readonly maxConcurrent: number;
  private readonly flushDelayMs: number;
  private readonly runCmd: (cmd: string[], args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>;
  private timer: NodeJS.Timeout | null = null;
  private closed = false;

  constructor(private readonly opts: PostProcessQueueOptions) {
    this.maxConcurrent = opts.maxConcurrent ?? 1;
    this.flushDelayMs = opts.flushDelayMs ?? 5000;
    this.runCmd = opts.runner ?? defaultSpawnRunner;
    this.restoreFromDisk();
  }

  enqueue(done: CompletedSession, nowMs = Date.now()): void {
    if (this.opts.command.length === 0) return;
    const rec: QueuedJobRecord = {
      sessionId: done.session.sessionId,
      roomId: done.session.roomId,
      course: done.session.course,
      faculty: done.session.faculty,
      captureStartIso: done.captureStart.toISOString(),
      captureEndIso: done.captureEnd.toISOString(),
      expectedDurationSec: Math.max(1, Math.round(done.expectedDurationSec)),
      enqueuedAtMs: nowMs,
    };
    this.pending.push(rec);
    this.persistToDisk();
    this.opts.log(`[queue] enqueued ${rec.sessionId} (${this.pending.length} pending, ${this.running.size} running)`);
    this.pump();
  }

  views(): JobOutcomeView[] {
    const active: JobOutcomeView[] = [
      ...[...this.running.values()].map((j): JobOutcomeView => ({
        sessionId: j.sessionId,
        roomId: j.roomId,
        course: j.course,
        state: 'running',
      })),
      ...this.pending.map((j): JobOutcomeView => ({
        sessionId: j.sessionId,
        roomId: j.roomId,
        course: j.course,
        state: 'queued',
      })),
    ];
    return [...active, ...this.recent];
  }

  pendingCount(): number {
    return this.pending.length + this.running.size;
  }

  async drainForTests(): Promise<void> {
    while (this.pending.length > 0 || this.running.size > 0) {
      this.pump();
      await new Promise((r) => setTimeout(r, 15));
    }
  }

  close(): void {
    this.closed = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private pump(): void {
    if (this.closed || this.opts.command.length === 0) return;
    if (this.running.size >= this.maxConcurrent || this.pending.length === 0) return;

    const next = this.pending[0]!;
    const waitMs = next.enqueuedAtMs + this.flushDelayMs - Date.now();
    if (waitMs > 0) {
      if (!this.timer) {
        this.timer = setTimeout(() => {
          this.timer = null;
          this.pump();
        }, waitMs);
      }
      return;
    }

    this.pending.shift();
    this.running.set(next.sessionId, next);
    void this.executeJob(next);
    if (this.running.size < this.maxConcurrent && this.pending.length > 0) {
      this.pump();
    }
  }

  private buildArgs(job: QueuedJobRecord): string[] {
    const baseArgs = this.opts.command.slice(1);
    const args = [
      ...baseArgs,
      '--room', job.roomId,
      '--session-id', job.sessionId,
      '--start', job.captureStartIso,
      '--end', job.captureEndIso,
      '--expected-sec', String(job.expectedDurationSec),
      '--pre-roll', '0',
      '--post-roll', '0',
      '--course', job.course,
      '--faculty', job.faculty,
    ];
    if (this.opts.alertWebhookUrl && !baseArgs.includes('--webhook')) {
      args.push('--webhook', this.opts.alertWebhookUrl);
    }
    if (this.opts.studioIngestUrl && !baseArgs.includes('--studio-ingest-url')) {
      args.push('--studio-ingest-url', this.opts.studioIngestUrl);
    }
    return args;
  }

  private async executeJob(job: QueuedJobRecord): Promise<void> {
    const args = this.buildArgs(job);
    this.opts.log(`[queue] starting post-process for ${job.sessionId}`);
    try {
      const { code, stdout, stderr } = await this.runCmd(this.opts.command, args);
      if (code === 0) {
        let qcOk = true;
        let flags: string[] = [];
        const lastLine = stdout.trim().split(/\r?\n/).pop() ?? '';
        if (lastLine.startsWith('{')) {
          try {
            const parsed = JSON.parse(lastLine) as { qc_ok?: boolean; flags?: string[] };
            if (typeof parsed.qc_ok === 'boolean') qcOk = parsed.qc_ok;
            if (Array.isArray(parsed.flags)) flags = parsed.flags;
          } catch {
            // Keep default if stdout had non-JSON trailing text
          }
        }
        this.recordOutcome({
          sessionId: job.sessionId,
          roomId: job.roomId,
          course: job.course,
          state: 'completed',
          qcOk,
          flags,
          finishedAt: new Date().toISOString(),
        });
        this.opts.log(`[queue] finished ${job.sessionId} (qc_ok=${qcOk}${flags.length ? ` flags=${flags.join('; ')}` : ''})`);
      } else {
        const tail = (stderr || stdout).trim().slice(-300) || `exit code ${code}`;
        this.recordOutcome({
          sessionId: job.sessionId,
          roomId: job.roomId,
          course: job.course,
          state: 'failed',
          error: tail,
          finishedAt: new Date().toISOString(),
        });
        this.opts.log(`[queue] ERROR ${job.sessionId} exited ${code}: ${tail}`);
        // Only send orchestrator-level alert if worker did not already deliver via --webhook
        if (!this.opts.alertWebhookUrl || code !== 2) {
          await this.opts.alert(`${job.roomId} ${job.sessionId} worker failed (exit ${code}): ${tail}`).catch(() => {});
        }
      }
    } catch (e) {
      const errText = String(e);
      this.recordOutcome({
        sessionId: job.sessionId,
        roomId: job.roomId,
        course: job.course,
        state: 'failed',
        error: errText,
        finishedAt: new Date().toISOString(),
      });
      this.opts.log(`[queue] spawn failed for ${job.sessionId}: ${errText}`);
      await this.opts.alert(`${job.roomId} ${job.sessionId} worker failed to launch: ${errText}`).catch(() => {});
    } finally {
      this.running.delete(job.sessionId);
      this.persistToDisk();
      this.pump();
    }
  }

  private recordOutcome(outcome: JobOutcomeView): void {
    this.recent.unshift(outcome);
    if (this.recent.length > 40) this.recent.length = 40;
  }

  private restoreFromDisk(): void {
    const p = this.opts.stateFilePath;
    if (!p || !existsSync(p)) return;
    try {
      const saved = JSON.parse(readFileSync(p, 'utf8')) as QueuedJobRecord[];
      if (Array.isArray(saved) && saved.length > 0) {
        this.pending.push(...saved);
        this.opts.log(`[queue] restored ${saved.length} pending job(s) from ${p}`);
        this.pump();
      }
    } catch (e) {
      this.opts.log(`[queue] could not restore ${p}: ${String(e)}`);
    }
  }

  private persistToDisk(): void {
    const p = this.opts.stateFilePath;
    if (!p) return;
    try {
      mkdirSync(dirname(p), { recursive: true });
      const allActive = [...this.running.values(), ...this.pending];
      const tmp = `${p}.tmp`;
      writeFileSync(tmp, JSON.stringify(allActive, null, 2), 'utf8');
      renameSync(tmp, p);
    } catch (e) {
      this.opts.log(`[queue] could not persist ${p}: ${String(e)}`);
    }
  }
}
