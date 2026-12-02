import type { SessionView } from './engine.js';
import type { JobOutcomeView } from './queue.js';

export interface RoomView {
  roomId: string;
  name?: string;
  connected: boolean;
  recording: boolean;
  streaming: boolean;
  hasDisk?: boolean | null;
  diskMinutesLeft: number | null;
}

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]!));

const time = (iso: string) =>
  new Date(iso).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: false });

/**
 * Programme Office wallboard & override console.
 * Auto-refreshes every 10 s and allows authorised staff (holding overrideToken)
 * to grant +10 min overtime, stop early, or trigger an ad-hoc workshop without CLI curl.
 */
export function renderStatusPage(
  rooms: RoomView[],
  sessions: SessionView[],
  jobs: JobOutcomeView[] = [],
): string {
  const roomRows = rooms.map((r) => {
    const state = !r.connected ? 'Offline' : r.recording ? 'Recording' : 'Idle';
    const cls = !r.connected ? 'bad' : r.recording ? 'rec' : '';
    const diskCell = r.hasDisk === false
      ? '<span class="bad">No USB SSD</span>'
      : esc(String(r.diskMinutesLeft ?? 'n/a'));
    const actions = r.recording
      ? `<button onclick="act('${esc(r.roomId)}','extend',10)">+10m Overtime</button> <button class="warn" onclick="act('${esc(r.roomId)}','stop',0)">End Now</button>`
      : `<button onclick="adhoc('${esc(r.roomId)}')">Start Ad-hoc</button>`;
    return `<tr>
      <td><strong>${esc(r.roomId)}</strong>${r.name ? `<div class="sub">${esc(r.name)}</div>` : ''}</td>
      <td class="${cls}">${state}</td>
      <td>${r.streaming ? 'Live to server' : 'Not streaming'}</td>
      <td class="num">${diskCell}</td>
      <td>${actions}</td>
    </tr>`;
  }).join('');

  const sessRows = sessions.length === 0
    ? '<tr><td colspan="5" class="sub">No scheduled classes today.</td></tr>'
    : sessions.map((s) => {
        const cls = s.phase === 'running' ? 'rec' : '';
        return `<tr>
          <td>${time(s.start)} to ${time(s.end)}${s.extraMinutes ? ` <strong>(+${s.extraMinutes} min)</strong>` : ''}</td>
          <td>${esc(s.roomId)}</td>
          <td>${esc(s.course)}</td>
          <td>${esc(s.faculty)}</td>
          <td class="${cls}">${esc(s.phase)}</td>
        </tr>`;
      }).join('');

  const jobRows = jobs.length === 0
    ? '<tr><td colspan="4" class="sub">Queue idle — no post-processing jobs yet today.</td></tr>'
    : jobs.slice(0, 15).map((j) => {
        let qcBadge = esc(j.state);
        let cls = '';
        if (j.state === 'completed') {
          cls = j.qcOk ? 'rec' : 'bad';
          qcBadge = j.qcOk ? 'PASS (QC OK)' : `QC ALERT: ${esc((j.flags ?? []).join('; '))}`;
        } else if (j.state === 'failed') {
          cls = 'bad';
          qcBadge = `FAILED: ${esc(j.error ?? 'worker error')}`;
        }
        return `<tr>
          <td>${esc(j.sessionId)}</td>
          <td>${esc(j.roomId)}</td>
          <td>${esc(j.course)}</td>
          <td class="${cls}">${qcBadge}</td>
        </tr>`;
      }).join('');

  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="refresh" content="10"><title>FV Capture — Classroom Status</title>
<style>
  body{font:14px/1.45 system-ui,-apple-system,sans-serif;margin:24px auto;max-width:1040px;padding:0 16px;color:#111827;background:#ffffff}
  header{display:flex;justify-content:space-between;align-items:center;border-bottom:2px solid #e5e7eb;padding-bottom:12px;margin-bottom:20px}
  h1{font-size:20px;margin:0}h2{font-size:16px;margin:24px 0 8px}
  .sub{font-size:12px;color:#6b7280}
  table{border-collapse:collapse;width:100%;margin-bottom:20px;background:#fff;border:1px solid #e5e7eb}
  th,td{text-align:left;padding:8px 10px;border-bottom:1px solid #e5e7eb;vertical-align:middle}
  th{background:#f9fafb;font-weight:600;color:#374151}
  .num{text-align:right}
  .rec{color:#15803d;font-weight:600}.bad{color:#b91c1c;font-weight:600}
  button{font:12px/1.2 system-ui,sans-serif;padding:5px 9px;border:1px solid #d1d5db;border-radius:5px;background:#f9fafb;cursor:pointer;color:#111827}
  button:hover{background:#eef2ff;border-color:#6366f1}
  button.warn:hover{background:#fef2f2;border-color:#ef4444;color:#991b1b}
  #msg{margin:8px 0;padding:8px 12px;border-radius:6px;display:none;font-weight:500}
</style></head><body>
<header>
  <div>
    <h1>Future Varsity — Classroom Capture Wallboard</h1>
    <div class="sub">Auto-refreshes every 10s · Dual-copy recording (Room SSD + Campus MediaMTX)</div>
  </div>
  <button onclick="setToken()">Set Override Token</button>
</header>
<div id="msg"></div>
<h2>1. Live Classroom Switchers</h2>
<table><tr><th>Room</th><th>Switcher</th><th>Campus Stream</th><th class="num">SSD Minutes Left</th><th>Programme Office Actions</th></tr>${roomRows}</table>
<h2>2. Today's Timetable</h2>
<table><tr><th>Time</th><th>Room</th><th>Course</th><th>Faculty</th><th>State</th></tr>${sessRows}</table>
<h2>3. Post-Class GPU Queue &amp; Audio QC</h2>
<table><tr><th>Session ID</th><th>Room</th><th>Course</th><th>Queue / Audio QC Status</th></tr>${jobRows}</table>
<script>
function getToken(){
  let t = sessionStorage.getItem('fv_token') || '';
  if(!t){ t = prompt('Enter Programme Office override token (x-fv-token):') || ''; if(t) sessionStorage.setItem('fv_token', t); }
  return t;
}
function setToken(){
  const t = prompt('Enter Programme Office override token (x-fv-token):', sessionStorage.getItem('fv_token') || '');
  if(t !== null) sessionStorage.setItem('fv_token', t.trim());
}
async function act(room, action, mins){
  if(action === 'stop' && !confirm('End recording in ' + room + ' right now?')) return;
  const t = getToken(); if(!t) return;
  const q = mins ? '?minutes=' + encodeURIComponent(mins) : '';
  const r = await fetch('/rooms/' + encodeURIComponent(room) + '/' + action + q, { method:'POST', headers:{'x-fv-token': t} });
  const j = await r.json().catch(()=>({}));
  if(r.status === 401){ sessionStorage.removeItem('fv_token'); alert('Invalid override token.'); return; }
  if(!r.ok){ alert(j.error || ('Request failed: ' + r.status)); return; }
  location.reload();
}
async function adhoc(room){
  const mins = Number(prompt('Duration in minutes for ad-hoc recording in ' + room + ':', '60') || '0');
  if(!mins || mins < 1) return;
  const course = prompt('Course / Workshop title:', 'Ad-hoc Workshop') || 'Ad-hoc Workshop';
  const t = getToken(); if(!t) return;
  const r = await fetch('/rooms/' + encodeURIComponent(room) + '/adhoc?minutes=' + encodeURIComponent(mins) + '&course=' + encodeURIComponent(course), { method:'POST', headers:{'x-fv-token': t} });
  const j = await r.json().catch(()=>({}));
  if(r.status === 401){ sessionStorage.removeItem('fv_token'); alert('Invalid override token.'); return; }
  if(!r.ok){ alert(j.error || ('Request failed: ' + r.status)); return; }
  location.reload();
}
</script>
</body></html>`;
}
