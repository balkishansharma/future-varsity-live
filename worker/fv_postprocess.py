#!/usr/bin/env python3
"""Future Varsity post-session worker.

Runs once per finished class (queued sequentially by the orchestrator). It:
  1. gathers the MediaMTX fMP4 segments that cover the session window,
  2. joins them losslessly and trims cleanly to the session window so
     back-to-back classes never bleed into each other,
  3. runs audio quality checks (ebur128 LUFS, peak clipping, silence ratio,
     short duration) so a silent or clipped lecture is caught immediately,
  4. makes a loudness-normalised (-16 LUFS), smaller "publish" copy (H.265,
     NVENC when a GPU is present),
  5. optionally writes English/Hindi subtitles with faster-whisper using a
     writable model cache directory (/srv/fv/cache/whisper),
  6. files everything as <archive>/<YYYY>/<MM>/<ROOM>/<SESSION_ID>/ with a
     manifest.json, optionally copies it offsite with rclone,
  7. posts a QC alert to the phone/chat webhook when any check fails, and
  8. optionally notifies the Future Varsity Classroom Studio portal ingest API.

Only the Python standard library plus ffmpeg/ffprobe are required.
faster-whisper and rclone are optional.
"""
from __future__ import annotations

import argparse
import dataclasses
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import urllib.request
from datetime import datetime, timedelta
from pathlib import Path
from typing import Optional, Sequence

SEGMENT_RE = re.compile(r"^(\d{4})-(\d{2})-(\d{2})_(\d{2})-(\d{2})-(\d{2})-(\d{1,6})\.(mp4|ts)$")


class WorkerError(RuntimeError):
    """Raised for failures that should mark the session as failed."""


@dataclasses.dataclass(frozen=True)
class Segment:
    path: Path
    start: datetime
    duration_s: float

    @property
    def end(self) -> datetime:
        return self.start + timedelta(seconds=self.duration_s)


@dataclasses.dataclass
class QcReport:
    duration_s: float
    expected_s: float
    has_audio: bool
    integrated_lufs: Optional[float]
    max_volume_db: Optional[float]
    silence_ratio: float
    flags: list[str]

    @property
    def ok(self) -> bool:
        return not self.flags


# ---------------------------------------------------------------- helpers

def run(cmd: Sequence[str], timeout: Optional[int] = None) -> subprocess.CompletedProcess[str]:
    """Run a command, raising WorkerError with stderr tail on failure."""
    try:
        cp = subprocess.run(list(cmd), capture_output=True, text=True, timeout=timeout, check=False)
    except FileNotFoundError as e:
        raise WorkerError(f"missing tool: {cmd[0]}") from e
    except subprocess.TimeoutExpired as e:
        raise WorkerError(f"timed out: {' '.join(cmd[:3])}") from e
    if cp.returncode != 0:
        raise WorkerError(f"{cmd[0]} failed ({cp.returncode}): {cp.stderr[-800:]}")
    return cp


def parse_segment_name(name: str) -> Optional[datetime]:
    """MediaMTX default recordPath ends with %Y-%m-%d_%H-%M-%S-%f."""
    m = SEGMENT_RE.match(name)
    if not m:
        return None
    y, mo, d, h, mi, s, frac = m.groups()[:7]
    micro = int(frac.ljust(6, "0"))
    return datetime(int(y), int(mo), int(d), int(h), int(mi), int(s), micro)


def probe_duration(path: Path) -> float:
    cp = run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "json", str(path)], timeout=120)
    try:
        return float(json.loads(cp.stdout)["format"]["duration"])
    except (KeyError, ValueError, json.JSONDecodeError) as e:
        raise WorkerError(f"cannot read duration of {path.name}") from e


def has_audio_stream(path: Path) -> bool:
    cp = run(["ffprobe", "-v", "error", "-select_streams", "a", "-show_entries", "stream=index", "-of", "csv=p=0", str(path)], timeout=120)
    return bool(cp.stdout.strip())


def select_segments(segments: Sequence[Segment], start: datetime, end: datetime) -> list[Segment]:
    """Segments that overlap [start, end], in time order."""
    return sorted((s for s in segments if s.start < end and s.end > start), key=lambda s: s.start)


def list_segments(room_dir: Path) -> list[Segment]:
    out: list[Segment] = []
    if not room_dir.is_dir():
        return out
    for p in room_dir.iterdir():
        ts = parse_segment_name(p.name)
        if ts is None or p.stat().st_size == 0:
            continue
        try:
            out.append(Segment(p, ts, probe_duration(p)))
        except WorkerError:
            # A segment cut by a crash may be unreadable; skip it rather than lose the session.
            continue
    return out


# ---------------------------------------------------------------- QC

LUFS_RE = re.compile(r"I:\s+(-?\d+(?:\.\d+)?)\s+LUFS")
MAXVOL_RE = re.compile(r"max_volume:\s+(-?\d+(?:\.\d+)?|-inf) dB")
SILENCE_RE = re.compile(r"silence_duration:\s+(\d+(?:\.\d+)?)")


def parse_qc_output(stderr: str) -> tuple[Optional[float], Optional[float], float]:
    """Extract (integrated LUFS, max volume dB, total silence seconds) from ffmpeg stderr."""
    lufs_all = LUFS_RE.findall(stderr)
    lufs = float(lufs_all[-1]) if lufs_all else None  # last one is the summary
    mv = MAXVOL_RE.findall(stderr)
    max_db = None if not mv or mv[-1] == "-inf" else float(mv[-1])
    silence = sum(float(x) for x in SILENCE_RE.findall(stderr))
    return lufs, max_db, silence


def judge(duration_s: float, expected_s: float, has_audio: bool, lufs: Optional[float],
          max_db: Optional[float], silence_s: float) -> QcReport:
    """Pure decision logic, thresholds tuned for one speaker on a lavalier."""
    flags: list[str] = []
    ratio = (silence_s / duration_s) if duration_s > 0 else 1.0
    if expected_s > 0 and duration_s < 0.8 * expected_s:
        flags.append(f"SHORT: {duration_s/60:.0f} of {expected_s/60:.0f} min captured")
    if not has_audio:
        flags.append("NO_AUDIO: file has no audio track")
    else:
        if lufs is None or lufs < -35:
            flags.append(f"TOO_QUIET: {lufs if lufs is not None else 'n/a'} LUFS (mic off, flat battery or wrong input)")
        if ratio > 0.4:
            flags.append(f"MOSTLY_SILENT: {ratio:.0%} silence")
        if max_db is not None and max_db >= -0.1:
            flags.append(f"CLIPPING: peak {max_db} dB (lower mic gain or enable limiter)")
    return QcReport(duration_s, expected_s, has_audio, lufs, max_db, round(ratio, 3), flags)


def audio_qc(path: Path, expected_s: float) -> QcReport:
    duration = probe_duration(path)
    if not has_audio_stream(path):
        return judge(duration, expected_s, False, None, None, 0.0)
    cp = subprocess.run(
        ["ffmpeg", "-hide_banner", "-nostats", "-i", str(path), "-vn",
         "-af", "ebur128=framelog=quiet,volumedetect,silencedetect=noise=-50dB:d=20",
         "-f", "null", "-"],
        capture_output=True, text=True, timeout=3600, check=False)
    if cp.returncode != 0:
        raise WorkerError(f"audio analysis failed: {cp.stderr[-400:]}")
    lufs, max_db, silence = parse_qc_output(cp.stderr)
    return judge(duration, expected_s, True, lufs, max_db, silence)


# ---------------------------------------------------------------- media steps

def concat_lossless(
    segs: Sequence[Segment],
    out: Path,
    window_start: Optional[datetime] = None,
    window_end: Optional[datetime] = None,
    trim: bool = True,
) -> None:
    """Losslessly join segments and trim to [window_start, window_end] when needed."""
    if not segs:
        raise WorkerError("no recorded segments cover this session (was the stream reaching the server?)")

    lead_trim = 0.0
    tail_excess = 0.0
    if trim and window_start is not None and window_end is not None:
        lead_trim = max(0.0, (window_start - segs[0].start).total_seconds())
        tail_excess = max(0.0, (segs[-1].end - window_end).total_seconds())

    needs_trim = trim and (lead_trim > 2.0 or tail_excess > 2.0)

    with tempfile.NamedTemporaryFile("w", suffix=".txt", delete=False) as fh:
        for s in segs:
            escaped = s.path.as_posix().replace("'", "'\\''")
            fh.write(f"file '{escaped}'\n")
        listfile = fh.name

    raw_concat = out.with_name(f"{out.stem}_rawconcat{out.suffix}") if needs_trim else out
    try:
        run(["ffmpeg", "-hide_banner", "-y", "-f", "concat", "-safe", "0", "-i", listfile,
             "-c", "copy", "-movflags", "+faststart", str(raw_concat)], timeout=3600)
        if needs_trim and window_start is not None and window_end is not None:
            effective_start = max(segs[0].start, window_start)
            effective_end = min(segs[-1].end, window_end)
            keep_s = max(1.0, (effective_end - effective_start).total_seconds())
            run(["ffmpeg", "-hide_banner", "-y", "-ss", f"{lead_trim:.3f}", "-i", str(raw_concat),
                 "-t", f"{keep_s:.3f}", "-c", "copy", "-avoid_negative_ts", "make_zero",
                 "-movflags", "+faststart", str(out)], timeout=3600)
    finally:
        Path(listfile).unlink(missing_ok=True)
        if needs_trim:
            raw_concat.unlink(missing_ok=True)


def nvenc_available() -> bool:
    try:
        cp = subprocess.run(["ffmpeg", "-hide_banner", "-encoders"], capture_output=True, text=True, timeout=30)
        return "hevc_nvenc" in cp.stdout and shutil.which("nvidia-smi") is not None
    except (OSError, subprocess.TimeoutExpired):
        return False


def make_publish_copy(master: Path, out: Path, video_kbps: int) -> str:
    """Loudness-normalised (-16 LUFS, the usual target for spoken word online) H.265 copy."""
    if nvenc_available():
        vcodec = ["-c:v", "hevc_nvenc", "-preset", "p5", "-rc", "vbr", "-b:v", f"{video_kbps}k",
                  "-maxrate", f"{video_kbps * 2}k", "-bufsize", f"{video_kbps * 4}k"]
        enc = "hevc_nvenc"
    else:
        vcodec = ["-c:v", "libx265", "-preset", "medium", "-b:v", f"{video_kbps}k", "-x265-params", "log-level=error"]
        enc = "libx265"
    run(["ffmpeg", "-hide_banner", "-y", "-i", str(master), *vcodec, "-tag:v", "hvc1",
         "-af", "loudnorm=I=-16:TP=-1.5:LRA=11", "-c:a", "aac", "-b:a", "96k", "-ar", "48000",
         "-movflags", "+faststart", str(out)], timeout=6 * 3600)
    return enc


def write_subtitles(
    media: Path,
    out_dir: Path,
    model: str,
    language: Optional[str],
    cache_dir: Optional[str] = None,
) -> Optional[Path]:
    """faster-whisper is optional; skip quietly when it is not installed."""
    try:
        from faster_whisper import WhisperModel  # type: ignore
    except ImportError:
        return None
    device = "cuda" if shutil.which("nvidia-smi") else "cpu"
    download_root: Optional[str] = None
    if cache_dir:
        Path(cache_dir).mkdir(parents=True, exist_ok=True)
        download_root = cache_dir
    wm = WhisperModel(
        model,
        device=device,
        compute_type="int8_float16" if device == "cuda" else "int8",
        download_root=download_root,
    )
    segments, _info = wm.transcribe(str(media), language=language, vad_filter=True)
    vtt = out_dir / "captions.vtt"

    def ts(t: float) -> str:
        h, rem = divmod(t, 3600)
        m, s = divmod(rem, 60)
        return f"{int(h):02d}:{int(m):02d}:{s:06.3f}"

    with vtt.open("w", encoding="utf-8") as fh:
        fh.write("WEBVTT\n\n")
        for seg in segments:
            fh.write(f"{ts(seg.start)} --> {ts(seg.end)}\n{seg.text.strip()}\n\n")
    return vtt


def post_alert(url: Optional[str], text: str) -> None:
    if not url:
        return
    body = json.dumps({"text": f"[FV Capture] {text}", "content": f"[FV Capture] {text}"}).encode()
    req = urllib.request.Request(url, data=body, headers={"content-type": "application/json"})
    try:
        urllib.request.urlopen(req, timeout=10).read()
    except OSError as e:  # alerting must never crash the worker
        print(f"alert delivery failed: {e}", file=sys.stderr)


def post_studio_ingest(url: Optional[str], manifest: dict, archive_dir: Path) -> None:
    """Optional non-blocking callback to register the finished lecture in Classroom Studio."""
    if not url:
        return
    payload = {
        **manifest,
        "archive_dir": str(archive_dir),
        "publish_path": str(archive_dir / manifest["files"]["publish"]),
        "captions_path": str(archive_dir / manifest["files"]["captions"]) if manifest["files"].get("captions") else None,
    }
    body = json.dumps(payload).encode()
    req = urllib.request.Request(url, data=body, headers={"content-type": "application/json"})
    try:
        urllib.request.urlopen(req, timeout=10).read()
    except OSError as e:
        print(f"studio ingest callback skipped/failed (non-fatal): {e}", file=sys.stderr)


# ---------------------------------------------------------------- main

def parse_local_iso(val: str) -> datetime:
    dt = datetime.fromisoformat(val.replace("Z", "+00:00"))
    if dt.tzinfo is not None:
        return dt.astimezone().replace(tzinfo=None)
    return dt


def process(args: argparse.Namespace) -> dict:
    start = parse_local_iso(args.start)
    end = parse_local_iso(args.end)
    window_start = start - timedelta(seconds=args.pre_roll)
    window_end = end + timedelta(seconds=args.post_roll)
    expected = float(args.expected_sec) if args.expected_sec is not None else (end - start).total_seconds()

    room_dir = Path(args.rec_root) / args.path_prefix / args.room.lower()
    segs = select_segments(list_segments(room_dir), window_start, window_end)

    dest = Path(args.archive_root) / f"{start:%Y}" / f"{start:%m}" / args.room / args.session_id
    dest.mkdir(parents=True, exist_ok=True)
    master = dest / "master.mp4"
    concat_lossless(segs, master, window_start=window_start, window_end=window_end, trim=not args.no_trim)
    qc = audio_qc(master, expected)

    publish = dest / "lecture.mp4"
    encoder = make_publish_copy(master, publish, args.video_kbps)
    default_cache = os.environ.get("FV_WHISPER_CACHE") or ("/srv/fv/cache/whisper" if Path("/srv/fv").is_dir() else None)
    cache_dir = args.whisper_cache_dir or default_cache
    vtt = None if args.no_subtitles else write_subtitles(publish, dest, args.whisper_model, args.language, cache_dir=cache_dir)

    manifest = {
        "session_id": args.session_id,
        "room": args.room,
        "course": args.course,
        "faculty": args.faculty,
        "scheduled_start": start.isoformat(),
        "scheduled_end": end.isoformat(),
        "segments": [s.path.name for s in segs],
        "files": {"master": master.name, "publish": publish.name, "captions": vtt.name if vtt else None},
        "publish_encoder": encoder,
        "qc": dataclasses.asdict(qc) | {"ok": qc.ok},
        "processed_at": datetime.now().isoformat(timespec="seconds"),
    }
    (dest / "manifest.json").write_text(json.dumps(manifest, indent=2), encoding="utf-8")

    if args.rclone_remote:
        target = f"{args.rclone_remote.rstrip('/')}/{start:%Y}/{start:%m}/{args.room}/{args.session_id}"
        extra = ["--exclude", "master.mp4"] if args.offsite_publish_only else []
        run(["rclone", "copy", str(dest), target, *extra], timeout=6 * 3600)
    if not qc.ok:
        post_alert(args.webhook, f"{args.room} {args.course} ({args.session_id}): " + "; ".join(qc.flags))
    post_studio_ingest(args.studio_ingest_url, manifest, dest)
    return manifest


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    p.add_argument("--room", required=True)
    p.add_argument("--session-id", required=True)
    p.add_argument("--start", required=True, help="ISO-8601 capture/scheduled start")
    p.add_argument("--end", required=True, help="ISO-8601 capture/scheduled end")
    p.add_argument("--expected-sec", type=float, default=None, help="Expected class duration in seconds for SHORT QC check")
    p.add_argument("--course", default="")
    p.add_argument("--faculty", default="")
    p.add_argument("--rec-root", default="/srv/fv/recordings", help="MediaMTX recordPath root")
    p.add_argument("--path-prefix", default="fv", help="MediaMTX path prefix (fv/rm101)")
    p.add_argument("--archive-root", default="/srv/fv/archive")
    p.add_argument("--pre-roll", type=int, default=60)
    p.add_argument("--post-roll", type=int, default=300)
    p.add_argument("--no-trim", action="store_true", help="Do not trim shared boundary segments to exact session window")
    p.add_argument("--video-kbps", type=int, default=1200, help="publish copy bitrate; 1200 suits slides plus presenter at 1080p")
    p.add_argument("--whisper-model", default="large-v3-turbo")
    p.add_argument("--whisper-cache-dir", default=None, help="Writable directory for Whisper model cache")
    p.add_argument("--language", default=None, help="'en', 'hi' or leave empty for auto-detect")
    p.add_argument("--no-subtitles", action="store_true")
    p.add_argument("--rclone-remote", default=None, help="e.g. r2:fv-lectures")
    p.add_argument("--offsite-publish-only", action="store_true", help="keep the large master on campus only")
    p.add_argument("--webhook", default=None)
    p.add_argument("--studio-ingest-url", default=None, help="Optional Classroom Studio ingest API endpoint")
    return p


def main(argv: Optional[Sequence[str]] = None) -> int:
    args = build_parser().parse_args(argv)
    try:
        manifest = process(args)
    except WorkerError as e:
        post_alert(args.webhook, f"{args.room} {args.session_id}: post-processing failed: {e}")
        print(f"ERROR {e}", file=sys.stderr)
        return 2
    print(json.dumps({"session": manifest["session_id"], "qc_ok": manifest["qc"]["ok"], "flags": manifest["qc"]["flags"]}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
