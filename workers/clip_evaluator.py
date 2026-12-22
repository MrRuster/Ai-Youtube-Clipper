#!/usr/bin/env python3
"""
Highlight Clip Selector (Gemma 4 E4B Q4_K_M GGUF via portable official llama-server CUDA).

Self-contained for all Windows users:
- Requires NO Ollama, NO Hugging Face login/token (ungated community GGUF), NO C++ compiler.
- Auto-downloads the official ggml-org/llama.cpp Windows CUDA 12.4 portable runtime
  (multi-arch CPU dispatch — safe on Ryzen/Intel CPUs without AVX-512) once on first use.
- Launches a temporary local llama-server on an ephemeral loopback port strictly on GPU
  (--n-gpu-layers 99, no CPU/RAM spill, <= 7 GB VRAM budget) and terminates it cleanly on exit.
- Analyzes ONLY timestamped transcript text (zero audio/peak hints).
- Judges moments strictly by meaning, humor, complete sentences, and Shorts/Reels shareability.
"""

import os

os.environ["HF_HUB_DISABLE_TELEMETRY"] = "1"
os.environ["HF_HUB_DISABLE_PROGRESS_BARS"] = "1"

import argparse
import gc
import json
import re
import shutil
import socket
import subprocess
import sys
import time
import urllib.request
import zipfile
from typing import Any

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", line_buffering=True)
if hasattr(sys.stderr, "reconfigure"):
    sys.stderr.reconfigure(encoding="utf-8", line_buffering=True)

PRIMARY_REPO_ID = "unsloth/gemma-4-E4B-it-GGUF"
PRIMARY_FILENAME = "gemma-4-E4B-it-Q4_K_M.gguf"
PRIMARY_MIN_FREE_VRAM_BYTES = int(5.2 * (1024 ** 3))

COMPACT_REPO_ID = "unsloth/gemma-4-E2B-it-GGUF"
COMPACT_FILENAME = "gemma-4-E2B-it-Q4_K_M.gguf"
COMPACT_MIN_FREE_VRAM_BYTES = int(3.4 * (1024 ** 3))

LLAMA_RELEASES_API = "https://api.github.com/repos/ggml-org/llama.cpp/releases?per_page=10"
USER_AGENT = "AIYouTubeCliper/0.5.0"

DEFAULT_MIN_SCORE = 7
MAX_WINDOW_SECS = 420.0
MAX_WINDOW_CHARS = 3600
OVERLAP_SECS = 60.0

CLIP_SELECTION_SCHEMA: dict[str, Any] = {
    "type": "object",
    "properties": {
        "clips": {
            "type": "array",
            "maxItems": 2,
            "items": {
                "type": "object",
                "properties": {
                    "start_sec": {"type": "number"},
                    "end_sec": {"type": "number"},
                    "topic_summary": {"type": "string"},
                    "is_stream_tech_or_meta": {"type": "boolean"},
                    "is_minor_or_mundane": {"type": "boolean"},
                    "makes_sense_alone": {"type": "boolean"},
                    "category": {
                        "type": "string",
                        "enum": [
                            "shareable_highlight",
                            "stream_tech_or_settings",
                            "boring_chat_or_housekeeping",
                            "no_context_or_gibberish",
                            "mundane_gameplay",
                            "wrong_language",
                        ],
                    },
                    "detected_lang": {
                        "type": "string",
                        "enum": ["hinglish", "hindi", "english", "other"],
                    },
                    "worth_sharing": {"type": "boolean"},
                    "score": {"type": "integer", "minimum": 1, "maximum": 10},
                    "title": {"type": "string"},
                    "reason": {"type": "string"},
                },
                "required": [
                    "start_sec",
                    "end_sec",
                    "topic_summary",
                    "is_stream_tech_or_meta",
                    "is_minor_or_mundane",
                    "makes_sense_alone",
                    "category",
                    "detected_lang",
                    "worth_sharing",
                    "score",
                    "title",
                    "reason",
                ],
                "additionalProperties": False,
            },
        }
    },
    "required": ["clips"],
    "additionalProperties": False,
}


def emit(payload: dict[str, Any]) -> None:
    print(json.dumps(payload, ensure_ascii=False), flush=True)


def flush_gpu() -> None:
    gc.collect()
    try:
        import torch

        if torch.cuda.is_available():
            torch.cuda.empty_cache()
    except Exception:
        pass


def get_free_vram_bytes() -> int:
    try:
        out = subprocess.check_output(
            ["nvidia-smi", "--query-gpu=memory.free", "--format=csv,noheader,nounits"],
            text=True,
            timeout=5,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        mib = int(out.strip().splitlines()[0].strip())
        return mib * 1024 * 1024
    except Exception:
        pass
    try:
        import torch

        if torch.cuda.is_available():
            free_b, _total_b = torch.cuda.mem_get_info(0)
            return int(free_b)
    except Exception:
        pass
    return 0


def resolve_llama_dir() -> str:
    env_data = os.environ.get("YTTCLIPER_DATA_DIR", "").strip()
    if env_data:
        return os.path.join(env_data, "llama")
    local_app = os.environ.get("LOCALAPPDATA", "").strip()
    if local_app:
        return os.path.join(local_app, "com.aiyoutubecliper.app", "llama")
    return os.path.join(os.path.dirname(os.path.abspath(__file__)), "llama")


def _find_llama_server_exe(llama_dir: str) -> str | None:
    exe_name = "llama-server.exe" if os.name == "nt" else "llama-server"
    direct = os.path.join(llama_dir, exe_name)
    if os.path.isfile(direct):
        return direct
    for root, _dirs, files in os.walk(llama_dir):
        if exe_name in files:
            return os.path.join(root, exe_name)
    return None


def _http_download_file(url: str, dest_path: str, label: str, progress_base: float, progress_span: float) -> None:
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    tmp_path = dest_path + ".part"
    with urllib.request.urlopen(req, timeout=180) as resp:
        total = int(resp.headers.get("Content-Length") or 0)
        done = 0
        last_report = 0.0
        with open(tmp_path, "wb") as out:
            while True:
                chunk = resp.read(1024 * 1024)
                if not chunk:
                    break
                out.write(chunk)
                done += len(chunk)
                now = time.time()
                if now - last_report >= 0.4 or (total > 0 and done >= total):
                    last_report = now
                    pct = progress_base + (progress_span * (done / total) if total > 0 else 0.0)
                    mb_done = done / (1024 * 1024)
                    if total > 0:
                        mb_tot = total / (1024 * 1024)
                        emit({
                            "type": "status",
                            "progress": round(pct, 1),
                            "message": f"Downloading {label}: {mb_done:.0f}/{mb_tot:.0f} MB (first run only)...",
                        })
                    else:
                        emit({
                            "type": "status",
                            "progress": round(pct, 1),
                            "message": f"Downloading {label}: {mb_done:.0f} MB (first run only)...",
                        })
    os.replace(tmp_path, dest_path)


def _extract_flat_zip(zip_path: str, target_dir: str) -> None:
    with zipfile.ZipFile(zip_path, "r") as zf:
        for info in zf.infolist():
            if info.is_dir():
                continue
            fname = os.path.basename(info.filename)
            if not fname:
                continue
            out_path = os.path.join(target_dir, fname)
            with zf.open(info) as src, open(out_path, "wb") as dst:
                shutil.copyfileobj(src, dst)


def ensure_llama_server(local_only: bool) -> str:
    llama_dir = resolve_llama_dir()
    existing = _find_llama_server_exe(llama_dir)
    if existing and os.path.isfile(os.path.join(os.path.dirname(existing), "ggml-cuda.dll")):
        return existing
    if local_only:
        raise FileNotFoundError("llama-server.exe CUDA runtime not cached locally")

    os.makedirs(llama_dir, exist_ok=True)
    emit({
        "type": "status",
        "progress": 2.0,
        "message": "Fetching portable CUDA inference engine (ggml-org/llama.cpp, first run only)...",
    })
    req = urllib.request.Request(LLAMA_RELEASES_API, headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(req, timeout=30) as resp:
        releases = json.loads(resp.read().decode("utf-8"))

    llama_asset = None
    cudart_asset = None
    for rel in releases:
        assets = rel.get("assets") or []
        cand_llama = None
        cand_cudart = None
        for a in assets:
            name = str(a.get("name") or "")
            if re.match(r"^llama-b\d+-bin-win-cuda-12\.4-x64\.zip$", name):
                cand_llama = a
            elif name == "cudart-llama-bin-win-cuda-12.4-x64.zip":
                cand_cudart = a
        if cand_llama and cand_cudart:
            llama_asset = cand_llama
            cudart_asset = cand_cudart
            break

    if not llama_asset or not cudart_asset:
        raise RuntimeError("Could not find Windows CUDA 12.4 assets in ggml-org/llama.cpp releases.")

    llama_zip = os.path.join(llama_dir, str(llama_asset["name"]))
    cudart_zip = os.path.join(llama_dir, str(cudart_asset["name"]))
    try:
        _http_download_file(str(llama_asset["browser_download_url"]), llama_zip, "llama.cpp CUDA engine", 2.0, 2.0)
        _http_download_file(str(cudart_asset["browser_download_url"]), cudart_zip, "CUDA 12.4 runtime DLLs", 4.0, 2.0)
        emit({
            "type": "status",
            "progress": 6.0,
            "message": "Extracting portable CUDA inference engine...",
        })
        _extract_flat_zip(llama_zip, llama_dir)
        _extract_flat_zip(cudart_zip, llama_dir)
    finally:
        for zp in (llama_zip, cudart_zip):
            try:
                if os.path.exists(zp):
                    os.remove(zp)
            except Exception:
                pass

    resolved = _find_llama_server_exe(llama_dir)
    if not resolved:
        raise RuntimeError("llama-server.exe missing after archive extraction.")
    return resolved


def pick_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def download_gguf(repo_id: str, filename: str, local_only: bool) -> str:
    from huggingface_hub import hf_hub_download

    try:
        return hf_hub_download(repo_id=repo_id, filename=filename, local_files_only=True)
    except Exception as e:
        if local_only:
            raise FileNotFoundError(f"not_cached: {filename} ({e})") from e
        emit({
            "type": "status",
            "progress": 6.5,
            "message": f"Downloading {filename} (first run only)...",
        })
        return hf_hub_download(repo_id=repo_id, filename=filename, local_files_only=False)


def start_llama_server(server_exe: str, model_path: str, port: int) -> subprocess.Popen:
    cmd = [
        server_exe,
        "--model",
        model_path,
        "--host",
        "127.0.0.1",
        "--port",
        str(port),
        "--n-gpu-layers",
        "99",
        "--ctx-size",
        "4096",
        "--batch-size",
        "512",
        "--parallel",
        "1",
        "--flash-attn",
        "on",
        "--no-webui",
        "--log-disable",
    ]
    creationflags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    return subprocess.Popen(
        cmd,
        cwd=os.path.dirname(server_exe),
        stdout=subprocess.DEVNULL,
        stderr=subprocess.PIPE,
        creationflags=creationflags,
    )


def wait_for_server_health(proc: subprocess.Popen, port: int, timeout_secs: float = 90.0) -> None:
    url = f"http://127.0.0.1:{port}/health"
    deadline = time.time() + timeout_secs
    while time.time() < deadline:
        if proc.poll() is not None:
            err_txt = ""
            if proc.stderr:
                try:
                    err_txt = proc.stderr.read().decode("utf-8", errors="ignore").strip()[-500:]
                except Exception:
                    pass
            raise RuntimeError(f"llama-server exited early (code {proc.returncode}): {err_txt}")
        try:
            with urllib.request.urlopen(url, timeout=2) as resp:
                if resp.status == 200:
                    data = json.loads(resp.read().decode("utf-8"))
                    if data.get("status") == "ok":
                        return
        except Exception:
            pass
        time.sleep(0.25)
    raise RuntimeError("Timed out waiting for llama-server CUDA health check.")


def stop_llama_server(proc: subprocess.Popen | None) -> None:
    if proc is None:
        return
    try:
        if proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait(timeout=3)
    except Exception:
        pass


def format_mmss(sec: float) -> str:
    total = max(0, int(round(sec)))
    h = total // 3600
    m = (total % 3600) // 60
    s = total % 60
    if h > 0:
        return f"{h:02d}:{m:02d}:{s:02d}"
    return f"{m:02d}:{s:02d}"


def parse_timestamp_sec(val: Any) -> float | None:
    if val is None or isinstance(val, bool):
        return None
    if isinstance(val, (int, float)):
        f = float(val)
        return f if f >= 0.0 else None
    text = str(val).strip().strip("[]()")
    if not text:
        return None
    if ":" in text:
        parts = text.split(":")
        try:
            nums = [float(p) for p in parts]
            if len(nums) == 2:
                return nums[0] * 60.0 + nums[1]
            if len(nums) == 3:
                return nums[0] * 3600.0 + nums[1] * 60.0 + nums[2]
        except Exception:
            return None
    m = re.search(r"\d+(?:\.\d+)?", text)
    if m:
        try:
            return float(m.group(0))
        except Exception:
            return None
    return None


def parse_clips_payload(raw: str) -> list[dict[str, Any]]:
    text = (raw or "").strip()
    if not text:
        return []
    text = re.sub(r"<\|channel>thought[\s\S]*?<channel\|>", "", text).strip()
    text = re.sub(r"<think>[\s\S]*?</think>", "", text).strip()
    text = re.sub(r"^```(?:json)?\s*", "", text, flags=re.IGNORECASE).strip()
    text = re.sub(r"\s*```$", "", text).strip()

    try:
        val = json.loads(text)
        if isinstance(val, dict) and isinstance(val.get("clips"), list):
            return [x for x in val["clips"] if isinstance(x, dict)]
        if isinstance(val, list):
            return [x for x in val if isinstance(x, dict)]
    except Exception:
        pass

    obj_match = re.search(r"\{[\s\S]*\}", text)
    if obj_match:
        try:
            val = json.loads(obj_match.group(0))
            if isinstance(val, dict) and isinstance(val.get("clips"), list):
                return [x for x in val["clips"] if isinstance(x, dict)]
        except Exception:
            pass
    return []


def _allowed_languages(language_mode: str) -> set[str]:
    mode = (language_mode or "en").strip().lower()
    return {
        "hinglish": {"hinglish", "hindi", "hi"},
        "hi": {"hindi", "hi", "hinglish"},
        "en": {"english", "en"},
    }.get(mode, {mode})


def build_transcript_windows(
    segments: list[dict[str, Any]],
    max_window_secs: float = MAX_WINDOW_SECS,
    max_chars: int = MAX_WINDOW_CHARS,
    overlap_secs: float = OVERLAP_SECS,
) -> list[list[dict[str, Any]]]:
    cleaned: list[dict[str, Any]] = []
    for s in segments:
        txt = str(s.get("text") or "").replace("\ufffd", "").strip()
        if not txt:
            continue
        start = float(s.get("start") or 0.0)
        end = float(s.get("end") or start)
        if end < start:
            end = start
        cleaned.append({
            "start": start,
            "end": end,
            "text": txt,
            "is_streamer": s.get("is_streamer"),
        })
    if not cleaned:
        return []

    windows: list[list[dict[str, Any]]] = []
    i = 0
    n = len(cleaned)
    while i < n:
        win: list[dict[str, Any]] = []
        win_start = cleaned[i]["start"]
        char_count = 0
        j = i
        while j < n:
            seg = cleaned[j]
            line_len = len(seg["text"]) + 18
            if win and ((seg["end"] - win_start) > max_window_secs or (char_count + line_len) > max_chars):
                break
            win.append(seg)
            char_count += line_len
            j += 1

        if win:
            windows.append(win)

        if j >= n:
            break

        win_end = win[-1]["end"]
        overlap_target = win_end - overlap_secs
        next_i = j
        for k in range(j - 1, i, -1):
            if cleaned[k]["start"] <= overlap_target:
                next_i = k
                break
        i = max(i + 1, next_i)
    return windows


RULES_FILENAME = "clip_selection_rules.md"


def load_selection_rulebook() -> str:
    rules_path = os.path.join(os.path.dirname(os.path.abspath(__file__)), RULES_FILENAME)
    try:
        with open(rules_path, "r", encoding="utf-8") as f:
            content = f.read().strip()
        if content:
            return content
    except Exception:
        pass
    return (
        "Pick only complete, self-contained moments genuinely worth sharing on YouTube Shorts and "
        "Instagram Reels. Reject stream tech/settings talk, housekeeping, chat reading, lone reactions "
        "without context, garbled speech, mundane gameplay, and off-language lines. Return {\"clips\": []} "
        "when nothing stands out."
    )


def build_window_messages(
    window: list[dict[str, Any]],
    language_mode: str,
    ignore_other_language: bool,
    exclude_ranges: list[list[float]] | None = None,
) -> list[dict[str, str]]:
    win_start = window[0]["start"]
    win_end = window[-1]["end"]
    lang_label = {
        "hinglish": "Hinglish (Hindi written in Roman/Latin letters mixed with English)",
        "hi": "Hindi (Devanagari or spoken Hindi)",
        "en": "English",
    }.get(language_mode, "English")

    other_lang_rule = (
        f"LANGUAGE FILTER IS ON: Set detected_lang accurately. If a moment is mainly in a different language "
        f"than {lang_label}, mark category='wrong_language' and worth_sharing=false."
        if ignore_other_language
        else "Set detected_lang accurately as 'hinglish', 'hindi', 'english', or 'other'."
    )

    exclude_note = ""
    if exclude_ranges:
        overlapping = [
            f"[{int(round(r[0]))}-{int(round(r[1]))}s]"
            for r in exclude_ranges
            if len(r) >= 2 and float(r[1]) > win_start and float(r[0]) < win_end
        ]
        if overlapping:
            exclude_note = (
                "Already selected clip ranges (do NOT repeat these — pick ONLY NEW distinct moments): "
                + ", ".join(overlapping)
                + "\n"
            )

    lines: list[str] = []
    for seg in window:
        tag = "[G] " if seg.get("is_streamer") is False else ""
        lines.append(f"[{int(round(seg['start']))}-{int(round(seg['end']))}s] {tag}{seg['text']}")
    transcript_block = "\n".join(lines)

    system_msg = (
        "Follow this editorial rulebook strictly when selecting clips from the livestream transcript ONLY. "
        "Do not invent context, actions, or timestamps that are not present in the lines.\n\n"
        f"{load_selection_rulebook()}"
    )

    user_msg = (
        f"Target language: {lang_label}\n"
        f"{other_lang_rule}\n"
        f"{exclude_note}"
        f"Window: {int(round(win_start))}s to {int(round(win_end))}s\n"
        "Lines tagged [G] were detected as game/NPC audio rather than the creator.\n\n"
        f"Transcript:\n{transcript_block}\n\n"
        "Apply the rulebook and return JSON {\"clips\": [...]} (max 2 clips; return {\"clips\": []} if nothing meets the bar)."
    )
    return [
        {"role": "system", "content": system_msg},
        {"role": "user", "content": user_msg},
    ]


def select_clips_in_window(
    port: int,
    window: list[dict[str, Any]],
    language_mode: str,
    ignore_other_language: bool,
    exclude_ranges: list[list[float]] | None = None,
) -> list[dict[str, Any]]:
    messages = build_window_messages(window, language_mode, ignore_other_language, exclude_ranges)
    body = {
        "messages": messages,
        "temperature": 0.1,
        "top_p": 0.9,
        "max_tokens": 420,
        "stream": False,
        "response_format": {
            "type": "json_schema",
            "json_schema": {
                "name": "clip_selection",
                "strict": True,
                "schema": CLIP_SELECTION_SCHEMA,
            },
        },
        "chat_template_kwargs": {"enable_thinking": False},
    }
    req = urllib.request.Request(
        f"http://127.0.0.1:{port}/v1/chat/completions",
        data=json.dumps(body).encode("utf-8"),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=180) as resp:
        data = json.loads(resp.read().decode("utf-8"))
    choices = data.get("choices") or []
    if not choices:
        return []
    content = str((choices[0].get("message") or {}).get("content") or "")
    return parse_clips_payload(content)


def build_llm_clip(
    pick: dict[str, Any],
    window: list[dict[str, Any]],
    all_segments: list[dict[str, Any]],
    total_duration: float,
    language_mode: str,
    ignore_other_language: bool,
    min_score: int,
    pick_index: int,
) -> dict[str, Any] | None:
    if pick.get("is_stream_tech_or_meta") is not False:
        return None
    if pick.get("is_minor_or_mundane") is not False:
        return None
    if pick.get("makes_sense_alone") is not True:
        return None
    if str(pick.get("category") or "").strip().lower() != "shareable_highlight":
        return None
    if pick.get("worth_sharing") is not True:
        return None

    try:
        score_val = int(round(float(pick.get("score", 0))))
    except Exception:
        return None
    score_val = max(1, min(10, score_val))
    if score_val < min_score:
        return None

    if ignore_other_language:
        detected = str(pick.get("detected_lang") or "").strip().lower()
        if detected and detected not in _allowed_languages(language_mode):
            return None

    raw_start = parse_timestamp_sec(pick.get("start_sec", pick.get("start")))
    raw_end = parse_timestamp_sec(pick.get("end_sec", pick.get("end")))
    if raw_start is None or raw_end is None or raw_end <= raw_start:
        return None

    win_start = window[0]["start"]
    win_end = window[-1]["end"]
    if raw_end < win_start - 5.0 or raw_start > win_end + 5.0:
        return None

    start_sec = max(win_start, raw_start)
    end_sec = min(win_end, raw_end)
    if total_duration > 0:
        end_sec = min(end_sec, total_duration)

    # Snap cleanly to the actual transcript lines the LLM picked — NO artificial duration padding.
    overlapping = [s for s in window if float(s["end"]) > start_sec and float(s["start"]) < end_sec]
    if overlapping:
        start_sec = float(overlapping[0]["start"])
        end_sec = float(overlapping[-1]["end"])
        if total_duration > 0:
            end_sec = min(end_sec, total_duration)

    dur = end_sec - start_sec
    if dur <= 0.5:
        return None
    if dur > 120.0:
        end_sec = start_sec + 120.0
        dur = 120.0

    clip_segs = [
        s for s in all_segments
        if float(s.get("end") or 0.0) > start_sec and float(s.get("start") or 0.0) < end_sec
    ]
    joined_text = " ".join(
        str(s.get("text") or "").replace("\ufffd", "").strip()
        for s in clip_segs
        if str(s.get("text") or "").strip()
    )
    if not joined_text:
        return None

    preview_text = joined_text[:180].strip()
    raw_title = str(pick.get("title") or "").strip().strip('"\'')
    if not (2 <= len(raw_title) <= 90):
        words = joined_text.split()[:6]
        raw_title = " ".join(words) if words else f"Clip {format_mmss(start_sec)}"
    reason = str(pick.get("reason") or "").strip()[:140]
    words_per_sec = round(len(joined_text.split()) / max(dur, 1.0), 2)

    start_ms = int(round(start_sec * 1000))
    end_ms = int(round(end_sec * 1000))
    return {
        "id": f"llm-{start_ms}-{end_ms}-{pick_index}",
        "title": raw_title,
        "peak_energy": 0.0,
        "words_per_sec": words_per_sec,
        "start_sec": round(start_sec, 3),
        "end_sec": round(end_sec, 3),
        "duration_sec": round(dur, 3),
        "preview_text": preview_text,
        "hook_tags": [f"Score {score_val}/10", "Gemma 4 E4B"],
        "ai_score": score_val,
        "ai_reason": reason if reason else None,
    }


def merge_and_dedupe_clips(
    candidates: list[dict[str, Any]],
    all_segments: list[dict[str, Any]],
    merge_gap_secs: float = 8.0,
    max_merged_secs: float = 120.0,
    max_overlap_ratio: float = 0.4,
) -> list[dict[str, Any]]:
    # 1. Deduplicate overlapping picks (keep higher score).
    ranked = sorted(
        candidates,
        key=lambda c: (-int(c.get("ai_score") or 0), float(c.get("start_sec") or 0.0)),
    )
    unique: list[dict[str, Any]] = []
    for cand in ranked:
        s1 = float(cand["start_sec"])
        e1 = float(cand["end_sec"])
        d1 = max(1e-3, e1 - s1)
        is_dup = False
        for ex in unique:
            s2 = float(ex["start_sec"])
            e2 = float(ex["end_sec"])
            d2 = max(1e-3, e2 - s2)
            overlap = max(0.0, min(e1, e2) - max(s1, s2))
            if (overlap / min(d1, d2)) > max_overlap_ratio:
                is_dup = True
                break
        if not is_dup:
            unique.append(cand)

    unique.sort(key=lambda c: (float(c["start_sec"]), float(c["end_sec"])))

    # 2. Merge back-to-back clips (e.g. a continuation of the same moment <= merge_gap_secs apart).
    merged: list[dict[str, Any]] = []
    for clip in unique:
        if not merged:
            merged.append(clip)
            continue
        prev = merged[-1]
        gap = float(clip["start_sec"]) - float(prev["end_sec"])
        combined_dur = float(clip["end_sec"]) - float(prev["start_sec"])
        if gap <= merge_gap_secs and combined_dur <= max_merged_secs:
            new_start = float(prev["start_sec"])
            new_end = float(clip["end_sec"])
            best = prev if int(prev.get("ai_score") or 0) >= int(clip.get("ai_score") or 0) else clip
            clip_segs = [
                s for s in all_segments
                if float(s.get("end") or 0.0) > new_start and float(s.get("start") or 0.0) < new_end
            ]
            joined = " ".join(
                str(s.get("text") or "").replace("\ufffd", "").strip()
                for s in clip_segs
                if str(s.get("text") or "").strip()
            )
            merged[-1] = {
                **best,
                "id": f"llm-{int(round(new_start * 1000))}-{int(round(new_end * 1000))}",
                "start_sec": round(new_start, 3),
                "end_sec": round(new_end, 3),
                "duration_sec": round(new_end - new_start, 3),
                "preview_text": joined[:180].strip() if joined else prev["preview_text"],
                "words_per_sec": round(len(joined.split()) / max(new_end - new_start, 1.0), 2) if joined else prev["words_per_sec"],
            }
        else:
            merged.append(clip)
    return merged


REVIEW_SCHEMA: dict[str, Any] = {
    "type": "object",
    "properties": {
        "what_literally_happens": {"type": "string"},
        "is_just_reaction_without_cause": {"type": "boolean"},
        "is_ordinary_shopping_or_menu_talk": {"type": "boolean"},
        "is_stream_or_tech_talk": {"type": "boolean"},
        "stranger_would_share_it": {"type": "boolean"},
        "final_score": {"type": "integer", "minimum": 1, "maximum": 10},
    },
    "required": [
        "what_literally_happens",
        "is_just_reaction_without_cause",
        "is_ordinary_shopping_or_menu_talk",
        "is_stream_or_tech_talk",
        "stranger_would_share_it",
        "final_score",
    ],
    "additionalProperties": False,
}


def review_selected_clip(
    port: int,
    clip: dict[str, Any],
    all_segments: list[dict[str, Any]],
    rulebook: str,
    min_score: int,
) -> dict[str, Any] | None:
    s0 = float(clip["start_sec"])
    s1 = float(clip["end_sec"])
    clip_segs = [
        s for s in all_segments
        if float(s.get("end") or 0.0) > s0 and float(s.get("start") or 0.0) < s1
    ]
    full_text = "\n".join(
        str(s.get("text") or "").replace("\ufffd", "").strip()
        for s in clip_segs
        if str(s.get("text") or "").strip()
    )
    if not full_text:
        return None

    messages = [
        {
            "role": "system",
            "content": (
                "You are a ruthless final editor doing a second-pass audit of ONE proposed YouTube Short / "
                "Instagram Reel transcript. Reject generously — it is better to return fewer great clips "
                "than waste the creator's time on weak clips. Follow the rulebook strictly:\n\n"
                f"{rulebook}"
            ),
        },
        {
            "role": "user",
            "content": (
                f"Proposed title: {clip.get('title')}\n"
                f"Transcript:\n\"\"\"{full_text}\"\"\"\n\n"
                "Answer honestly strictly from the words above:\n"
                "1. what_literally_happens: 1 plain sentence summarizing only what is actually written.\n"
                "2. is_just_reaction_without_cause: true if it is just swearing, shock, or emotion without explaining what caused it.\n"
                "3. is_ordinary_shopping_or_menu_talk: true if it is mainly naming/shouting an item or browsing a store/menu/options.\n"
                "4. is_stream_or_tech_talk: true if it is about streaming setup, software, hardware, quality, settings, or wrong stream.\n"
                "5. stranger_would_share_it: true ONLY if a stranger scrolling Reels would genuinely laugh, gasp, or share this with a friend.\n"
                "6. final_score: 1-10."
            ),
        },
    ]
    body = {
        "messages": messages,
        "temperature": 0.0,
        "max_tokens": 220,
        "stream": False,
        "response_format": {
            "type": "json_schema",
            "json_schema": {
                "name": "clip_review",
                "strict": True,
                "schema": REVIEW_SCHEMA,
            },
        },
        "chat_template_kwargs": {"enable_thinking": False},
    }
    req = urllib.request.Request(
        f"http://127.0.0.1:{port}/v1/chat/completions",
        data=json.dumps(body).encode("utf-8"),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=120) as resp:
        data = json.loads(resp.read().decode("utf-8"))
    choices = data.get("choices") or []
    if not choices:
        return None
    raw = str((choices[0].get("message") or {}).get("content") or "").strip()
    raw = re.sub(r"<\|channel>thought[\s\S]*?<channel\|>", "", raw).strip()
    raw = re.sub(r"<think>[\s\S]*?</think>", "", raw).strip()
    verdict = json.loads(raw)
    if verdict.get("is_just_reaction_without_cause") is not False:
        return None
    if verdict.get("is_ordinary_shopping_or_menu_talk") is not False:
        return None
    if verdict.get("is_stream_or_tech_talk") is not False:
        return None
    if verdict.get("stranger_would_share_it") is not True:
        return None
    score = max(1, min(10, int(round(float(verdict.get("final_score", 0))))))
    if score < min_score:
        return None
    updated = dict(clip)
    updated["ai_score"] = score
    updated["hook_tags"] = [f"Score {score}/10", "Gemma 4 E4B"]
    return updated


def main() -> None:
    parser = argparse.ArgumentParser(description="Highlight Clip Selector (Gemma 4 E4B CUDA llama-server, Transcript-Only)")
    parser.add_argument("--transcript_json", required=True, help="Input JSON file with transcript segments")
    parser.add_argument("--output", required=True, help="Output JSON path for selected clips")
    parser.add_argument("--language", default="en", help="Language mode (en, hinglish, hi)")
    parser.add_argument("--ignore_other_language", type=int, default=0, help="1 to reject non-target-language clips")
    parser.add_argument("--min_score", type=int, default=DEFAULT_MIN_SCORE, help="Minimum quality score (1-10)")
    parser.add_argument("--local_only", action="store_true", help="Skip cleanly if runtime/model is not cached locally")
    args = parser.parse_args()

    t0 = time.time()
    lang_mode = (args.language or "en").strip().lower()
    ignore_flag = bool(args.ignore_other_language)

    try:
        with open(args.transcript_json, "r", encoding="utf-8-sig") as f:
            data = json.load(f)
        if isinstance(data, list):
            segments = data
            total_duration = 0.0
            exclude_ranges: list[list[float]] = []
        else:
            segments = data.get("segments") or []
            total_duration = float(data.get("total_duration") or 0.0)
            exclude_ranges = [
                [float(r[0]), float(r[1])]
                for r in (data.get("exclude_ranges") or [])
                if isinstance(r, list) and len(r) >= 2 and float(r[1]) > float(r[0])
            ]
    except Exception as e:
        emit({"type": "error", "message": f"Failed to read transcript JSON: {e}"})
        sys.exit(1)

    windows = build_transcript_windows(segments)
    if not windows:
        result = {
            "clips": [],
            "provider": "none",
            "window_count": 0,
            "skipped": True,
            "reason": "no_transcript_windows",
        }
        with open(args.output, "w", encoding="utf-8") as f:
            json.dump(result, f, ensure_ascii=False, indent=2)
        emit({"type": "result", **result})
        return

    proc: subprocess.Popen | None = None
    try:
        free_bytes = get_free_vram_bytes()
        free_gb = free_bytes / (1024 ** 3)
        if free_bytes < COMPACT_MIN_FREE_VRAM_BYTES:
            result = {
                "clips": [],
                "provider": "none",
                "window_count": len(windows),
                "skipped": True,
                "reason": f"insufficient_vram: {free_gb:.2f} GB free (< 3.40 GB required; GPU-only policy enabled)",
            }
            with open(args.output, "w", encoding="utf-8") as f:
                json.dump(result, f, ensure_ascii=False, indent=2)
            emit({"type": "result", **result})
            return

        server_exe = ensure_llama_server(args.local_only)
        if free_bytes >= PRIMARY_MIN_FREE_VRAM_BYTES:
            candidates = [
                (PRIMARY_REPO_ID, PRIMARY_FILENAME, "Gemma 4 E4B Q4_K_M"),
                (COMPACT_REPO_ID, COMPACT_FILENAME, "Gemma 4 E2B Q4_K_M"),
            ]
        else:
            candidates = [
                (COMPACT_REPO_ID, COMPACT_FILENAME, "Gemma 4 E2B Q4_K_M"),
            ]

        active_label = None
        port = 0
        used_gb = 0.0
        errors: list[str] = []
        for repo_id, filename, label in candidates:
            try:
                model_path = download_gguf(repo_id, filename, args.local_only)
                port = pick_free_port()
                before_free = get_free_vram_bytes()
                emit({
                    "type": "status",
                    "progress": 8.0,
                    "message": f"Starting CUDA llama-server with {label}...",
                })
                proc = start_llama_server(server_exe, model_path, port)
                wait_for_server_health(proc, port)
                after_free = get_free_vram_bytes()
                used_gb = max(0.0, (before_free - after_free) / (1024 ** 3))
                active_label = label
                break
            except Exception as e:
                stop_llama_server(proc)
                proc = None
                errors.append(f"{label}: {e}")

        if proc is None or active_label is None:
            result = {
                "clips": [],
                "provider": "none",
                "window_count": len(windows),
                "skipped": True,
                "reason": "; ".join(errors) or "failed_to_start_llama_server",
            }
            with open(args.output, "w", encoding="utf-8") as f:
                json.dump(result, f, ensure_ascii=False, indent=2)
            emit({"type": "result", **result})
            return

        provider_label = f"CUDA llama.cpp {active_label} ({used_gb:.1f} GB VRAM)"
        emit({
            "type": "status",
            "progress": 10.0,
            "message": f"Ready on {provider_label}. Scanning {len(windows)} transcript window(s)...",
        })

        raw_picks: list[dict[str, Any]] = []
        pick_counter = 0
        total_win = len(windows)
        for idx, win in enumerate(windows):
            pct = 10.0 + ((idx + 1) / max(1, total_win)) * 86.0
            w_start = format_mmss(win[0]["start"])
            w_end = format_mmss(win[-1]["end"])
            emit({
                "type": "status",
                "progress": round(pct, 1),
                "message": f"Scanning transcript window {idx + 1}/{total_win} ({w_start} - {w_end})...",
            })
            picks = select_clips_in_window(port, win, lang_mode, ignore_flag, exclude_ranges)
            for pick in picks[:2]:
                built = build_llm_clip(
                    pick,
                    win,
                    segments,
                    total_duration,
                    lang_mode,
                    ignore_flag,
                    args.min_score,
                    pick_counter,
                )
                if built is not None:
                    s1 = float(built["start_sec"])
                    e1 = float(built["end_sec"])
                    d1 = max(1e-3, e1 - s1)
                    overlaps_existing = False
                    for r0, r1 in exclude_ranges:
                        d2 = max(1e-3, r1 - r0)
                        ov = max(0.0, min(e1, r1) - max(s1, r0))
                        if (ov / min(d1, d2)) > 0.35:
                            overlaps_existing = True
                            break
                    if not overlaps_existing:
                        raw_picks.append(built)
                        pick_counter += 1

        merged_clips = merge_and_dedupe_clips(raw_picks, segments)
        final_clips: list[dict[str, Any]] = []
        if merged_clips:
            rulebook_txt = load_selection_rulebook()
            for r_idx, cand in enumerate(merged_clips):
                emit({
                    "type": "status",
                    "progress": round(96.0 + ((r_idx + 1) / len(merged_clips)) * 3.5, 1),
                    "message": f"Final editor review {r_idx + 1}/{len(merged_clips)}...",
                })
                try:
                    approved = review_selected_clip(port, cand, segments, rulebook_txt, args.min_score)
                    if approved is not None:
                        final_clips.append(approved)
                except Exception:
                    continue
        elapsed = round(time.time() - t0, 1)
        result = {
            "clips": final_clips,
            "provider": provider_label,
            "window_count": total_win,
            "skipped": False,
            "elapsed_secs": elapsed,
        }
        with open(args.output, "w", encoding="utf-8") as f:
            json.dump(result, f, ensure_ascii=False, indent=2)
        emit({"type": "result", **result})
    except Exception as e:
        emit({"type": "error", "message": f"Highlight selector error: {e}"})
        sys.exit(1)
    finally:
        stop_llama_server(proc)
        flush_gpu()


if __name__ == "__main__":
    main()
