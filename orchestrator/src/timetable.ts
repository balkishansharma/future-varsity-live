import type { Session, TimetableRow } from './types.js';

const DAY_INDEX: Record<string, number> = {
  mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6, sun: 7,
};

export class TimetableError extends Error {
  constructor(message: string, public readonly line?: number) {
    super(line ? `timetable line ${line}: ${message}` : message);
    this.name = 'TimetableError';
  }
}

function parseTime(value: string, line: number): number {
  const m = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
  if (!m) throw new TimetableError(`time "${value}" must be HH:MM`, line);
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 23 || min > 59) throw new TimetableError(`time "${value}" is out of range`, line);
  return h * 60 + min;
}

function parseDays(value: string, line: number): number[] {
  const parts = value.split(/[|;/ ]+/).map((d) => d.trim().toLowerCase().slice(0, 3)).filter(Boolean);
  if (parts.length === 0) throw new TimetableError('days is empty', line);
  return parts.map((p) => {
    const d = DAY_INDEX[p];
    if (!d) throw new TimetableError(`unknown day "${p}" (use Mon|Tue|Wed|Thu|Fri|Sat|Sun)`, line);
    return d;
  });
}

/** Minimal CSV field splitter that honours double quotes, enough for a hand-edited timetable. */
function splitCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; }
      else if (ch === '"') quoted = false;
      else cur += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { out.push(cur); cur = ''; }
    else cur += ch;
  }
  out.push(cur);
  return out.map((s) => s.trim());
}

const HEADER = ['room_id', 'days', 'start', 'end', 'course', 'faculty'];

/**
 * Parse the timetable CSV. Columns: room_id,days,start,end,course,faculty
 * Example row: RM101,Mon|Wed|Fri,09:30,10:30,MBA-601 Corporate Finance,Dr. A. Rao
 * Throws TimetableError on any malformed row or overlapping slots in one room,
 * so a bad edit is rejected whole and the previous good timetable stays in force.
 */
export function parseTimetable(csv: string, knownRooms: ReadonlySet<string>): TimetableRow[] {
  const lines = csv.split(/\r?\n/);
  const rows: TimetableRow[] = [];
  let headerSeen = false;
  lines.forEach((raw, idx) => {
    const lineNo = idx + 1;
    const text = raw.trim();
    if (!text || text.startsWith('#')) return;
    const cells = splitCsvLine(text);
    if (!headerSeen) {
      headerSeen = true;
      if (cells.map((c) => c.toLowerCase()).join(',') !== HEADER.join(',')) {
        throw new TimetableError(`header must be: ${HEADER.join(',')}`, lineNo);
      }
      return;
    }
    if (cells.length !== HEADER.length) {
      throw new TimetableError(`expected ${HEADER.length} columns, found ${cells.length}`, lineNo);
    }
    const [roomId, days, start, end, course, faculty] = cells as [string, string, string, string, string, string];
    if (!knownRooms.has(roomId)) throw new TimetableError(`unknown room "${roomId}"`, lineNo);
    const startMin = parseTime(start, lineNo);
    const endMin = parseTime(end, lineNo);
    if (endMin <= startMin) throw new TimetableError('end must be after start', lineNo);
    rows.push({ roomId, days: parseDays(days, lineNo), startMin, endMin, course, faculty });
  });
  if (!headerSeen) throw new TimetableError('timetable is empty');
  assertNoOverlaps(rows);
  return rows;
}

function assertNoOverlaps(rows: TimetableRow[]): void {
  for (let i = 0; i < rows.length; i++) {
    for (let j = i + 1; j < rows.length; j++) {
      const a = rows[i]!;
      const b = rows[j]!;
      if (a.roomId !== b.roomId) continue;
      const sharedDay = a.days.some((d) => b.days.includes(d));
      if (sharedDay && a.startMin < b.endMin && b.startMin < a.endMin) {
        throw new TimetableError(
          `overlapping slots in ${a.roomId}: ${a.course} and ${b.course}`,
        );
      }
    }
  }
}

/** ISO weekday (1 = Monday) of a Date in local time. */
export function isoWeekday(d: Date): number {
  const js = d.getDay();
  return js === 0 ? 7 : js;
}

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

/** Sessions that fall on the local calendar day of `day`. Server must run in the campus time zone. */
export function sessionsForDay(rows: readonly TimetableRow[], day: Date): Session[] {
  const wd = isoWeekday(day);
  const y = day.getFullYear();
  const mo = day.getMonth();
  const da = day.getDate();
  const ymd = `${y}${pad(mo + 1)}${pad(da)}`;
  return rows
    .filter((r) => r.days.includes(wd))
    .map((r) => {
      const start = new Date(y, mo, da, Math.floor(r.startMin / 60), r.startMin % 60, 0, 0);
      const end = new Date(y, mo, da, Math.floor(r.endMin / 60), r.endMin % 60, 0, 0);
      const hhmm = `${pad(Math.floor(r.startMin / 60))}${pad(r.startMin % 60)}`;
      return {
        sessionId: `${r.roomId}_${ymd}_${hhmm}`,
        roomId: r.roomId,
        course: r.course,
        faculty: r.faculty,
        start,
        end,
      };
    })
    .sort((a, b) => a.start.getTime() - b.start.getTime());
}
