import { Atem, Enums } from 'atem-connection';
import type { RoomConfig, RoomController } from './types.js';

export interface AtemRoomOptions {
  rtmpBase: string;
  publishUser: string;
  publishPass: string;
  streamBitrates: [number, number];
  log: (msg: string) => void;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * One ATEM Mini Pro (or Pro ISO / Extreme) per classroom. The ATEM records
 * locally to its USB SSD and, at the same time, pushes an RTMP stream to the
 * campus server. Two independent copies: a network fault never loses a class,
 * and a dead SSD never loses a class.
 */
export class AtemRoom implements RoomController {
  readonly roomId: string;
  private readonly atem = new Atem({ disableExitHandlers: true });
  private connected = false;
  /** Tracks part index per sessionId so mid-class self-heal restarts never overwrite Part 1 on the SSD. */
  private readonly sessionParts = new Map<string, number>();

  constructor(private readonly room: RoomConfig, private readonly opts: AtemRoomOptions) {
    this.roomId = room.id;
    this.atem.on('connected', () => {
      this.connected = true;
      opts.log(`[${room.id}] switcher connected at ${room.atemIp}`);
      void this.pushStreamingService().catch((e) => opts.log(`[${room.id}] could not set stream target: ${String(e)}`));
    });
    this.atem.on('disconnected', () => {
      this.connected = false;
      opts.log(`[${room.id}] switcher disconnected`);
    });
    this.atem.on('error', (e) => opts.log(`[${room.id}] atem error: ${e}`));
  }

  async connect(): Promise<void> {
    await this.atem.connect(this.room.atemIp);
  }

  async close(): Promise<void> {
    await this.atem.destroy();
  }

  /** The stream key carries MediaMTX credentials so only the room's switcher can publish to its path. */
  private async pushStreamingService(): Promise<void> {
    const key = `${this.room.id.toLowerCase()}?user=${encodeURIComponent(this.opts.publishUser)}&pass=${encodeURIComponent(this.opts.publishPass)}`;
    await this.atem.setStreamingService({
      serviceName: 'FV Campus Server',
      url: this.opts.rtmpBase,
      key,
      bitrates: this.opts.streamBitrates,
    });
  }

  isConnected(): boolean {
    return this.connected;
  }

  isRecording(): boolean {
    return this.atem.state?.recording?.status?.state === Enums.RecordingStatus.Recording;
  }

  isStreaming(): boolean {
    const st = this.atem.state?.streaming?.status?.state;
    return st === Enums.StreamingStatus.Streaming || st === Enums.StreamingStatus.Connecting;
  }

  hasDisk(): boolean | null {
    const rec = this.atem.state?.recording;
    if (!rec) return null;
    const disks = Object.values(rec.disks ?? {}).filter((d): d is NonNullable<typeof d> => Boolean(d));
    if (disks.length === 0) return false;
    return disks.some((d) => (d.status & Enums.RecordingDiskStatus.Removed) === 0);
  }

  diskMinutesLeft(): number | null {
    const secs = this.atem.state?.recording?.status?.recordingTimeAvailable;
    return typeof secs === 'number' ? Math.floor(secs / 60) : null;
  }

  async refreshStatus(): Promise<void> {
    if (!this.connected || !this.isRecording()) return;
    try {
      await this.atem.requestRecordingDuration();
    } catch {
      // Non-fatal background refresh
    }
  }

  async begin(sessionId: string): Promise<void> {
    if (!this.connected) throw new Error(`${this.roomId} switcher is offline`);
    const part = (this.sessionParts.get(sessionId) ?? 0) + 1;
    this.sessionParts.set(sessionId, part);
    const filename = part === 1 ? sessionId : `${sessionId}_part${part}`;

    // On initial class start (part 1), reset Program to the room's default Board/Laptop input
    // and optionally enable Upstream Keyer 1 (corner camera PiP) so a previous professor's
    // full-screen camera selection never hides the board for an entire lecture.
    if (part === 1) {
      await this.applyDefaultLayout();
    }

    if (!this.isStreaming()) {
      await this.atem.startStreaming();
    }
    if (!this.isRecording()) {
      await this.atem.setRecordingSettings({ filename });
      await this.atem.startRecording();
      await this.confirm(() => this.isRecording(), 'recording');
    }
  }

  private async applyDefaultLayout(): Promise<void> {
    if (this.room.defaultProgramInput !== undefined) {
      try {
        await this.atem.changeProgramInput(this.room.defaultProgramInput, 0);
      } catch (e) {
        this.opts.log(`[${this.roomId}] could not set defaultProgramInput=${this.room.defaultProgramInput}: ${String(e)}`);
      }
    }
    if (this.room.enablePipOnStart !== undefined) {
      try {
        await this.atem.setUpstreamKeyerOnAir(this.room.enablePipOnStart, 0, 0);
      } catch (e) {
        this.opts.log(`[${this.roomId}] could not set PiP keyer=${this.room.enablePipOnStart}: ${String(e)}`);
      }
    }
  }

  async finish(): Promise<void> {
    if (!this.connected) throw new Error(`${this.roomId} switcher is offline`);
    if (this.isRecording()) await this.atem.stopRecording();
    if (this.isStreaming()) await this.atem.stopStreaming();
    await this.confirm(() => !this.isRecording(), 'stop');
  }

  private async confirm(check: () => boolean, what: string, timeoutMs = 8000): Promise<void> {
    const until = Date.now() + timeoutMs;
    while (Date.now() < until) {
      if (check()) return;
      await sleep(250);
    }
    throw new Error(`${this.roomId}: switcher did not confirm ${what} within ${timeoutMs / 1000}s`);
  }
}
