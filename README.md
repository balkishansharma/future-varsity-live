# Future Varsity — FV Capture (`future-varsity-live`)

**Timetable-driven classroom recording orchestrator, crash-safe MediaMTX ingest, sequential GPU post-processing queue, and automated post-class Audio QC for Blackmagic ATEM Mini Pro classrooms.**

> [!IMPORTANT]
> **Clean Architectural Separation:** This repository (`future-varsity-live`) runs **exclusively** the mission-critical classroom recording, dual-copy safety, audio quality-control, subtitle, and Cloudflare R2 archive pipeline. Student passes, 7-tier RBAC, View-Only Reading Room PDFs, and WhatsApp cover workflows live separately in [`future-varsity-classroom-studio`](https://github.com/balkishansharma/future-varsity-classroom-studio) and can never block or crash lecture capture.

---

## 1. Architecture at a Glance

| Component | Role |
| :--- | :--- |
| **Classroom Podium (`ATEM Mini Pro`)** | Mixes Smartboard (`HDMI 1`), Guest Laptop (`HDMI 2`), Rear-Wall 20× PTZ (`HDMI 3` via `25 m` AOC fiber HDMI), and `LAB3` Overhead (`HDMI 4`), applies hardware Fairlight mic preamp + 100 Hz HPF + 3:1 compressor + `-3 dBFS` limiter to the **Hollyland Lark M2S** wireless mic (`MIC 1`), records locally to a dedicated **1 TB Samsung T7 SSD** (`USB-C`), and streams RTMP over isolated `VLAN 40` to the campus server. |
| **`server/` (`MediaMTX v1.15.3`)** | Receives RTMP streams on `:1935`, writes crash-safe `fMP4` (`1 s` parts, `5 m` segments) to `/srv/fv/recordings/`, and serves live low-latency WebRTC (`:8889/tcp` + `:8189/udp`) and HLS (`:8888/tcp`). |
| **`orchestrator/` (TypeScript, Node 22+)** | Hot-reloads `/etc/fv-capture/timetable.csv`, arms each ATEM `60 s` before class (resetting Program to Board/Laptop + corner Camera PiP), stops `5 min` after class (or extended overtime), heals accidental mid-class stops using safe `_part2` SSD filenames, monitors SSD free minutes & USB-C disk presence, serves the Programme Office wallboard + override API on `:4200`, and feeds finished classes into a persistent sequential GPU queue. |
| **`worker/fv_postprocess.py` (Python 3.10+)** | Concatenates and losslessly trims segments to the exact `[captureStart, captureEnd]` session window, runs `ebur128` LUFS + `volumedetect` + `silencedetect` QC, encodes `-16 LUFS` H.265 `lecture.mp4` (`hevc_nvenc` on RTX 5060 Ti 16 GB), generates `captions.vtt` via `faster-whisper`, writes `manifest.json`, uploads publish copies to Cloudflare R2 via `rclone`, sends phone/chat webhook alerts on QC failure, and optionally notifies Classroom Studio (`POST /api/v1/capture/ingest`). |

---

## 2. Reliability Upgrades Over Initial Draft (`v01` → `v1.1` / Spec `v02`)

1. **Sequential Persistent GPU Queue (`orchestrator/src/queue.ts`):** When 5–25 classes finish together at the bell, post-processing runs sequentially (`maxConcurrentJobs: 1`, persisted to `/srv/fv/queue-pending.json`) after a `5 s` MediaMTX segment flush grace delay — preventing `CUDA out of memory` and consumer `hevc_nvenc` session-limit crashes.
2. **Overtime & Early-Stop Window Accuracy (`orchestrator/src/engine.ts`):** Tracks actual `captureStart`, `captureEnd` (including `+10/+30 min` overtime extensions), and adjusted `expectedDurationSec` so overtime minutes are never truncated and intentional early stops never fire false `SHORT` alerts.
3. **Guaranteed Phone Audio-QC Webhook Forwarding:** `alertWebhookUrl` from `config.json` is automatically passed as `--webhook` to `fv_postprocess.py` so `NO_AUDIO`, `TOO_QUIET`, `MOSTLY_SILENT`, and `CLIPPING` alerts always deliver.
4. **Exact Boundary Segment Trimming (`worker/fv_postprocess.py`):** Shared boundary segments on back-to-back classes are losslessly trimmed (`-c copy`) to the session window so adjacent professors never bleed into each other's recordings.
5. **Safe `_part2` Mid-Class Restart & Default `Board + PiP` Reset (`orchestrator/src/atem.ts`):** Mid-class self-heal writes `<SESSION_ID>_part2` rather than overwriting Part 1 on the SSD, and session start resets the switcher to `Board` (`Input 1`, or `Input 2` in `RM302`) + corner PiP.
6. **Hardened `systemd` Cache Paths & Port `4200` Separation:** `systemd/fv-orchestrator.service` sets `HF_HOME` and `FV_WHISPER_CACHE` inside `/srv/fv/cache` so `faster-whisper` works cleanly under `ProtectSystem=full`, and uses HTTP port `4200` so Classroom Studio (`:4100`) can co-exist on the same server without port conflicts.
7. **Field-Safe Hardware BOM (`docs/fv-hardware-quote-sheet_v02.xlsx`):** Fixes the `RM-204` single USB-C port conflict (adds `1×2` HDMI splitter + UVC capture bridge so USB-C stays dedicated to the 1 TB SSD), replaces passive 10 m copper HDMI with `25 m` Active Optical Fiber HDMI (`AOC`) for rear-wall cameras into ATEM Input 3/4, adds the 2nd PCIe GbE NIC for dual-LAN server isolation, and adds the Block-B `TL-SG2210MP` Managed PoE+ switch.

---

## 3. Quick Start & Verification (Ubuntu 24.04 LTS)

```bash
# 1. System packages
sudo apt-get update && sudo apt-get install -y \
  mdadm ffmpeg python3 python3-pip python3-pytest rclone chrony ufw docker.io docker-compose-v2 smartmontools

# 2. Build & verify TypeScript orchestrator (17 tests, strict tsc, 0 vulnerabilities)
cd orchestrator
npm ci
npm run typecheck
npm test
npm run build

# 3. Verify Python post-process worker + real FFmpeg E2E pipeline (11 tests)
cd ../worker
python3 -m pytest -v tests
```

## 4. Production Deployment on Campus Server (`192.168.40.10`)

```bash
sudo useradd --system --home /opt/fv-capture fvcapture
sudo mkdir -p /srv/fv/recordings /srv/fv/archive /srv/fv/cache /etc/fv-capture
sudo chown -R fvcapture: /srv/fv

sudo cp config/config.example.json /etc/fv-capture/config.json
sudo cp config/timetable.example.csv /etc/fv-capture/timetable.csv
# Edit /etc/fv-capture/config.json and server/mediamtx.yml:
# - Set matching publishPass in both files
# - Set overrideToken (openssl rand -hex 24) and alertWebhookUrl

cd server && sudo docker compose up -d
sudo cp ../systemd/fv-orchestrator.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now fv-orchestrator
journalctl -u fv-orchestrator -f
```

* **Programme Office Wallboard & 1-Click Overrides:** `http://192.168.40.10:4200/`
* **JSON Telemetry & Queue API:** `http://192.168.40.10:4200/status`
* **Full Hardware & Commissioning Spec:** [`docs/Classroom_Recording_Implementation_Spec_v02.md`](./docs/Classroom_Recording_Implementation_Spec_v02.md)
* **Live-Formula Hardware Quote Sheet:** [`docs/fv-hardware-quote-sheet_v02.xlsx`](./docs/fv-hardware-quote-sheet_v02.xlsx)
