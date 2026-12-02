# Future Varsity Education Group — Classroom Recording Implementation Specification (v02)

**Status:** Field-Hardened Single Source of Truth (2 December 2026)  
**Supersedes:** Setup Manual v2.0 (28 Nov 2026) and Draft Spec v01 (2 Dec 2026)  
**Companion Codebase:** `future-varsity-live` (`FV Capture v1.1`)  
**Companion BOM:** [`fv-hardware-quote-sheet_v02.xlsx`](./fv-hardware-quote-sheet_v02.xlsx)

---

## 1. Executive Summary & Strategic Rollout

Each classroom operates as a self-contained mini broadcast desk built around a **Blackmagic Design ATEM Mini Pro (`₹29,000`)** and a **Hollyland Lark M2S wireless lavalier kit (`₹20,000`)**. Every class is recorded simultaneously in **two independent places**:
1. **In-room copy:** `1 TB Samsung T7 USB-C SSD` plugged permanently into the ATEM inside a locked podium tray.
2. **Campus server copy:** Real-time RTMP stream over isolated `VLAN 40` (`192.168.40.0/24`) into **MediaMTX** (`1 s` crash-safe `fMP4` segments) on `4 × 8 TB RAID-6`.

Within seconds of a class ending, `FV Capture` queues a sequential GPU job on the server (`RTX 5060 Ti 16 GB`) that losslessly trims and joins the lecture, checks audio loudness/silence/clipping (`ebur128`), normalises audio to `-16 LUFS`, encodes an H.265 publish copy (`lecture.mp4`), generates `captions.vtt` (`faster-whisper`), uploads the publish copy to Cloudflare R2 (`rclone`), alerts Operations on any audio fault, and notifies the optional Classroom Studio portal (`POST /api/v1/capture/ingest`).

### Five-Room All-In Budget Summary (INR incl. GST)

| Tier | What It Delivers | 5 Rooms All-In (`₹`) |
| :--- | :--- | ---: |
| **Essential** | Smartboard, guest laptop & Fairlight-processed wireless voice in 5 rooms + redundant server (no cameras) | **5,81,998** |
| **Recommended** | Adds `20×` optical zoom PTZ (`Tenveo VHD20N`), `25 m` AOC fiber HDMI runs, `LAB3` overhead cam, Voice-Lift PA & `RM-204` UVC webcam bridge | **10,23,263** |
| **Premium Value *(Recommended)*** | Adds `20×` AI auto-tracking PTZ (`Tenveo NVMAX620A-N`) in all 5 rooms + RTX 5060 Ti 16 GB + `4 × 8 TB RAID-6` | **11,48,263** |
| **Premium** | Indian-stocked `CineTreak CT-PT20` `20×` AI PTZ + `64 GB` DDR5 + `6 × 8 TB RAID-6` | **13,28,736** |

> [!TIP]
> **Two-Week Single-Room Pilot First (`RM-204`):** Order **1 `RM-204` Premium Value Classroom Kit (`₹1,68,000`) + the Shared 25-Room Campus Server & Core Switch/UPS (`₹2,97,263`) = `₹4,65,263` total**. Run two weeks of real lectures against Section 6 acceptance criteria before ordering rooms 2–5. If AI tracking ever underperforms, the exact same camera runs in preset PTZ mode with zero wasted spend.

---

## 2. Key Engineering Fixes in `v02` (Over `v2.0` and Draft `v01`)

1. **No `RM-204` USB-C Conflict:** The ATEM Mini Pro has **one** USB-C port (either SSD recording *or* UVC webcam, never both). `v02` keeps the `1 TB Samsung T7 SSD` permanently on ATEM `USB-C` in every room and adds a **`1×2` Powered HDMI Splitter + USB 3.0 UVC Capture Dongle (`₹9,500`)** on `ATEM HDMI OUT` in `RM-204` to feed Zoom/Meet/LiveKit simultaneously.
2. **No Long Copper HDMI Dropouts on ATEM Inputs 3 & 4:** Podium-to-rear-wall conduit paths in 60–120 seat halls are `18 m–30 m`, and ATEM Inputs `2–4` drop passive copper HDMI past `~7 m`. `v02` budgets **`25 m` Active Optical Fiber HDMI 2.0 (`AOC`) cables (`6` runs across 5 rooms)** — directional `Source` at camera, `Display` at ATEM. *(For runs >30 m, use RG6 3G-SDI coax + Blackmagic Micro Converter SDI-to-HDMI 3G.)*
3. **Verify Physical Smartboard `HDMI OUT` Before Ordering:** Confirm in writing (and inspect the rear I/O plate of `RM-204` / `RM-101` panels) that your Interactive Flat Panels have an active **`HDMI OUT`** port mirroring the internal Android whiteboard + OPS PC.
4. **Block-B PoE+ Switch & Dual-NIC Server Included:** Adds the `TP-Link TL-SG2210MP` Managed PoE+ switch + UPS in Block-B (`B201` exceeds 100 m copper Cat6 from Main Block) and a 2nd PCIe Gigabit NIC on the server (`NIC 1` = `VLAN 40` `192.168.40.10`, `NIC 2` = Campus LAN).
5. **Sequential GPU Queue + Overtime & Webhook Fixes in `FV Capture v1.1`:** Prevents `CUDA OOM` when 5–25 classes end at the same bell, preserves full overtime video windows, losslessly trims back-to-back boundary segments, forwards `--webhook` alerts, resets each room to `Board + PiP` at class start, and isolates ports (`:4200` Capture Wallboard vs `:4100` Studio Portal).

---

## 3. Classroom Wiring & ATEM Configuration

### 3.1 Per-Room Port Map (`ATEM Mini Pro`)

| ATEM Port | Connected Equipment | Notes |
| :--- | :--- | :--- |
| **HDMI IN 1** | Smartboard / OPS `HDMI OUT` (`2 m` certified HDMI 2.0) | Default Program input (`RM-101`, `RM-204`, `LAB3`, `B201`) |
| **HDMI IN 2** | Podium Guest Laptop HDMI lead + USB-C/Mac adapter ring | Default Program input in `RM-302` (Visiting Faculty BYOD room) |
| **HDMI IN 3** | Rear-wall `20×` PTZ Camera (`25 m` AOC Optical HDMI, `Display` end at ATEM) | Mounted at `2.1–2.4 m` height centred on board |
| **HDMI IN 4** | Spare (`LAB3`: Ceiling-drop Overhead Workbench Camera via `25 m` AOC HDMI) | `1080p25` (`1/50 s` shutter for 50 Hz flicker-free lighting) |
| **MIC 1 (3.5 mm)** | **Hollyland Lark M2S** camera receiver (`Mono` mix mode) | TX 1 = Teacher clip; TX 2 = Student Q&A / charged podium spare |
| **MIC 2 (3.5 mm)** | Off (`RM-204` only: Zoom/Meet laptop line-out for remote student questions) | Keep muted in non-hybrid rooms |
| **HDMI OUT** | `RM-302`: Projector · `RM-204`: `1×2` HDMI Splitter → Confidence Monitor + UVC Capture Dongle into Zoom PC · Other rooms: optional confidence screen | Set output to Program (or Multiview where confidence screen is used for operator) |
| **USB-C** | **Samsung T7 1 TB SSD** (`exFAT`) | **Never unplug for laptop webcam use** |
| **Ethernet** | `VLAN 40` wall jack (`192.168.40.21`–`.45`) | ATEM UDP `9910` control + outbound RTMP stream to `192.168.40.10:1935` |

### 3.2 Audio & Video Settings (ATEM Software Control)
* **Video standard:** `1080p25` (matches 50 Hz Indian mains lighting; camera shutter locked to `1/50 s`).
* **MIC 1 Fairlight DSP:** Input level `Mic`, High-Pass Filter `100 Hz`, Compressor `3:1`, Limiter `-3 dBFS`, Gain adjusted so normal speech peaks around `-12 dBFS`.
* **HDMI 1 & 2 Audio:** Set to `AFV` (Audio-Follow-Video) so slide video clips play audio only when on air.
* **DVE Picture-in-Picture (Upstream Key 1):** Source = `HDMI 3 (Camera)`, bottom-right corner, `25%` size. Save Startup State with `HDMI 1 (Board)` + `Key 1 On Air` (`HDMI 2` in `RM-302`).
* **Voice-Lift Rooms (`RM-204`, `B201`):** Split the Lark M2S receiver `3.5 mm` output **before** the wall PA amplifier's volume control so turning room speakers up/down never alters the recorded loudness.

---

## 4. Network & Firewall Plan (`VLAN 40` — `192.168.40.0/24`)

* `192.168.40.2` — Main Block PoE+ Switch (`TL-SG2218P`)
* `192.168.40.3` — Block-B PoE+ Switch (`TL-SG2210MP`, VLAN 40 trunk)
* `192.168.40.10` — Recording & AI Server (`NIC 1` on VLAN 40; `NIC 2` on Campus Staff/Student LAN)
* `192.168.40.21`–`.25` — ATEM Mini Pro switchers (`RM101`, `RM204`, `LAB3`, `RM302`, `B201`)
* `192.168.40.61`–`.66` — PTZ Cameras (`RM101`..`B201` + `LAB3` overhead `.66`)

**Server Ports:**
* `1935/tcp` — RTMP ingest from ATEMs (`VLAN 40` only)
* `123/udp` — Chrony NTP server for ATEMs & PTZ cameras (`VLAN 40` only)
* `8888/tcp` — Low-latency HLS live stream (Campus LAN / reverse proxy)
* `8889/tcp` + `8189/udp` — WebRTC live playback signaling & ICE media (Campus LAN / reverse proxy)
* `4200/tcp` — `FV Capture` Programme Office Wallboard & Override API (Staff LAN only)
* `4100/tcp` — Optional `Future Varsity Classroom Studio` Student/RBAC Portal

---

## 5. Server Storage, Retention & Compliance

* **OS + Hot Buffer:** `2 × 1 TB NVMe` (`RAID-1`). MediaMTX keeps raw `5 m` `fMP4` segments in `/srv/fv/recordings` for `14 days`.
* **Campus Archive:** `4 × 8 TB NAS HDD` (`RAID-6`, `16 TB` usable, survives any 2 disk failures). Lossless `master.mp4` kept `120 days`; normalised H.265 `lecture.mp4` + `captions.vtt` + `manifest.json` kept permanently and synced to private **Cloudflare R2** (`rclone copy --exclude master.mp4`).
* **DPDP Act & STQC Compliance:** Place classroom recording notices at room entrances and in admission terms; keep R2 buckets strictly private behind signed LMS/Studio links; obtain written vendor confirmation regarding STQC CCTV exemption for broadcast HDMI PTZ cameras before purchase.

---

## 6. First-Room (`RM-204`) Commissioning & Two-Week Pilot Pass Criteria

1. **Dual-Copy + Zoom Simultaneous Check:** Start a scheduled test slot in `RM-204` while a Zoom call is open via the UVC HDMI Capture Bridge. Verify `ATEM REC` lights red on the `1 TB SSD`, `/status` on `:4200` shows `recording: true` & `streaming: true`, and Zoom receives live video + audio simultaneously.
2. **AOC Cable & Flicker Check:** Verify `1080p25` rear-wall PTZ feed on `HDMI 3` runs 3 hours continuously with zero blackouts or 50 Hz tube-light banding.
3. **Post-Class Audio QC & Phone Alert Check:** Record a 2-minute test slot with the Lark transmitter muted; confirm `TOO_QUIET` arrives on the configured phone webhook within 60 seconds of stop.
4. **Overtime & Simultaneous Bell Queue Check:** Extend a test slot by `+10 min` from the `:4200` wallboard and verify `manifest.json` captures the full extended duration.
5. **Network Pull Resilience Check:** Unplug `VLAN 40` Ethernet from the ATEM for 60 seconds mid-slot; verify the `1 TB SSD` recording has zero dropped frames.
6. **Two-Week Pilot Gate (Before Ordering Rooms 2–5):** `100%` of timetabled sessions captured on at least one copy, `>=95%` Audio QC pass rate, `>=90%` teacher framing in spot checks, and GPU post-process queue empty before `07:00` daily.
