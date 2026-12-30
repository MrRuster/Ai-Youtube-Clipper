<div align="center">

<img src="public/logo.png" width="78" alt="ClipDive logo" />

# ClipDive

**Find the best moments in hours of footage. Turn them into clips in minutes.**

[![Windows releases](https://img.shields.io/badge/Windows_Releases-B7F34A?style=for-the-badge&logo=github&logoColor=101110)](https://github.com/MrRuster/ClipDive/releases)
![Version 0.7.0](https://img.shields.io/badge/version-0.7.0-B7F34A?style=for-the-badge&labelColor=171819)
[![MIT License](https://img.shields.io/badge/license-MIT-B7F34A?style=for-the-badge&labelColor=171819)](LICENSE)

[Clips](#clips) · [Custom Clips](#custom-clips) · [Studio](#studio) · [Transcript](#transcript) · [Storage](#storage) · [Settings](#settings) · [Requirements](#requirements)

</div>

## Why ClipDive?

ClipDive helps you find highlights from a multi-hour stream in a fraction of the time it takes to watch it back. Go straight from a YouTube replay or a recording on your PC to a shortlist of moments worth sharing.

**Free on Windows. No account, subscription, or watermark.**

## Start

Bring in a YouTube video, a finished livestream, or a local audio or video file. ClipDive gives you suggested clips and a searchable transcript in English, Hindi, or Hinglish.

![ClipDive Start screen with a completed recording and links to clips and transcript](assets/screenshots/start.png)

## Clips

Preview the strongest moments, trim each cut, and mark your favorites as reviewed. **Find More Clips** surfaces additional highlights from the same recording.

![Suggested clip with a waveform, playback controls and export formats](assets/screenshots/clips.png)

## Custom Clips

Turn your own timestamps into a collection of clips. Import a whole list from a text file or fine-tune one moment at a time.

![Custom timestamps and an editable clip selection](assets/screenshots/custom-clips.png)

## Studio

See exactly where your captions land. Edit individual words and timing, match the text to your style, and preview the result in widescreen, vertical, or square format.

![Studio with a vertical preview, editable captions and text styling](assets/screenshots/studio.png)

## Transcript

Find a line by phrase or timestamp and jump straight to that moment. Save the full transcript as text or export timed subtitles.

![Transcript search results with playable timestamps](assets/screenshots/transcript.png)

## Storage

Pick up where you left off. Reopen a saved session with its clips and transcript ready, and see how much space each recording uses.

![Saved sessions and local disk usage](assets/screenshots/storage.png)

## Settings

Choose Lime or Dark Mode, switch between top and side navigation, and check for updates. Recent activity and diagnostics are in the same place.

![ClipDive appearance, navigation, updates and diagnostics](assets/screenshots/settings.png)

## Requirements

| Feature | What you need |
| --- | --- |
| Installation | Windows 10 (build 19041 or newer) or Windows 11, 64-bit, with WebView2 |
| AI highlights | NVIDIA CUDA GPU. Allow about 5.5 GiB of free video memory for the main model or 3.75 GiB for the compact model. |
| GPU transcription | Compatible CUDA libraries on NVIDIA, or a supported AMD speech backend |
| Speaker identification | NVIDIA GPU with a compatible driver or a configured DirectML provider. |
| Video export | NVIDIA NVENC or AMD AMF hardware encoding |

**Windows setup** needs internet access. On NVIDIA systems it prepares the media tools, speech models, speaker recognition and both Gemma models during installation. Allow at least 20 GB of free space for a fresh setup, plus room for recordings. Online imports and remote video exports still need internet access.

**Building on Windows** requires the Windows SDK, Node.js, Rust and the Visual Studio C++ build tools. Use `npm run tauri -- dev` for development. For local testing with Windows Developer Mode enabled, run `npm run setup:local`. For distribution, use `npm run setup:signed -- -Thumbprint <certificate-thumbprint>` with a trusted code-signing certificate. The local installer does not change Windows security settings.

## License

ClipDive is licensed under the [MIT License](LICENSE).

<details>
<summary><b>Third-party credits and model licenses</b></summary>

### Third-Party Credits & Models
ClipDive relies on the following open-source tools, models, and fonts (each remains governed by its own license):

- **Gemma 4 (`gemma-4-E4B-it` / `gemma-4-E2B-it`)** — Base models by **Google** (`google/gemma-4-E4B-it`, `google/gemma-4-E2B-it`), GGUF quantizations by **Unsloth** ([`unsloth`](https://huggingface.co/unsloth)) — [Apache License 2.0](https://www.apache.org/licenses/LICENSE-2.0) (downloaded on demand, unmodified).
- **WeSpeaker ResNet34 ONNX (`wespeaker_en_voxceleb_resnet34_LM.onnx`)** — Pretrained speaker-embedding weights by **WeSpeaker** ([`wenet-e2e/wespeaker`](https://github.com/wenet-e2e/wespeaker)), converted and packaged in ONNX format by **`k2-fsa/sherpa-onnx`** ([`k2-fsa/sherpa-onnx`](https://github.com/k2-fsa/sherpa-onnx)) — weights under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/), code/packaging under [Apache License 2.0](https://www.apache.org/licenses/LICENSE-2.0) (unmodified; upstream authors do not endorse or sponsor this software).
- **Whisper & `faster-whisper`** — Speech recognition models by **OpenAI** and CTranslate2 conversions by [Mobius Labs (Turbo)](https://huggingface.co/mobiuslabsgmbh/faster-whisper-large-v3-turbo) and **Systran** ([`SYSTRAN/faster-whisper`](https://github.com/SYSTRAN/faster-whisper)) — MIT License.
- **`llama.cpp`** — Official runtime by [`ggml-org/llama.cpp`](https://github.com/ggml-org/llama.cpp) — MIT License.
- **FFmpeg & FFprobe** — Media builds by [`BtbN/FFmpeg-Builds`](https://github.com/BtbN/FFmpeg-Builds) / [`ffmpeg.org`](https://ffmpeg.org) — LGPL v2.1+.
- **`yt-dlp`** — [`yt-dlp/yt-dlp`](https://github.com/yt-dlp/yt-dlp) — source under the Unlicense. The Windows executable includes GPLv3+ components. [License details](https://github.com/yt-dlp/yt-dlp#license)
- **Inter Font** — Copyright 2020 The Inter Project Authors ([`rsms/inter`](https://github.com/rsms/inter)) — SIL Open Font License 1.1.

Full dependency attributions and license texts (including the complete SIL Open Font License 1.1 text for Inter) are in [`THIRD_PARTY_NOTICES.txt`](THIRD_PARTY_NOTICES.txt).

</details>
