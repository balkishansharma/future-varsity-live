"""Tests for fv_postprocess. Unit tests run anywhere; end-to-end tests exercise real ffmpeg."""
from __future__ import annotations

import http.server
import json
import shutil
import subprocess
import sys
import threading
from datetime import datetime, timedelta
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import fv_postprocess as w  # noqa: E402

HAS_FFMPEG = shutil.which("ffmpeg") is not None and shutil.which("ffprobe") is not None


def test_parse_segment_name() -> None:
    assert w.parse_segment_name("2026-12-07_09-29-00-123456.mp4") == datetime(2026, 12, 7, 9, 29, 0, 123456)
    assert w.parse_segment_name("2026-12-07_09-29-00-5.mp4") == datetime(2026, 12, 7, 9, 29, 0, 500000)
    assert w.parse_segment_name("notes.txt") is None


def test_select_segments_overlap_and_order() -> None:
    base = datetime(2026, 12, 7, 9, 0)
    segs = [w.Segment(Path(f"{i}.mp4"), base + timedelta(minutes=10 * i), 600) for i in (3, 0, 1, 2, 9)]
    got = w.select_segments(segs, base + timedelta(minutes=15), base + timedelta(minutes=35))
    assert [s.path.name for s in got] == ["1.mp4", "2.mp4", "3.mp4"]


def test_parse_qc_output_takes_summary_values() -> None:
    stderr = (
        "[Parsed_ebur128_0] t: 1 M: -30 S: -30 I: -40.0 LUFS\n"
        "[Parsed_silencedetect_2] silence_end: 50 | silence_duration: 30.5\n"
        "[Parsed_silencedetect_2] silence_end: 90 | silence_duration: 20\n"
        "[Parsed_volumedetect_1] max_volume: -3.2 dB\n"
        "Summary:\n  Integrated loudness:\n    I:         -18.4 LUFS\n"
    )
    assert w.parse_qc_output(stderr) == (-18.4, -3.2, 50.5)


@pytest.mark.parametrize(
    "kwargs, expected_flag",
    [
        (dict(duration_s=3600, expected_s=3600, has_audio=True, lufs=-19, max_db=-4, silence_s=100), None),
        (dict(duration_s=1200, expected_s=3600, has_audio=True, lufs=-19, max_db=-4, silence_s=0), "SHORT"),
        (dict(duration_s=3600, expected_s=3600, has_audio=False, lufs=None, max_db=None, silence_s=0), "NO_AUDIO"),
        (dict(duration_s=3600, expected_s=3600, has_audio=True, lufs=-48, max_db=-30, silence_s=0), "TOO_QUIET"),
        (dict(duration_s=3600, expected_s=3600, has_audio=True, lufs=-20, max_db=-4, silence_s=2000), "MOSTLY_SILENT"),
        (dict(duration_s=3600, expected_s=3600, has_audio=True, lufs=-12, max_db=0.0, silence_s=0), "CLIPPING"),
    ],
)
def test_judge(kwargs: dict, expected_flag: str | None) -> None:
    r = w.judge(**kwargs)
    if expected_flag is None:
        assert r.ok, r.flags
    else:
        assert any(f.startswith(expected_flag) for f in r.flags), r.flags


def _make_segment(path: Path, seconds: int, tone: bool) -> None:
    audio = f"sine=frequency=220:duration={seconds}" if tone else f"anullsrc=r=48000:cl=mono:d={seconds}"
    subprocess.run(
        ["ffmpeg", "-hide_banner", "-loglevel", "error", "-y",
         "-f", "lavfi", "-i", f"testsrc2=size=640x360:rate=25:duration={seconds}",
         "-f", "lavfi", "-i", audio,
         "-c:v", "libx264", "-preset", "ultrafast", "-g", "25", "-c:a", "aac", "-shortest",
         "-movflags", "+frag_keyframe+empty_moov", str(path)],
        check=True,
    )


@pytest.mark.skipif(not HAS_FFMPEG, reason="ffmpeg not installed")
def test_end_to_end_good_silent_trim_and_webhooks(tmp_path: Path) -> None:
    rec = tmp_path / "rec" / "fv" / "rm101"
    rec.mkdir(parents=True)
    # Two 6-second segments of a good class starting 09:30:00, then a 20s shared boundary segment at 10:30:00
    _make_segment(rec / "2026-12-07_09-30-00-000000.mp4", 6, tone=True)
    _make_segment(rec / "2026-12-07_09-30-06-000000.mp4", 6, tone=True)
    _make_segment(rec / "2026-12-07_10-30-00-000000.mp4", 20, tone=False)
    archive = tmp_path / "archive"

    received_alerts: list[dict] = []
    received_ingests: list[dict] = []

    class Handler(http.server.BaseHTTPRequestHandler):
        def do_POST(self) -> None:  # noqa: N802
            n = int(self.headers.get("content-length", "0"))
            payload = json.loads(self.rfile.read(n).decode("utf-8"))
            if self.path == "/alert":
                received_alerts.append(payload)
            elif self.path == "/ingest":
                received_ingests.append(payload)
            self.send_response(200)
            self.end_headers()
            self.wfile.write(b'{"ok":true}')

        def log_message(self, *_args: object) -> None:
            pass

    srv = http.server.HTTPServer(("127.0.0.1", 0), Handler)
    port = srv.server_address[1]
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()

    try:
        def run_worker(start: str, end: str, sid: str, expected_sec: int) -> dict:
            rc = w.main([
                "--room", "RM101", "--session-id", sid, "--start", start, "--end", end,
                "--expected-sec", str(expected_sec),
                "--course", "MBA-601", "--faculty", "Dr. Rao",
                "--rec-root", str(tmp_path / "rec"), "--archive-root", str(archive),
                "--pre-roll", "0", "--post-roll", "0", "--no-subtitles", "--video-kbps", "300",
                "--webhook", f"http://127.0.0.1:{port}/alert",
                "--studio-ingest-url", f"http://127.0.0.1:{port}/ingest",
            ])
            assert rc == 0
            return json.loads((archive / "2026" / "12" / "RM101" / sid / "manifest.json").read_text())

        good = run_worker("2026-12-07T09:30:00", "2026-12-07T09:30:12", "RM101_20261207_0930", 12)
        assert good["segments"] == ["2026-12-07_09-30-00-000000.mp4", "2026-12-07_09-30-06-000000.mp4"]
        assert good["qc"]["ok"], good["qc"]["flags"]
        assert 11 <= good["qc"]["duration_s"] <= 13
        assert len(received_alerts) == 0
        assert len(received_ingests) == 1
        assert received_ingests[0]["session_id"] == "RM101_20261207_0930"

        # Request only [10:30:05, 10:30:13] (8s) out of the 20s silent segment -> verifies exact trimming + alert!
        silent = run_worker("2026-12-07T10:30:05", "2026-12-07T10:30:13", "RM101_20261207_1030", 8)
        assert not silent["qc"]["ok"]
        assert any(f.startswith("TOO_QUIET") for f in silent["qc"]["flags"])
        assert 6.5 <= silent["qc"]["duration_s"] <= 10.5
        assert len(received_alerts) == 1
        assert "TOO_QUIET" in received_alerts[0]["text"]
    finally:
        srv.shutdown()


@pytest.mark.skipif(not HAS_FFMPEG, reason="ffmpeg not installed")
def test_missing_recording_fails_cleanly(tmp_path: Path) -> None:
    rc = w.main([
        "--room", "RM204", "--session-id", "X", "--start", "2026-12-07T09:30:00", "--end", "2026-12-07T10:30:00",
        "--rec-root", str(tmp_path), "--archive-root", str(tmp_path / "a"), "--no-subtitles",
    ])
    assert rc == 2
