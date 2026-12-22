<div align="center">

# <img src="public/logo.png" width="40" align="absmiddle" alt="AI YouTube Cliper" /> AI YouTube Cliper

**Local-first, GPU-accelerated desktop studio for turning YouTube VODs, livestreams, and local recordings into ready-to-post clips on Windows.**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Platform: Windows](https://img.shields.io/badge/Platform-Windows%2010%2F11-0078D4.svg)](#prerequisites)
[![GPU: NVENC / AMF / CUDA](https://img.shields.io/badge/GPU-NVENC%20%2F%20AMF%20%2F%20CUDA-76B900.svg)](#prerequisites)
[![Local-First](https://img.shields.io/badge/Privacy-Local--First-10B981.svg)](#why-local-first)

</div>

Built with **Tauri v2 + Rust + React + Python**, **AI YouTube Cliper** ingests YouTube streams/VODs and local audio or video files (including 50+ GB recordings), generates streaming **English**, **Hinglish**, and **Hindi** transcripts, isolates streamer microphone commentary from in-game NPCs and cutscenes, selects shareable highlight clips using a **local GPU LLM (`Gemma 4 E4B` via portable CUDA `llama.cpp`)** driven by a standalone editorial rulebook, lets you trim clips with presets or custom durations, and exports GPU-encoded videos (`16:9`, `9:16`, `9:16 with Cam` with custom webcam crop, and `1:1`).

Designed from the ground up to stay within **<= 7 GB VRAM** and bounded host RAM by running GPU stages sequentially and unloading models cleanly between stages—with **no Ollama, no Hugging Face login, and no cloud API keys required**.

---

## Preview

![AI YouTube Cliper — Start Tab](assets/screenshots/start.png)

*Start tab: ingest YouTube URLs or local audio/video, pick your Whisper model and transcription language, and monitor live progress.*

---

## Why Local-First?

| Feature | AI YouTube Cliper (Local) | Typical Cloud Clippers |
| :--- | :--- | :--- |
| **Price** | Free & open source ([MIT](LICENSE)) | Monthly subscriptions or minute caps |
| **Privacy / Data** | 100% local on your Windows PC | Media uploaded to third-party servers |
| **Watermarks** | None | Often applied on free or starter tiers |
| **Webcam Crop** | Free-form 4-corner/4-edge crop & split-canvas (`9:16 with Cam`) | Fixed templates or limited framing |
| **Hinglish / Hindi** | Dedicated **English**, **Hinglish** (Roman), and **Hindi** modes + `Ignore Other Language` filter | Often English-only or prone to translation drift |
| **Highlight Selection** | Self-contained local GPU LLM (`Gemma 4 E4B` Q4_K_M, no Ollama/login) guided by editable rulebook | Black-box cloud scoring or rigid word heuristics |
| **GPU Acceleration** | Local CUDA/DirectML Whisper + `h264_nvenc` / `h264_amf` export | Shared cloud queues |

---

## Key Capabilities

### 1. Streaming Transcription & English / Hinglish / Hindi Support
- **Sequential Whisper GPU Pipeline** (`workers/transcribe_worker.py`): Streams word- and segment-level timestamps in real time via `faster-whisper` (`CTranslate2`) across `large-v3-turbo` (default, ~6 GB VRAM), `large-v3` (~7 GB VRAM), and `small` (~2 GB VRAM), with fallbacks for `whisper-cli`, `optimum.onnxruntime`, and PyTorch Whisper.
- **English, Hinglish & Hindi Modes + `Ignore Other Language`**: Uses dedicated prompts—Roman-script Hinglish prompt + Devanagari-to-Roman transliteration in **Hinglish** mode, Hindi prompt in **Hindi** mode, and Whisper translation in **English** mode (on supported models). Toggle **`Ignore Other Language`** in **Start** or **Transcript** to split mixed-language segments and non-destructively filter both the transcript and auto clips.
- **Cancellable Execution**: Stop active downloads, acoustic analysis, transcription, or LLM clip selection at any time with immediate process-tree termination and GPU memory cleanup.

### 2. Streamer Voice Isolation & Acoustic Peak Detection
- **Chunked Acoustic Peak Analysis** (`workers/peak_analyzer.py`, `src-tauri/src/core/audio_dsp.rs`): Computes stereo mid/side energy and speech-band FFT features on CUDA/ROCm, DirectML, or CPU within a strict **<= 512 MB RAM** ceiling.
- **ONNX Speaker Diarizer** (`workers/speaker_diarizer.py`): Runs after Whisper unloads (**< 0.4 GB VRAM**, no Hugging Face token required) using a ~25 MB WeSpeaker ResNet34 ONNX model (`wespeaker_en_voxceleb_resnet34_LM.onnx`) combined with stereo Mono-Center L/R correlation. Persists channel voiceprints in `library/voiceprints/<channel_id>.json` to filter out in-game NPC dialogue and cutscenes.

### 3. Local GPU LLM Highlight Selection, Trimming & GPU Export
- **LLM-Only Auto Clip Selection** (`workers/clip_evaluator.py`, `workers/clip_selection_rules.md`): After transcription and speaker tagging finish, a portable official **`ggml-org/llama.cpp` Windows CUDA 12.4** runtime (`llama-server.exe`, auto-downloaded on first use, multi-arch CPU safe) runs **`unsloth/gemma-4-E4B-it-GGUF` (`Q4_K_M`, ~3.2 GB VRAM, ungated)**—with automatic `Gemma 4 E2B` fallback on smaller GPUs—strictly on the GPU with zero Ollama and zero CPU/RAM spill. Analyzes **transcript text only** (no audio/peak hints) in a 2-pass review (summary-first JSON schema + final editor audit) governed by the editable, creator-agnostic rulebook `workers/clip_selection_rules.md`.
- **`AI Relook` & LLM `Find More Clips`**: Click **`AI Relook`** in **Clips** to re-run Gemma 4 across the loaded session's transcript without re-transcribing. Click **`Find More Clips`** to run the LLM on remaining moments while excluding existing clip ranges.
- **Non-Destructive Preset & Custom Trimming** (`src/components/ClipCard.tsx`): Adjust `Start Trim` and `End Trim` across full media bounds using quick preset buttons (`-30s`, `-10s`, `-5s`, `+5s`, `+10s`, `+30s`) or a custom time input (e.g. `15` or `1:30`) with `-` / `+` apply buttons and one-click `Reset`.
- **GPU-Only Hardware Export & Caption Studio** (`src-tauri/src/core/clip_exporter.rs`, `src/components/WebcamCropModal.tsx`, `src/components/CaptionPreviewModal.tsx`): Semaphore-bounded parallel FFmpeg hardware encoding (`h264_nvenc` / `h264_amf`) in `16:9`, `9:16`, `9:16 with Cam`, and `1:1`. Includes a free-form 4-corner/4-edge webcam crop selector with split-canvas height control (`yuv420p`, even dimensions, zero stretching) and an interactive caption preview/styling modal (editable cues, font size, bold, colors, background box, and vertical position).

### 4. Large File Support, Portable Library & Auto Tool Setup
- **Fast Native Audio Download & 50+ GB Local Video Extraction** (`src-tauri/src/core/downloader.rs`, `src-tauri/src/media_server.rs`): Uses single-pass native `yt-dlp` (`--http-chunk-size 10M`, `--write-info-json`, automatic HTTP retry fallback) with live speed/ETA telemetry. Local video files of any size (including 50+ GB recordings) use bounded prefix+tail SHA-256 hashing (`library.rs`) and fast FFmpeg stream-copy audio extraction (`-c:a copy` when compatible, full-speed MP3 fallback). Serves cached audio (`/audio`) with byte-range seeking and cached YouTube thumbnails (`/thumb?id=...`).
- **Portable Session Library** (`src-tauri/src/core/library.rs`): Saves sessions under `library/<session_folder>/` (`meta.json`, `transcript.json`, `clips.json`, `custom_clips.json`, `thumbnail.jpg`, `audio.*`) so duplicate URLs or files reload instantly.
- **Silent Automatic External Tool & Python CUDA Setup** (`src-tauri/src/core/bin_manager.rs`): Checks `<install_dir>/bin/` (falling back to `app_data_dir()/bin/` if needed) and `PATH` for `ffmpeg.exe`, `ffprobe.exe`, and `yt-dlp.exe`, downloading missing tools automatically with atomic `.part` verification. On multi-Python Windows systems, scores all discovered Python 3 interpreters and automatically selects the CUDA-capable runtime with the required ML packages.
- **Dual Themes & Layouts**: Switch between **Vibe Mode** (aurora glass) and **Dark Mode** (`#09090B`), and between **Top Bar** and fixed **Left Corner List** layouts, styled with self-hosted static `Inter` fonts (`public/fonts/Inter-*.ttf`).

---

## Tabs

| Tab | Purpose |
| :--- | :--- |
| **Start** | URL / drag-and-drop / file ingestion (`+` Upload Audio or Video), model, language & `Ignore Other Language` selector, live progress telemetry. |
| **Clips** | Carousel of LLM-selected clips (`Score X/10`) with selection, review badges, **`AI Relook`**, LLM **`Find More Clips`**, language `Reprocess Audio`, preset/custom trimming, Caption toggle + live preview studio, and `Clip It` export. |
| **Custom Clips** | Per-session manual clip studio (`custom_clips.json`) with timestamp parser, `.txt` import, and full `ClipCard` parity. |
| **Transcript** | Interactive & plain-text transcript viewer with `Ignore Other Language` toggle, click-to-seek audio, search, and `.txt` / `.srt` export. |
| **Storage** | Disk usage breakdown, `Reveal Folder`, cached YouTube thumbnails, and session `Load` / `Unload` / `Delete`. |
| **Settings** | Theme & layout toggles, thumbnail toggle, `Update App` (`MrRuster/Ai-Youtube-Clipper` releases + `yt-dlp`), `Verify Engine`, `Copy Diagnostics`, live CMD log feed, and detected issues. |

Global shortcuts (when not typing in an input):
- `Space` — Play / pause loaded audio
- `Left` / `Right` — Navigate clips in carousel views

---

## Prerequisites

- **OS**: Windows 10 / 11 (x64) with Microsoft Edge WebView2 Runtime
- **GPU**: <= 7 GB VRAM budget (NVIDIA CUDA recommended for `float16` Whisper + `h264_nvenc`; AMD DirectML / `h264_amf` and CPU `int8` fallbacks supported for transcription/analysis)
- **Runtimes & Toolchains**:
  - **Node.js 20+**
  - **Rust** toolchain (2024 edition)
  - **Python 3.11+** with packages from [`requirements.txt`](requirements.txt)
- **External CLI Tools** (`ffmpeg.exe`, `ffprobe.exe`, `yt-dlp.exe`): Auto-downloaded silently into portable `bin/` on app launch if not already on `PATH`.

---

## Getting Started (Development)

### 1. Install Dependencies
```powershell
npm install
pip install -r requirements.txt
```
> **GPU tip:** For NVIDIA CUDA acceleration in `peak_analyzer.py` / fallback Whisper paths, install PyTorch with CUDA enabled (e.g., `pip install torch --index-url https://download.pytorch.org/whl/cu124`) and optionally `onnxruntime-gpu`.

### 2. Run in Dev Mode
Double-click **`launch.bat`** in the repository root, or run from PowerShell:
```powershell
npm run tauri dev
```

---

## Verification & Production Build

- **Frontend typecheck & bundle**:
  ```powershell
  npm run build
  ```
- **Rust unit tests**:
  ```powershell
  cargo test --manifest-path src-tauri\Cargo.toml
  ```
- **Python syntax check**:
  ```powershell
  python -m py_compile workers\transcribe_worker.py workers\peak_analyzer.py workers\speaker_diarizer.py workers\clip_evaluator.py
  ```
- **Production Windows NSIS installer (`.exe`)**:
  Bundling is enabled (`"bundle": { "active": true, "targets": ["nsis"] }` in `src-tauri/tauri.conf.json`). Build the setup `.exe` with:
  ```powershell
  npm run tauri build
  ```
  Output: `src-tauri\target\release\bundle\nsis\AI YouTube Clipper_<version>_x64-setup.exe`

---

## Architecture Overview

- `src-tauri/src/` — Rust Tauri v2 backend (`lib.rs`, `models.rs`, `logger.rs`, `media_server.rs`, and `core/`: `downloader.rs`, `bin_manager.rs`, `whisper_worker.rs`, `audio_dsp.rs`, `clip_scorer.rs`, `clip_exporter.rs`, `exporter.rs`, `library.rs`)
- `src/` — React + TypeScript + Tailwind CSS + Framer Motion UI (`App.tsx`, `types.ts`, `components/`, `hooks/`, `utils/`)
- `workers/` — Python GPU/ONNX/LLM workers & rulebook (`transcribe_worker.py`, `peak_analyzer.py`, `speaker_diarizer.py`, `clip_evaluator.py`, `clip_selection_rules.md`)

---

## Credits & Open-Source Attributions

- **License**: **AI YouTube Cliper** is licensed under the **MIT License** — see [`LICENSE`](LICENSE).
- **Highlight Selection Runtime & Models**: Uses official portable **`ggml-org/llama.cpp`** CUDA 12.4 binaries (MIT License, auto-downloaded on demand) with ungated **`unsloth/gemma-4-E4B-it-GGUF`** / **`unsloth/gemma-4-E2B-it-GGUF`** weights (Apache-2.0, downloaded on demand).
- **WeSpeaker ResNet34 ONNX (`wespeaker_en_voxceleb_resnet34_LM.onnx`)**: Speaker embedding model created by **WeSpeaker** (`wenet-e2e/wespeaker`) and packaged in ONNX format by **`k2-fsa/sherpa-onnx`** (`https://github.com/k2-fsa/sherpa-onnx`). Pretrained weights are downloaded on demand and used unmodified under **CC BY 4.0** (`https://creativecommons.org/licenses/by/4.0/`) and **Apache-2.0** (`https://www.apache.org/licenses/LICENSE-2.0`). Upstream authors do not endorse or sponsor this project.
- **Full Third-Party Notices**: All Rust crates, npm packages, Python libraries, external CLI tools (`FFmpeg` / `FFprobe`, `yt-dlp`), Whisper models, and the `Inter` typeface are documented in [`THIRD_PARTY_NOTICES.txt`](THIRD_PARTY_NOTICES.txt).
