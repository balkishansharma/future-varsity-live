import type { OrchestratorConfig } from './types.js';

export class ConfigError extends Error {
  constructor(message: string) {
    super(`config: ${message}`);
    this.name = 'ConfigError';
  }
}

const ROOM_ID = /^[A-Za-z0-9-]{2,16}$/;
const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

/** Parse and validate config JSON; fails loudly at start-up rather than mid-semester. */
export function loadConfig(json: string): OrchestratorConfig {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch (e) {
    throw new ConfigError(`not valid JSON: ${String(e)}`);
  }
  if (typeof raw !== 'object' || raw === null) throw new ConfigError('must be an object');
  const c = raw as Partial<OrchestratorConfig>;

  if (!Array.isArray(c.rooms) || c.rooms.length === 0) {
    throw new ConfigError('rooms must be a non-empty list');
  }
  const seenIds = new Set<string>();
  const seenIps = new Set<string>();
  for (const r of c.rooms) {
    if (!r || !ROOM_ID.test(r.id)) {
      throw new ConfigError(`room id "${r?.id}" must be 2-16 letters, digits or dashes`);
    }
    const ip = IPV4.exec(r.atemIp ?? '');
    if (!ip || ip.slice(1).some((o) => Number(o) > 255)) {
      throw new ConfigError(`room ${r.id}: atemIp "${r.atemIp}" is not an IPv4 address`);
    }
    if (r.defaultProgramInput !== undefined && (!Number.isInteger(r.defaultProgramInput) || r.defaultProgramInput < 1 || r.defaultProgramInput > 8)) {
      throw new ConfigError(`room ${r.id}: defaultProgramInput must be an integer 1..8`);
    }
    if (seenIds.has(r.id)) throw new ConfigError(`duplicate room id ${r.id}`);
    if (seenIps.has(r.atemIp)) throw new ConfigError(`duplicate atemIp ${r.atemIp}`);
    seenIds.add(r.id);
    seenIps.add(r.atemIp);
  }
  if (typeof c.rtmpBase !== 'string' || !c.rtmpBase.startsWith('rtmp://')) {
    throw new ConfigError('rtmpBase must start with rtmp://');
  }
  if (!c.publishUser || !c.publishPass) {
    throw new ConfigError('publishUser and publishPass are required');
  }
  if (!c.overrideToken || c.overrideToken.length < 16) {
    throw new ConfigError('overrideToken must be at least 16 characters');
  }
  if (typeof c.timetablePath !== 'string' || !c.timetablePath.trim()) {
    throw new ConfigError('timetablePath is required');
  }
  const maxConcurrentJobs = c.maxConcurrentJobs ?? 1;
  if (!Number.isInteger(maxConcurrentJobs) || maxConcurrentJobs < 1 || maxConcurrentJobs > 8) {
    throw new ConfigError('maxConcurrentJobs must be an integer between 1 and 8');
  }
  const segmentFlushDelayMs = c.segmentFlushDelayMs ?? 5000;
  if (typeof segmentFlushDelayMs !== 'number' || segmentFlushDelayMs < 0) {
    throw new ConfigError('segmentFlushDelayMs must be >= 0');
  }

  return {
    rooms: c.rooms,
    rtmpBase: c.rtmpBase.replace(/\/+$/, ''),
    publishUser: c.publishUser,
    publishPass: c.publishPass,
    preRollSec: c.preRollSec ?? 60,
    postRollSec: c.postRollSec ?? 300,
    timetablePath: c.timetablePath,
    alertWebhookUrl: c.alertWebhookUrl || undefined,
    studioIngestUrl: c.studioIngestUrl || undefined,
    postProcessCommand: c.postProcessCommand,
    maxConcurrentJobs,
    segmentFlushDelayMs,
    queueStatePath: c.queueStatePath || undefined,
    httpPort: c.httpPort ?? 4200,
    overrideToken: c.overrideToken,
    streamBitrates: c.streamBitrates ?? [4_000_000, 6_000_000],
  };
}
