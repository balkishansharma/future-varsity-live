/** Shared types for the Future Varsity capture orchestrator. */

export interface RoomConfig {
  /** Short room id used in paths and file names, e.g. "RM101". Letters, digits, dash only. */
  id: string;
  /** Human label shown on the status page. */
  name: string;
  /** Static IP of the room's ATEM Mini Pro on the AV VLAN. */
  atemIp: string;
  /**
   * Optional default HDMI input (1-4) selected on Program at the start of each new session
   * (e.g. 1 = Smartboard, 2 = Laptop in RM302). Prevents a previous class's full-screen camera
   * selection from hiding the board for the next class.
   */
  defaultProgramInput?: number;
  /**
   * Optional: turn Upstream Keyer 1 (corner camera PiP) On Air at the start of each session.
   * Set false on Essential-tier rooms without a camera.
   */
  enablePipOnStart?: boolean;
}

export interface OrchestratorConfig {
  rooms: RoomConfig[];
  /** RTMP base the ATEMs publish to, e.g. "rtmp://192.168.40.10:1935/fv". */
  rtmpBase: string;
  /** Credentials MediaMTX expects from the ATEMs (publish permission only). */
  publishUser: string;
  publishPass: string;
  /** Seconds before the timetable start at which recording begins. */
  preRollSec: number;
  /** Seconds after the timetable end at which recording stops. */
  postRollSec: number;
  /** Absolute path to the timetable CSV. Re-read automatically when it changes. */
  timetablePath: string;
  /** Optional webhook for alerts (Slack, Google Chat, Discord, ntfy or any JSON endpoint). */
  alertWebhookUrl?: string;
  /** Optional Studio Portal ingest endpoint (e.g. "http://127.0.0.1:4100/api/v1/capture/ingest"). */
  studioIngestUrl?: string;
  /** Command run when a session ends; receives session details as arguments. */
  postProcessCommand?: string[];
  /** Maximum concurrent post-processing jobs on the server GPU (default 1 prevents CUDA OOM). */
  maxConcurrentJobs: number;
  /** Delay in ms after stopping stream before reading MediaMTX fMP4 segments (default 5000). */
  segmentFlushDelayMs: number;
  /** Optional JSON file path to persist queued post-process jobs across restarts. */
  queueStatePath?: string;
  /** HTTP port for the status page and overrides (default 4200 so Studio Portal 4100 stays free). */
  httpPort: number;
  /** Shared secret required on POST override calls (header x-fv-token). */
  overrideToken: string;
  /** Streaming bitrates [low, high] in bits per second pushed to each ATEM. */
  streamBitrates: [number, number];
}

export interface TimetableRow {
  roomId: string;
  /** ISO weekday numbers, 1 = Monday ... 7 = Sunday. */
  days: number[];
  /** Minutes after local midnight. */
  startMin: number;
  endMin: number;
  course: string;
  faculty: string;
}

export interface Session {
  sessionId: string;
  roomId: string;
  course: string;
  faculty: string;
  start: Date;
  end: Date;
}

export interface CompletedSession {
  session: Session;
  /** Actual timestamp when capture started (includes pre-roll or late recovery). */
  captureStart: Date;
  /** Actual timestamp when capture stopped (includes overtime, post-roll, or early manual stop). */
  captureEnd: Date;
  /** Expected lecture duration in seconds used for the SHORT quality-control check. */
  expectedDurationSec: number;
  /** Whether the session was intentionally ended early by staff override. */
  stoppedEarly: boolean;
}

export type SessionPhase = 'pending' | 'running' | 'done';

export interface Action {
  kind: 'start' | 'stop';
  session: Session;
}

/** What the scheduler needs from a room's hardware. Implemented by AtemRoom and by test fakes. */
export interface RoomController {
  readonly roomId: string;
  isConnected(): boolean;
  isRecording(): boolean;
  isStreaming(): boolean;
  /** Whether a writable USB storage disk is mounted on the switcher (null if unknown). */
  hasDisk?(): boolean | null;
  /** Minutes of recording time left on the ATEM's USB disk, or null if unknown. */
  diskMinutesLeft(): number | null;
  /** Optional background poll to refresh remaining disk duration during long classes. */
  refreshStatus?(): Promise<void>;
  begin(sessionId: string): Promise<void>;
  finish(): Promise<void>;
}
