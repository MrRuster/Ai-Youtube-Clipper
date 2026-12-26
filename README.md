<div align="center">

# <img src="public/logo.png" width="40" align="absmiddle" alt="AI YouTube Clipper" /> AI YouTube Clipper

**Turn YouTube streams, VODs, and local videos into ready-to-post short clips — right on your Windows PC.**

[![License: All Rights Reserved](https://img.shields.io/badge/License-All%20Rights%20Reserved-red.svg)](LICENSE)
[![Platform: Windows](https://img.shields.io/badge/Platform-Windows%2010%2F11-0078D4.svg)](#requirements)
[![Privacy: 100% Local](https://img.shields.io/badge/Privacy-100%25%20Local-10B981.svg)](#features)

</div>

**AI YouTube Clipper** is a Windows desktop studio designed for creators who want to turn long videos and livestreams into shareable YouTube Shorts, Instagram Reels, and square clips without uploading footage to the cloud, adding watermarks, or paying monthly subscriptions.

---

## Preview

![AI YouTube Clipper — Start Tab](assets/screenshots/start.png)

---

## Features

- **YouTube & Local Media Support**: Paste a YouTube link or drop any audio/video file (including large 50+ GB recordings) to get started right away.
- **English, Hinglish & Hindi Transcription**: Choose your language before processing, with **`Ignore Other Languages`** enabled by default so unwanted background dialogue is filtered out of both your transcript and clip suggestions.
- **Smart Clip Discovery**: Automatically finds standout, share-worthy moments from your transcript and displays them as a clean card carousel.
  - **`AI Relook`**: Re-scan the loaded session to pick fresh highlights without re-transcribing.
  - **`Find More Clips`**: Discover additional distinct moments from the rest of the video.
- **Visual Audio Waveform Trimmer**: Zoomed-in black-and-white audio waveform editor right on every clip card.
  - Drag the left or right handles to fine-tune the exact start and end cut points.
  - Drag the darker outer areas to pan forward or back along the timeline without disturbing your trimmed clip.
  - Click the darker outer area to reset the playhead cleanly to the start of your trimmed selection.
  - Use **`-`** / **`+`** or your mouse wheel to zoom in and out.
  - Audio playback and the preview scrubber always stay strictly inside your trimmed range.
- **Aspect Ratios & Webcam Overlay**:
  - Pick **`16:9`**, **`9:16`**, or **`1:1`** on the left side.
  - Toggle **`Cam`** right beside **`Caption`** on **`9:16`** and **`1:1`** clips:
    - **`9:16` with Cam**: Places your cropped facecam above your gameplay.
    - **`1:1` with Cam**: Keeps gameplay centered in a square frame with your cropped facecam in the bottom-left corner.
  - Drag and resize your webcam box freely on a live preview screenshot before exporting.
- **Caption Studio**:
  - Automatically pulls in the exact words matching your trimmed clip range — including any extra audio you expanded into on the waveform trimmer.
  - Defaults to clean 2-word chunks with a live preview matched to your chosen aspect ratio.
  - Drag cues up or down using the grip handle to reorder them.
  - Edit cue **Start** and **End** timestamps freely — updating a cue's end time automatically snaps the next cue's start time to match.
  - Click **`+`** on any cue to insert a new cue right below it without interrupting playback.
  - Split or delete cues, customize font size, bold (**`B`**), position, colors, outline thickness, shadow, and background box, and toggle safe-area guides.
- **Remembers Your Preferences**: Your last-used aspect ratio, **`Cam`** toggle, **`Caption`** toggle, and Caption Studio styling are automatically saved for future clips and app restarts.
- **Custom Clips Studio**: Paste timestamps or import a `.txt` list to create and export manual clips alongside auto-selected highlights.
- **Built-in Session Library**: Previously processed videos and streams are saved locally so you can reload, review, manage storage, or delete sessions anytime.
- **Themes & Layouts**: Switch between **Vibe Mode** and **Dark Mode**, and between a **Top Bar** or **Left Sidebar** layout.
- **One-Click Updates**: Check for new app releases directly from **Settings**.

---

## How to Use

1. **Install & Launch**: Download the latest Windows installer from **Releases**, run setup, and open **AI YouTube Clipper**.
2. **Add a Video or Stream**:
   - Paste a YouTube link into the bar on the **Start** tab, **or**
   - Click **`+`** (or drag and drop) to pick a local video or audio file.
3. **Choose Your Language**: Select **English**, **Hinglish**, or **Hindi** (`Ignore Other Languages` is on by default) and click **Start**.
4. **Review & Trim Clips**:
   - Open the **Clips** tab to browse suggested highlights (use **Left** / **Right** arrow keys or the side buttons).
   - Press **Play** (or `Space`) to audition the clip.
   - Drag the white edges on the audio waveform to adjust where the clip starts and ends.
5. **Set Format, Cam & Captions**:
   - Choose **`16:9`**, **`9:16`**, or **`1:1`**.
   - Toggle **`Cam`** ON (for `9:16` or `1:1`) to include your webcam crop.
   - Toggle **`Caption`** ON to review and style captions before exporting.
6. **Export**: Click **`Clip It`**, adjust your webcam crop and/or captions if enabled, and save your finished clip.

---

## Tabs at a Glance

| Tab | What You Can Do |
| :--- | :--- |
| **Start** | Paste a YouTube link or upload a local file, pick language settings, and start processing. |
| **Clips** | Browse, preview, trim, delete, re-analyze (`AI Relook` / `Find More Clips`), and export clips. |
| **Custom Clips** | Add manual clips from timestamps or a `.txt` file using the same trimmer, webcam, and caption tools. |
| **Transcript** | Search, read, copy, click lines to play audio, toggle `Ignore Other Languages`, and export `.txt` or `.srt`. |
| **Storage** | View saved sessions, reload them instantly, open the library folder, or delete unused files. |
| **Settings** | Switch themes and layout, toggle thumbnails, check for app updates, and view or copy diagnostics. |

### Keyboard Shortcuts
- **`Space`** — Play / pause audio
- **`Left` / `Right`** — Move to the previous / next clip

---

## Requirements

- **OS**: Windows 10 or Windows 11 (64-bit)
- **GPU**: Dedicated GPU recommended for fast transcription and video export
- **Privacy**: Everything runs locally on your computer — no account login, API keys, or cloud uploads required.

---

## License & Credits

**Copyright © 2026 Mr Rust. All Rights Reserved.**

See [`LICENSE`](LICENSE) for full copyright terms.

AI YouTube Clipper uses third-party open-source libraries, tools, models, and fonts — all required legal attributions and license texts are listed in [`THIRD_PARTY_NOTICES.txt`](THIRD_PARTY_NOTICES.txt).
