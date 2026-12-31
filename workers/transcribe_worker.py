#!/usr/bin/env python3
"""
Cross-Vendor Whisper Transcribe Worker (NVIDIA CUDA, AMD ROCm / DirectML / Vulkan, explicit CPU mode).
Streams segments with word-level timestamps,
then immediately unloads the model and flushes GPU memory.
"""

import os

os.environ["ORT_DISABLE_TELEMETRY"] = "1"
os.environ["HF_HUB_DISABLE_TELEMETRY"] = "1"
os.environ["HF_HUB_DISABLE_PROGRESS_BARS"] = "1"

import argparse
from concurrent.futures import ThreadPoolExecutor
import gc
import importlib.util
import json
import math
import re
import shutil
import subprocess
import sys
import tempfile
import time

try:
    from indic_transliteration import sanscript as _indic_sanscript
except Exception:
    _indic_sanscript = None

CHUNK_THRESHOLD_SEC = 20 * 60.0  # 20 minutes
CHUNK_DURATION_SEC = 15 * 60.0   # 15 minutes (900s)

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", line_buffering=True)
if hasattr(sys.stderr, "reconfigure"):
    sys.stderr.reconfigure(encoding="utf-8", line_buffering=True)


def format_timestamp(seconds: float) -> str:
    hrs = int(seconds // 3600)
    mins = int((seconds % 3600) // 60)
    secs = int(seconds % 60)
    return f"{hrs:02d}:{mins:02d}:{secs:02d}"


def format_timestamp_detailed(seconds: float) -> str:
    hrs = int(seconds // 3600)
    mins = int((seconds % 3600) // 60)
    secs = int(seconds % 60)
    msecs = int((seconds % 1) * 1000)
    return f"{hrs:02d}:{mins:02d}:{secs:02d}.{msecs:03d}"


def emit(payload: dict) -> None:
    print(json.dumps(payload, ensure_ascii=False), flush=True)


def flush_gpu_memory() -> None:
    """Explicitly garbage-collect model tensors and allocator buffers."""
    gc.collect()


def check_cuda_diagnostics() -> dict:
    """Detect CUDA strictly via ctranslate2 (zero torch import overhead)."""
    diag = {
        "ctranslate2_cuda_devices": 0,
        "ctranslate2_cuda_types": [],
        "ctranslate2_error": None,
    }
    try:
        import ctranslate2

        count = ctranslate2.get_cuda_device_count()
        diag["ctranslate2_cuda_devices"] = int(count)
        if count > 0:
            try:
                diag["ctranslate2_cuda_types"] = sorted(
                    list(ctranslate2.get_supported_compute_types("cuda"))
                )
            except Exception:
                pass
    except Exception as e:
        diag["ctranslate2_error"] = str(e)

    return diag


def has_nvidia_cuda(diag: dict | None = None) -> bool:
    if diag is not None:
        return diag.get("ctranslate2_cuda_devices", 0) > 0
    try:
        import ctranslate2

        return ctranslate2.get_cuda_device_count() > 0
    except Exception:
        return False


def has_rocm() -> bool:
    return False


def has_directml_ort() -> bool:
    try:
        import onnxruntime as ort

        return "DmlExecutionProvider" in ort.get_available_providers()
    except Exception:
        return False


def has_torch_directml() -> bool:
    return importlib.util.find_spec("torch_directml") is not None


def find_whisper_cpp_cli() -> str | None:
    script_dir = os.path.dirname(os.path.abspath(__file__))
    for name in ("whisper-cli.exe", "whisper-cli", "whisper-cpp.exe", "whisper-cpp"):
        local_bin = os.path.join(script_dir, name)
        if os.path.isfile(local_bin):
            return local_bin
        found = shutil.which(name)
        if found:
            return found
    return None


def _is_cache_miss_error(err: Exception) -> bool:
    msg = str(err).lower()
    if any(k in msg for k in ("cuda", "cublas", "cudnn", "compute type", "out of memory")):
        return False
    return any(
        k in msg
        for k in (
            "local_files_only",
            "cannot find",
            "not found",
            "offline",
            "no such file",
            "snapshot",
            "huggingface",
        )
    )


def _load_whisper_offline_first(WhisperModel, model_name: str, device: str, compute_type: str, **kwargs):
    try:
        return WhisperModel(
            model_name,
            device=device,
            compute_type=compute_type,
            local_files_only=True,
            **kwargs,
        )
    except Exception as e:
        if _is_cache_miss_error(e):
            emit({
                "type": "status",
                "message": f"Model ({model_name}) not cached locally; downloading...",
            })
            return WhisperModel(
                model_name,
                device=device,
                compute_type=compute_type,
                local_files_only=False,
                **kwargs,
            )
        raise


def _prefetch_efficiency(enabled: bool) -> bool:
    """Scope Windows 11 EcoQoS to this decoder thread, never the CUDA worker."""
    if sys.platform != "win32" or sys.getwindowsversion().build < 22000:
        return False
    try:
        import ctypes
        from ctypes import wintypes

        kernel = ctypes.WinDLL("kernel32")
        kernel.GetCurrentThread.restype = wintypes.HANDLE
        set_info = kernel.SetThreadInformation
        set_info.argtypes = [wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD]
        set_info.restype = wintypes.BOOL
        # THREAD_POWER_THROTTLING_STATE: version, control mask, state mask.
        # Clear both masks to return scheduling to Windows.
        state = (wintypes.DWORD * 3)(1, int(enabled), int(enabled))
        return bool(set_info(kernel.GetCurrentThread(), 3, ctypes.byref(state), ctypes.sizeof(state)))
    except (AttributeError, OSError, ctypes.ArgumentError):
        return False


def load_faster_whisper_model(WhisperModel, model_name: str, device: str, compute_type: str):
    """Load WhisperModel offline-first with host-managed VRAM budgeting and explicit CUDA error reporting."""
    emit({"type": "status", "message": f"Loading cached model ({model_name})..."})
    if device == "cpu":
        cpu_threads = max(2, min(8, os.cpu_count() or 4))
        return (
            _load_whisper_offline_first(
                WhisperModel, model_name, "cpu", "int8", cpu_threads=cpu_threads
            ),
            "cpu",
            "int8",
        )

    preferred = compute_type or "int8_float16"
    cuda_ladder = []
    for candidate in (preferred, "int8_float16", "float16", "int8"):
        if candidate not in cuda_ladder:
            cuda_ladder.append(candidate)

    try:
        cuda_cpu_threads = max(1, min(6, int(os.environ.get("CLIPDIVE_WHISPER_CPU_THREADS", "2"))))
    except ValueError:
        cuda_cpu_threads = 2

    last_err = None
    for idx, ct in enumerate(cuda_ladder):
        try:
            model = _load_whisper_offline_first(
                WhisperModel, model_name, device, ct, cpu_threads=cuda_cpu_threads
            )
            if idx > 0:
                emit({
                    "type": "warning",
                    "message": f"Loaded CUDA Whisper with fallback compute_type={ct} after {preferred} failed: {last_err}",
                })
            return model, device, ct
        except Exception as e:
            last_err = e
            emit({
                "type": "warning",
                "message": f"CUDA Whisper load failed (device={device}, compute_type={ct}): {e}",
            })
            flush_gpu_memory()

    raise RuntimeError(f"Could not load {model_name} on CUDA. Free GPU memory and retry. {last_err}")


HINGLISH_INITIAL_PROMPT = (
    "Yaar yeh stream pe OBS aur GPU settings dekho, FPS aur bitrate bilkul smooth hai. "
    "Bhai latency kitni aa rahi hai, kya scene chal raha hai?"
)

HINDI_INITIAL_PROMPT = (
    "नमस्ते दोस्तों, यह लाइव गेमिंग स्ट्रीम है और हम हिंदी में बात कर रहे हैं। "
    "अरे भाई देखो, ओबीएस और जीपीयू पर एफपीएस और स्ट्रीम की लेटेंसी बिल्कुल सही चल रही है!"
)

with open(os.path.join(os.path.dirname(__file__), "hinglish_dictionary.json"), encoding="utf-8") as dictionary:
    _DEVANAGARI_WORD_DICT: dict[str, str] = json.load(dictionary)

_INDEP_VOWELS: dict[str, str] = {
    "अ": "a", "आ": "aa", "इ": "i", "ई": "ee", "उ": "u", "ऊ": "oo",
    "ऋ": "ri", "ए": "e", "ऐ": "ai", "ओ": "o", "औ": "au", "ऑ": "o", "ऍ": "e",
}

_MATRAS: dict[str, str] = {
    "ा": "a", "ि": "i", "ी": "ee", "ु": "u", "ू": "oo",
    "ृ": "ri", "े": "e", "ै": "ai", "ो": "o", "ौ": "au",
    "ॉ": "o", "ॅ": "e",
}

_CONSONANTS: dict[str, str] = {
    "क": "k", "ख": "kh", "ग": "g", "घ": "gh", "ङ": "ng",
    "च": "ch", "छ": "chh", "ज": "j", "झ": "jh", "ञ": "ny",
    "ट": "t", "ठ": "th", "ड": "d", "ढ": "dh", "ण": "n",
    "त": "t", "थ": "th", "द": "d", "ध": "dh", "न": "n",
    "प": "p", "फ": "ph", "ब": "b", "भ": "bh", "म": "m",
    "य": "y", "र": "r", "ल": "l", "व": "v",
    "श": "sh", "ष": "sh", "स": "s", "ह": "h",
    "ळ": "l",
}

_NUKTA_CONSONANTS: dict[str, str] = {
    "क": "q", "ख": "kh", "ग": "gh", "ज": "z", "ड": "d", "ढ": "dh", "फ": "f", "य": "y",
}

_LABIAL_CONSONANTS = {"प", "फ", "ब", "भ", "म"}
_VIRAMA = "्"
_NUKTA = "़"
_ANUSVARA = "ं"
_CANDRABINDU = "ँ"
_VISARGA = "ः"
_DEVANAGARI_DIGITS = str.maketrans("०१२३४५६७८९", "0123456789")


_DEVANAGARI_RE = re.compile(r"[\u0900-\u097F]")
_TRAILING_SCHWA_RE = re.compile(r"([bcdfghjklmnpqrstvwxyz])a$")


def _is_devanagari(ch: str) -> bool:
    return "\u0900" <= ch <= "\u097F"


def _cleanup_itrans_to_hinglish(raw: str) -> str:
    """Normalizes indic-transliteration ITRANS output into readable lowercase Roman Hinglish."""
    s = raw.strip()
    # Map common ITRANS uppercase/diacritic sequences before lowercasing
    replacements = (
        ("GY", "gy"),
        ("kSh", "ksh"),
        ("Ch", "chh"),
        ("Sh", "sh"),
        (".N", "n"),
        (".n", "n"),
        ("~N", "n"),
        ("N^", "n"),
        ("R^i", "ri"),
        ("RI", "ri"),
        ("M", "n"),
        ("H", "h"),
        ("A", "a"),
        ("I", "ee"),
        ("U", "oo"),
        ("aa", "a"),
        ("ii", "ee"),
        ("uu", "oo"),
        ("v", "v"),
    )
    for src, dst in replacements:
        s = s.replace(src, dst)
    s = s.lower()
    # Basic Hindi schwa deletion on final consonant+a in multi-syllable words
    if len(s) >= 4 and _TRAILING_SCHWA_RE.search(s):
        # Preserve common words where final 'a' is pronounced (e.g. "kya", "mera", "tera", "pura", "acha")
        if not s.endswith(("ya", "ra", "la", "na", "ta", "da", "ga", "ka", "ha", "pa", "ba", "ma", "cha", "ja", "wa", "va")):
            s = _TRAILING_SCHWA_RE.sub(r"\1", s)
        elif len(s) >= 5 and s.endswith(("ana", "ara", "ata", "ala", "aka", "ama")):
            s = s[:-1]
    return s


def _transliterate_devanagari_word(word: str) -> str:
    if not word or not _DEVANAGARI_RE.search(word):
        return word

    direct = _DEVANAGARI_WORD_DICT.get(word)
    if direct is not None:
        return direct

    if _indic_sanscript is not None:
        try:
            clean_in = word.replace("।", ".").replace("॥", ".").translate(_DEVANAGARI_DIGITS)
            if not _DEVANAGARI_RE.search(clean_in):
                return clean_in
            itrans = _indic_sanscript.transliterate(
                clean_in, _indic_sanscript.DEVANAGARI, _indic_sanscript.ITRANS
            )
            cleaned = _cleanup_itrans_to_hinglish(itrans)
            if cleaned and not _DEVANAGARI_RE.search(cleaned):
                return cleaned
        except Exception:
            pass

    units: list[dict] = []
    n = len(word)
    i = 0
    while i < n:
        ch = word[i]
        if ch in _INDEP_VOWELS:
            units.append({"kind": "V", "text": _INDEP_VOWELS[ch]})
            i += 1
            continue

        if ch in _CONSONANTS:
            base = _CONSONANTS[ch]
            i += 1
            if i < n and word[i] == _NUKTA:
                base = _NUKTA_CONSONANTS.get(ch, base)
                i += 1

            if ch == "क" and i + 1 < n and word[i] == _VIRAMA and word[i + 1] == "ष":
                base = "ksh"
                i += 2
            elif ch == "त" and i + 1 < n and word[i] == _VIRAMA and word[i + 1] == "र":
                base = "tr"
                i += 2
            elif ch == "ज" and i + 1 < n and word[i] == _VIRAMA and word[i + 1] == "ञ":
                base = "gy"
                i += 2
            elif ch == "श" and i + 1 < n and word[i] == _VIRAMA and word[i + 1] == "र":
                base = "shr"
                i += 2

            if i < n and word[i] == _VIRAMA:
                units.append({"kind": "C_HAL", "base": base})
                i += 1
            elif i < n and word[i] in _MATRAS:
                matra = _MATRAS[word[i]]
                i += 1
                units.append({"kind": "CV", "base": base, "vowel": matra})
            else:
                units.append({"kind": "C", "base": base})
            continue

        if ch in (_ANUSVARA, _CANDRABINDU):
            next_ch = word[i + 1] if i + 1 < n else ""
            nasal = "m" if (ch == _ANUSVARA and next_ch in _LABIAL_CONSONANTS) else "n"
            units.append({"kind": "NASAL", "text": nasal})
            i += 1
            continue

        if ch == _VISARGA:
            units.append({"kind": "VISARGA", "text": "h"})
            i += 1
            continue

        if ch in ("।", "॥"):
            units.append({"kind": "OTHER", "text": "."})
            i += 1
            continue

        mapped = ch.translate(_DEVANAGARI_DIGITS)
        if not _is_devanagari(mapped):
            units.append({"kind": "OTHER", "text": mapped})
        i += 1

    out_parts: list[str] = []
    m = len(units)
    for idx, u in enumerate(units):
        kind = u["kind"]
        if kind in ("V", "NASAL", "VISARGA", "OTHER"):
            out_parts.append(u["text"])
        elif kind == "C_HAL":
            out_parts.append(u["base"])
        elif kind == "CV":
            out_parts.append(u["base"] + u["vowel"])
        elif kind == "C":
            is_last_syl = idx == m - 1 or (
                idx == m - 2 and units[m - 1]["kind"] in ("NASAL", "VISARGA", "OTHER")
            )
            prev_is_hal = idx > 0 and units[idx - 1]["kind"] == "C_HAL"
            prev_has_vowel = idx > 0 and units[idx - 1]["kind"] in ("V", "CV", "C")
            next_u = units[idx + 1] if idx + 1 < m else None

            drop_schwa = False
            if is_last_syl and m > 1 and not prev_is_hal:
                drop_schwa = True
            elif (
                idx > 0
                and idx < m - 1
                and prev_has_vowel
                and not prev_is_hal
                and next_u is not None
                and next_u["kind"] == "CV"
            ):
                drop_schwa = True

            out_parts.append(u["base"] if drop_schwa else u["base"] + "a")

    return "".join(out_parts)


def devanagari_to_hinglish(text: str) -> str:
    """Converts any Devanagari spans into Romanized Hinglish while preserving English words & spacing."""
    if not text:
        return text
    has_dev = any(_is_devanagari(c) for c in text)
    if not has_dev:
        return text.replace("।", ".").replace("॥", ".")

    tokens: list[str] = []
    cur: list[str] = []
    cur_is_dev: bool | None = None
    for ch in text:
        ch_dev = _is_devanagari(ch) and ch not in ("।", "॥")
        if cur_is_dev is None or ch_dev == cur_is_dev:
            cur.append(ch)
            cur_is_dev = ch_dev
        else:
            tokens.append("".join(cur))
            cur = [ch]
            cur_is_dev = ch_dev
    if cur:
        tokens.append("".join(cur))

    converted: list[str] = []
    for tok in tokens:
        if any(_is_devanagari(c) for c in tok):
            converted.append(_transliterate_devanagari_word(tok))
        else:
            converted.append(
                tok.replace("।", ".").replace("॥", ".").translate(_DEVANAGARI_DIGITS)
            )

    result = "".join(converted)
    if _DEVANAGARI_RE.search(result):
        result = _DEVANAGARI_RE.sub("", result)
    while "  " in result:
        result = result.replace("  ", " ")
    return result


def _is_non_latin_alpha(ch: str) -> bool:
    return ch.isalpha() and ord(ch) > 0x024F


def _token_allowed_for_language(raw_token: str, language_mode: str, filter_lang: bool) -> bool:
    if not filter_lang:
        return True
    tok = (raw_token or "").strip()
    if not tok:
        return False
    mode = (language_mode or "en").strip().lower()
    if mode in ("hi", "hindi", "hinglish"):
        # Before Devanagari->Hinglish conversion, Devanagari marks Hindi words with near-exact
        # precision while ASCII/Latin letters mark English words to eliminate.
        if _DEVANAGARI_RE.search(tok):
            return True
        # Drop any Latin/English word or other non-Devanagari script token.
        if any(c.isalpha() for c in tok):
            return False
        # Pure digits/punctuation: caller decides based on adjacent kept Hindi tokens.
        return True
    # English mode: reject Devanagari and any other non-Latin script characters.
    if _DEVANAGARI_RE.search(tok) or any(_is_non_latin_alpha(c) for c in tok):
        return False
    return True


def _split_and_filter_segment_words(
    segment, chunk_offset_sec: float, language_mode: str, filter_lang: bool
) -> list[tuple[float, float, str, list[dict]]]:
    """Filters words strictly by raw Unicode script BEFORE Devanagari->Hinglish conversion.

    Splits around dropped foreign-language gaps so timestamps remain exact.
    """
    words = getattr(segment, "words", None)
    seg_start = float(getattr(segment, "start", None) or 0.0) + chunk_offset_sec
    seg_end = float(getattr(segment, "end", None) or 0.0) + chunk_offset_sec
    if seg_end < seg_start:
        seg_end = seg_start

    if not filter_lang:
        text_clean = normalize_transcript_for_language(segment.text.strip(), language_mode)
        if not text_clean:
            return []
        words_payload = []
        if words:
            for w in words:
                w_text = normalize_transcript_for_language(getattr(w, "word", ""), language_mode)
                if not w_text:
                    continue
                ws_raw = getattr(w, "start", None)
                we_raw = getattr(w, "end", None)
                wp_raw = getattr(w, "probability", None)
                ws = float(ws_raw if ws_raw is not None else getattr(segment, "start", 0.0) or 0.0) + chunk_offset_sec
                we = float(we_raw) + chunk_offset_sec if we_raw is not None else ws
                wp = float(wp_raw if wp_raw is not None else 1.0)
                words_payload.append({
                    "word": w_text,
                    "start": round(ws, 3),
                    "end": round(we, 3),
                    "start_formatted": format_timestamp(ws),
                    "end_formatted": format_timestamp(we),
                    "probability": round(wp, 3),
                })
        return [(seg_start, seg_end, text_clean, words_payload)]

    mode = (language_mode or "en").strip().lower()
    hindi_mode = mode in ("hi", "hindi", "hinglish")

    def _keep_span(span_items: list[tuple[str, float, float, float]]) -> bool:
        if hindi_mode:
            return any(_DEVANAGARI_RE.search(t) for t, _, _, _ in span_items)
        return any(any(c.isalnum() for c in t) for t, _, _, _ in span_items)

    def _flush(span_items: list[tuple[str, float, float, float]]):
        if not span_items or not _keep_span(span_items):
            return None
        words_payload = []
        text_parts = []
        for raw_w, ws, we, wp in span_items:
            norm = normalize_transcript_for_language(raw_w, language_mode).strip()
            if not norm:
                continue
            text_parts.append(norm)
            words_payload.append({
                "word": " " + norm,
                "start": round(ws, 3),
                "end": round(we, 3),
                "start_formatted": format_timestamp(ws),
                "end_formatted": format_timestamp(we),
                "probability": round(wp, 3),
            })
        if not text_parts:
            return None
        return (words_payload[0]["start"], max(words_payload[-1]["end"], words_payload[0]["start"]), " ".join(text_parts), words_payload)

    if words:
        spans = []
        current = []
        for w in words:
            raw_w = getattr(w, "word", "")
            tok = raw_w.strip()
            if not tok:
                continue
            if _token_allowed_for_language(tok, language_mode, True):
                ws_raw = getattr(w, "start", None)
                we_raw = getattr(w, "end", None)
                wp_raw = getattr(w, "probability", None)
                ws = float(ws_raw if ws_raw is not None else getattr(segment, "start", 0.0) or 0.0) + chunk_offset_sec
                we = float(we_raw) + chunk_offset_sec if we_raw is not None else ws
                wp = float(wp_raw if wp_raw is not None else 1.0)
                current.append((raw_w, ws, we, wp))
            elif current:
                flushed = _flush(current)
                if flushed is not None:
                    spans.append(flushed)
                current = []
        if current:
            flushed = _flush(current)
            if flushed is not None:
                spans.append(flushed)
        return spans

    # Fallback when word timestamps are absent
    raw_tokens = segment.text.strip().split()
    if not raw_tokens:
        return []
    dur = max(0.1, seg_end - seg_start)
    count = max(1, len(raw_tokens))
    spans = []
    current = []
    for idx, tok in enumerate(raw_tokens):
        if _token_allowed_for_language(tok, language_mode, True):
            ws = seg_start + (idx / count) * dur
            we = seg_start + ((idx + 1) / count) * dur
            current.append((tok, ws, we, 1.0))
        elif current:
            flushed = _flush(current)
            if flushed is not None:
                spans.append(flushed)
            current = []
    if current:
        flushed = _flush(current)
        if flushed is not None:
            spans.append(flushed)
    return spans


def normalize_transcript_for_language(text: str, language_mode: str) -> str:
    mode = (language_mode or "en").strip().lower()
    # Preserve the original speech for analysis. ClipDive romanizes the
    # transcript at the display/export boundary. Standalone usage is unchanged.
    if mode == "hinglish" and os.getenv("CLIPDIVE_NATIVE_TRANSCRIPT") != "1":
        return devanagari_to_hinglish(text)
    return text


def convert_saved_segments_to_hinglish(segments: list[dict]) -> list[dict]:
    """Fallback helper to Roman-convert saved Devanagari segments without altering timestamps."""
    out: list[dict] = []
    for seg in segments:
        copied = dict(seg)
        if "text" in copied and isinstance(copied["text"], str):
            copied["text"] = devanagari_to_hinglish(copied["text"])
        if isinstance(copied.get("words"), list):
            new_words = []
            for w in copied["words"]:
                if isinstance(w, dict):
                    wc = dict(w)
                    if isinstance(wc.get("word"), str):
                        wc["word"] = devanagari_to_hinglish(wc["word"])
                    new_words.append(wc)
                else:
                    new_words.append(w)
            copied["words"] = new_words
        out.append(copied)
    return out


def resolve_language_options(language_mode: str, model_name: str = "") -> tuple[str | None, str, bool, str | None]:
    """
    Returns (lang_code, task, use_multilingual, initial_prompt).
    - hinglish: use native Hindi Devanagari prompt so Whisper transcribes accurately without garbled
      phonetic spellings, then convert Devanagari -> clean Roman Hinglish in post-processing.
    - hi: native Hindi transcription in Devanagari script.
    - en: use task="translate" with auto-detected language on models that support translation
      (large-v3, medium, small). Note: large-v3-turbo was distilled without translation training.
    """
    mode = (language_mode or "en").strip().lower()
    filter_lang = (os.environ.get("CLIPDIVE_FILTER_LANGUAGE") or os.environ.get("YTTCLIPER_FILTER_LANGUAGE")) == "1"
    if mode == "hinglish":
        return "hi", "transcribe", filter_lang, HINDI_INITIAL_PROMPT
    if mode in ("hi", "hindi"):
        return "hi", "transcribe", filter_lang, HINDI_INITIAL_PROMPT
    m_lower = (model_name or "").strip().lower()
    if "turbo" in m_lower or filter_lang:
        return "en", "transcribe", filter_lang, None
    return None, "translate", False, None


def reported_language_label(language_mode: str, detected: str | None) -> str:
    mode = (language_mode or "en").strip().lower()
    if mode == "hinglish":
        return "hinglish"
    if mode in ("hi", "hindi"):
        return "hi"
    return "en"


def probe_audio_duration(audio_path: str) -> float:
    creation_flags = 0x08004000 if os.name == "nt" else 0
    try:
        proc = subprocess.run(
            [
                "ffprobe",
                "-v",
                "error",
                "-show_entries",
                "format=duration",
                "-of",
                "default=noprint_wrappers=1:nokey=1",
                audio_path,
            ],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            creationflags=creation_flags,
            timeout=15,
        )
        if proc.returncode == 0:
            val = float(proc.stdout.decode("utf-8", errors="ignore").strip())
            if math.isfinite(val) and val > 0.0:
                return val
    except Exception:
        pass
    return 0.0


def decode_audio_chunk_f32(audio_path: str, offset_sec: float, duration_sec: float):
    """Decodes a bounded 16 kHz mono float32 PCM window via FFmpeg (-threads 2) in ~57 MB RAM per 15 min."""
    import numpy as np

    creation_flags = 0x08004000 if os.name == "nt" else 0
    cmd = [
        "ffmpeg",
        "-v",
        "error",
        "-ss",
        f"{offset_sec:.3f}",
        "-t",
        f"{duration_sec:.3f}",
        "-threads",
        "2",
        "-i",
        audio_path,
        "-vn",
        "-ac",
        "1",
        "-ar",
        "16000",
        "-f",
        "f32le",
        "pipe:1",
    ]
    proc = subprocess.run(
        cmd,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        creationflags=creation_flags,
    )
    if proc.returncode != 0 and not proc.stdout:
        err = proc.stderr.decode("utf-8", errors="replace").strip()
        raise RuntimeError(f"FFmpeg chunk decode failed at {offset_sec:.1f}s: {err}")
    return np.frombuffer(proc.stdout, dtype=np.float32)


def run_faster_whisper(
    audio_path: str,
    model_name: str,
    output_path: str,
    device: str,
    compute_type: str,
    word_timestamps: bool,
    batch_size: int = 8,
    language_mode: str = "hi",
):
    from faster_whisper import BatchedInferencePipeline, WhisperModel
    import faster_whisper.transcribe as fw_transcribe
    from faster_whisper.vad import VadOptions, get_speech_timestamps

    load_t0 = time.time()
    model, active_device, active_compute = load_faster_whisper_model(
        WhisperModel, model_name, device, compute_type
    )
    load_elapsed = round(time.time() - load_t0, 2)
    lang_code, task_mode, use_multilingual, initial_prompt = resolve_language_options(
        language_mode, model_name
    )
    if language_mode.strip().lower() == "en" and "turbo" in (model_name or "").lower():
        emit({
            "type": "status",
            "message": (
                "Note: large-v3-turbo has limited non-English -> English translation; "
                "use Large-v3 or Small for translating non-English speech to English."
            ),
        })
    use_batched = active_device == "cuda"
    # Rust sizes larger batches for int8_float16. A fallback precision can
    # require additional workspace, so keep its previous ceiling.
    if use_batched and active_compute != "int8_float16":
        batch_size = min(batch_size, 8)
    emit({
        "type": "status",
        "message": (
            f"Engine ready ({load_elapsed}s): faster-whisper device={active_device}, "
            f"compute_type={active_compute}, batched={use_batched} "
            f"(batch_size={batch_size if use_batched else 1}, vad=True, "
            f"word_timestamps=True, language={lang_code or 'auto'}, task={task_mode}, mode={language_mode})"
        ),
    })

    segments_list = []
    seen_segment_keys: set[tuple[float, float, str]] = set()
    max_progress_pct = 0.0
    start_time = time.time()
    batched_pipeline = None

    try:
        # English on large-v3-turbo uses greedy decoding (beam=1, matching OpenAI's default)
        # for ~15-30% faster transcription with lower GPU/CPU load; keep beam=3 for Hindi/Hinglish.
        lang_key = (language_mode or "en").strip().lower()
        beam_size = 1 if lang_key == "en" else 3
        transcribe_kwargs = dict(
            language=lang_code,
            task=task_mode,
            beam_size=beam_size,
            word_timestamps=True,
            multilingual=use_multilingual,
            initial_prompt=initial_prompt,
            vad_filter=True,
            vad_parameters=dict(min_silence_duration_ms=500),
            condition_on_previous_text=False,
            repetition_penalty=1.1,
            no_repeat_ngram_size=3,
        )
        if use_batched:
            batched_pipeline = BatchedInferencePipeline(model=model)

        probed_duration = probe_audio_duration(audio_path)

        def emit_transcribed_segments(seg_iter, chunk_offset_sec: float, total_dur: float) -> None:
            nonlocal max_progress_pct
            for segment in seg_iter:
                filtered_spans = _split_and_filter_segment_words(
                    segment, chunk_offset_sec, language_mode, use_multilingual
                )
                for seg_start, seg_end, text_clean, words_payload in filtered_spans:
                    dedupe_key = (round(seg_start, 2), round(seg_end, 2), text_clean)
                    if dedupe_key in seen_segment_keys:
                        continue
                    if segments_list:
                        prev = segments_list[-1]
                        if prev["text"] == text_clean and abs(prev["start"] - round(seg_start, 2)) < 0.25:
                            continue
                    seen_segment_keys.add(dedupe_key)

                    seg_id = len(segments_list) + 1
                    seg_data = build_segment_payload(seg_id, seg_start, seg_end, text_clean, words_payload)
                    segments_list.append(seg_data)
                    max_progress_pct = emit_segment_progress(
                        seg_data, total_dur, start_time, max_progress_pct
                    )

        if probed_duration > CHUNK_THRESHOLD_SEC:
            num_chunks = max(1, math.ceil(probed_duration / CHUNK_DURATION_SEC))
            total_duration = probed_duration
            info_emitted = False
            vad_chunk_length = getattr(model.feature_extractor, "chunk_length", 30) or 30
            initial_wait = later_wait = transcribe_secs = 0.0
            vad_hits = 0

            eco_active = False
            eco_allowed = True

            def decode_chunk_with_vad(offset_sec: float, duration_sec: float):
                nonlocal eco_active, eco_allowed
                # Run startup at normal speed. Only lower priority for lookahead.
                if offset_sec > 0 and eco_allowed and not eco_active:
                    eco_active = _prefetch_efficiency(True)
                    if not eco_active:
                        eco_allowed = False
                elif eco_active and not eco_allowed:
                    _prefetch_efficiency(False)
                    eco_active = False
                audio = decode_audio_chunk_f32(audio_path, offset_sec, duration_sec)
                speech_ts = None
                if use_batched and audio.size > 0:
                    try:
                        # Match BatchedInferencePipeline.transcribe's VadOptions exactly.
                        vad_opts = VadOptions(
                            min_silence_duration_ms=500,
                            max_speech_duration_s=vad_chunk_length,
                        )
                        speech_ts = get_speech_timestamps(audio, vad_opts)
                    except Exception:
                        speech_ts = None
                return audio, speech_ts

            # Keep one decoder and a bounded queue. Extra RAM can absorb
            # variations in decoding time without extra simultaneous VAD jobs.
            depth = 2 if os.getenv("CLIPDIVE_PREFETCH") == "2" else 1
            with ThreadPoolExecutor(max_workers=1) as prefetch_pool:
                def prepare(index):
                    offset = index * CHUNK_DURATION_SEC
                    length = min(CHUNK_DURATION_SEC, max(1.0, total_duration - offset))
                    return prefetch_pool.submit(decode_chunk_with_vad, offset, length)

                pending = {i: prepare(i) for i in range(min(depth, num_chunks))}

                for chunk_idx in range(num_chunks):
                    chunk_offset = chunk_idx * CHUNK_DURATION_SEC
                    chunk_len = min(CHUNK_DURATION_SEC, max(1.0, total_duration - chunk_offset))
                    wait_start = time.perf_counter()
                    chunk_audio, prefetched_vad = pending.pop(chunk_idx).result()
                    if chunk_idx == 0:
                        initial_wait = time.perf_counter() - wait_start
                    else:
                        waited = time.perf_counter() - wait_start
                        later_wait += waited
                        if waited > 0.35:
                            # Avoid starving GPU inference when decoding falls behind.
                            eco_allowed = False

                    if chunk_idx + depth < num_chunks:
                        pending[chunk_idx + depth] = prepare(chunk_idx + depth)

                    emit({
                        "type": "status",
                        "message": (
                            f"Transcribing chunk {chunk_idx + 1}/{num_chunks} "
                            f"({format_timestamp(chunk_offset)} -> {format_timestamp(chunk_offset + chunk_len)}"
                            f"{', vad_prefetched' if prefetched_vad is not None else ''})..."
                        ),
                    })

                    if chunk_audio.size == 0:
                        del chunk_audio, prefetched_vad
                        continue

                    chunk_start = time.perf_counter()
                    if use_batched:
                        if prefetched_vad is not None:
                            # Reuse prefetched Silero VAD timestamps so faster-whisper still runs
                            # collect_chunks and restore_speech_timestamps identically without running VAD twice.
                            orig_get_speech_ts = fw_transcribe.get_speech_timestamps

                            def _use_prefetched_vad(audio, vad_options=None, sampling_rate=16000, **kw):
                                nonlocal vad_hits
                                if audio is chunk_audio:
                                    vad_hits += 1
                                    return prefetched_vad
                                return orig_get_speech_ts(
                                    audio, vad_options=vad_options, sampling_rate=sampling_rate, **kw
                                )

                            fw_transcribe.get_speech_timestamps = _use_prefetched_vad
                            try:
                                segments, info = batched_pipeline.transcribe(
                                    chunk_audio,
                                    batch_size=batch_size,
                                    **transcribe_kwargs,
                                )
                            finally:
                                fw_transcribe.get_speech_timestamps = orig_get_speech_ts
                        else:
                            segments, info = batched_pipeline.transcribe(
                                chunk_audio,
                                batch_size=batch_size,
                                **transcribe_kwargs,
                            )
                    else:
                        segments, info = model.transcribe(
                            chunk_audio,
                            **transcribe_kwargs,
                        )

                    if not info_emitted:
                        info_emitted = True
                        emit({
                            "type": "info",
                            "detected_language": reported_language_label(
                                language_mode, getattr(info, "language", lang_code)
                            ),
                            "language_probability": getattr(info, "language_probability", 1.0),
                            "duration": total_duration,
                            "active_device": active_device,
                            "compute_type": active_compute,
                        })

                    emit_transcribed_segments(segments, chunk_offset, total_duration)
                    transcribe_secs += time.perf_counter() - chunk_start
                    del chunk_audio, prefetched_vad

            emit({
                "type": "diagnostics",
                "message": (
                    f"Whisper timing: device={active_device}, precision={active_compute}, "
                    f"batch limit={batch_size if use_batched else 1}, beams={beam_size}, prefetch={depth}, "
                    f"first chunk wait={initial_wait:.2f}s, later audio waits={later_wait:.2f}s, "
                    f"transcription + alignment + output={transcribe_secs:.2f}s, "
                    f"reused speech detection={vad_hits}/{num_chunks}"
                ),
            })
            detected_lang = reported_language_label(language_mode, lang_code)
        else:
            emit({"type": "status", "message": "Transcribing audio..."})
            if use_batched:
                segments, info = batched_pipeline.transcribe(
                    audio_path,
                    batch_size=batch_size,
                    **transcribe_kwargs,
                )
            else:
                segments, info = model.transcribe(
                    audio_path,
                    **transcribe_kwargs,
                )

            total_duration = (
                info.duration
                if hasattr(info, "duration") and info.duration
                else probed_duration
            )
            detected_lang = reported_language_label(
                language_mode, getattr(info, "language", lang_code)
            )
            emit({
                "type": "info",
                "detected_language": detected_lang,
                "language_probability": info.language_probability,
                "duration": total_duration,
                "active_device": active_device,
                "compute_type": active_compute,
            })
            emit_transcribed_segments(segments, 0.0, total_duration)

        finalize_transcription(
            audio_path, output_path, detected_lang, total_duration, segments_list, start_time
        )
    finally:
        try:
            del batched_pipeline
        except Exception:
            pass
        try:
            del model
        except Exception:
            pass
        flush_gpu_memory()


def run_amd_torch_whisper(
    audio_path: str,
    model_name: str,
    output_path: str,
    backend_kind: str,
    word_timestamps: bool,
    language_mode: str = "hi",
):
    """Runs OpenAI Whisper on AMD ROCm (`cuda` HIP) or DirectML (`torch_directml`)."""
    import whisper

    if backend_kind == "rocm":
        try:
            import torch

            if torch.cuda.is_available():
                torch.cuda.set_per_process_memory_fraction(0.82)
        except Exception:
            pass
        device = "cuda"
        use_fp16 = True
        label = "AMD ROCm"
    else:
        import torch_directml

        device = torch_directml.device()
        use_fp16 = False
        label = "AMD DirectML"

    hf_or_ow_name = "turbo" if model_name == "large-v3-turbo" else model_name
    emit({"type": "status", "message": f"Loading Whisper ({model_name}) on {label}..."})
    model = whisper.load_model(hf_or_ow_name, device=device)
    emit({"type": "status", "message": f"Transcribing on {label}..."})

    lang_code, task_mode, _, initial_prompt = resolve_language_options(language_mode, model_name)
    start_time = time.time()
    try:
        result = model.transcribe(
            audio_path,
            fp16=use_fp16,
            language=lang_code,
            task=task_mode,
            initial_prompt=initial_prompt,
            condition_on_previous_text=False,
            word_timestamps=True,
            verbose=False,
        )
        lang = reported_language_label(language_mode, result.get("language"))
        raw_segs = result.get("segments") or []
        total_duration = float(raw_segs[-1]["end"]) if raw_segs else 0.0
        emit({
            "type": "info",
            "detected_language": lang,
            "language_probability": 1.0,
            "duration": total_duration,
        })

        segments_list = []
        for idx, s in enumerate(raw_segs, start=1):
            text_clean = normalize_transcript_for_language(
                (s.get("text") or "").strip(), language_mode
            )
            if not text_clean:
                continue
            words_payload = []
            for w in s.get("words") or []:
                w_text = normalize_transcript_for_language(
                    w.get("word") or "", language_mode
                )
                if not w_text:
                    continue
                ws = float(w.get("start") or s.get("start") or 0.0)
                we = float(w.get("end") or ws)
                words_payload.append({
                    "word": w_text,
                    "start": round(ws, 3),
                    "end": round(we, 3),
                    "start_formatted": format_timestamp(ws),
                    "end_formatted": format_timestamp(we),
                    "probability": round(float(w.get("probability") or 1.0), 3),
                })
            seg_data = build_segment_payload(
                idx, float(s.get("start") or 0.0), float(s.get("end") or 0.0), text_clean, words_payload
            )
            segments_list.append(seg_data)
            emit_segment_progress(seg_data, total_duration, start_time)

        finalize_transcription(
            audio_path, output_path, lang, total_duration, segments_list, start_time
        )
    finally:
        try:
            del model
        except Exception:
            pass
        flush_gpu_memory()


def run_onnx_directml_whisper(
    audio_path: str,
    model_name: str,
    output_path: str,
    word_timestamps: bool,
    language_mode: str = "hi",
):
    """Runs Whisper via ONNX Runtime DirectML (`DmlExecutionProvider`) when `optimum.onnxruntime` is available."""
    from optimum.onnxruntime import ORTModelForSpeechSeq2Seq
    from transformers import AutoProcessor, pipeline

    model_map = {
        "large-v3-turbo": "onnx-community/whisper-large-v3-turbo",
        "large-v3": "openai/whisper-large-v3",
        "small": "openai/whisper-small",
        "medium": "openai/whisper-medium",
    }
    repo_id = model_map.get(model_name, "openai/whisper-small")
    emit({"type": "status", "message": f"Loading {model_name} on DirectML (ONNX Runtime)..."})

    model = ORTModelForSpeechSeq2Seq.from_pretrained(repo_id, provider="DmlExecutionProvider")
    processor = AutoProcessor.from_pretrained(repo_id)
    asr = pipeline(
        "automatic-speech-recognition",
        model=model,
        tokenizer=processor.tokenizer,
        feature_extractor=processor.feature_extractor,
        return_timestamps="word" if word_timestamps else True,
    )

    emit({"type": "status", "message": "Transcribing via DirectML ExecutionProvider..."})
    start_time = time.time()
    out = asr(audio_path)
    chunks = out.get("chunks") or []
    total_duration = 0.0
    if chunks:
        last_ts = chunks[-1].get("timestamp") or (0.0, 0.0)
        total_duration = float(last_ts[1] or last_ts[0] or 0.0)

    reported_onnx_lang = reported_language_label(language_mode, None)
    emit({
        "type": "info",
        "detected_language": reported_onnx_lang,
        "language_probability": 1.0,
        "duration": total_duration,
    })

    segments_list = []
    if chunks:
        for idx, ch in enumerate(chunks, start=1):
            text_clean = normalize_transcript_for_language(
                (ch.get("text") or "").strip(), language_mode
            )
            if not text_clean:
                continue
            ts = ch.get("timestamp") or (0.0, 0.0)
            s_sec = float(ts[0] or 0.0)
            e_sec = float(ts[1] or s_sec)
            seg_data = build_segment_payload(idx, s_sec, e_sec, text_clean, [])
            segments_list.append(seg_data)
            emit_segment_progress(seg_data, total_duration, start_time)
    elif (out.get("text") or "").strip():
        txt = normalize_transcript_for_language(out["text"].strip(), language_mode)
        seg_data = build_segment_payload(1, 0.0, total_duration, txt, [])
        segments_list.append(seg_data)
        emit_segment_progress(seg_data, total_duration, start_time)

    finalize_transcription(
        audio_path, output_path, reported_onnx_lang, total_duration, segments_list, start_time
    )


def run_whisper_cpp_vulkan(
    cli_bin: str,
    audio_path: str,
    model_name: str,
    output_path: str,
    language_mode: str = "hi",
):
    """Runs whisper.cpp CLI (Vulkan GPU acceleration) if a ggml model + binary are present."""
    script_dir = os.path.dirname(os.path.abspath(__file__))
    model_candidates = [
        os.path.join(script_dir, f"ggml-{model_name}.bin"),
        os.path.join(script_dir, "models", f"ggml-{model_name}.bin"),
    ]
    ggml_path = next((p for p in model_candidates if os.path.isfile(p)), None)
    if not ggml_path:
        raise RuntimeError(f"whisper.cpp ggml-{model_name}.bin model not found")

    emit({"type": "status", "message": f"Running whisper.cpp Vulkan ({model_name})..."})
    start_time = time.time()
    with tempfile.TemporaryDirectory(prefix="ytt_wcpp_") as tmp:
        wav_path = os.path.join(tmp, "input_16k.wav")
        subprocess.run(
            ["ffmpeg", "-y", "-v", "quiet", "-i", audio_path, "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", wav_path],
            check=True,
        )
        lang_code, task_mode, _, initial_prompt = resolve_language_options(language_mode, model_name)
        out_prefix = os.path.join(tmp, "out")
        wcpp_cmd = [
            cli_bin,
            "-m",
            ggml_path,
            "-f",
            wav_path,
            "-l",
            lang_code or "auto",
            "-oj",
            "-of",
            out_prefix,
        ]
        if task_mode == "translate":
            wcpp_cmd.append("-tr")
        if initial_prompt:
            wcpp_cmd.extend(["--prompt", initial_prompt])
        subprocess.run(wcpp_cmd, check=True)
        with open(f"{out_prefix}.json", "r", encoding="utf-8") as f:
            data = json.load(f)

        raw_segs = data.get("transcription") or []
        total_duration = 0.0
        if raw_segs:
            total_duration = float(raw_segs[-1].get("offsets", {}).get("to", 0)) / 1000.0

        reported_wcpp_lang = reported_language_label(
            language_mode, data.get("result", {}).get("language")
        )
        emit({
            "type": "info",
            "detected_language": reported_wcpp_lang,
            "language_probability": 1.0,
            "duration": total_duration,
        })

        segments_list = []
        for idx, s in enumerate(raw_segs, start=1):
            text_clean = normalize_transcript_for_language(
                (s.get("text") or "").strip(), language_mode
            )
            if not text_clean:
                continue
            off = s.get("offsets") or {}
            s_sec = float(off.get("from", 0)) / 1000.0
            e_sec = float(off.get("to", s_sec * 1000.0)) / 1000.0
            seg_data = build_segment_payload(idx, s_sec, e_sec, text_clean, [])
            segments_list.append(seg_data)
            emit_segment_progress(seg_data, total_duration, start_time)

        finalize_transcription(
            audio_path,
            output_path,
            reported_wcpp_lang,
            total_duration,
            segments_list,
            start_time,
        )


def build_segment_payload(seg_id: int, seg_start: float, seg_end: float, text_clean: str, words_payload: list) -> dict:
    return {
        "id": seg_id,
        "start": round(seg_start, 2),
        "end": round(seg_end, 2),
        "start_formatted": format_timestamp(seg_start),
        "end_formatted": format_timestamp(seg_end),
        "start_detailed": format_timestamp_detailed(seg_start),
        "end_detailed": format_timestamp_detailed(seg_end),
        "text": text_clean,
        "words": words_payload,
    }


def emit_segment_progress(
    seg_data: dict,
    total_duration: float,
    start_time: float,
    prev_max_pct: float = 0.0,
) -> float:
    elapsed_time = max(0.01, time.time() - start_time)
    current_sec = seg_data["end"]
    raw_pct = (current_sec / total_duration * 100.0) if total_duration > 0 else 0.0
    pct = round(max(prev_max_pct, min(100.0, max(0.0, raw_pct))), 1)
    speed_factor = round(current_sec / elapsed_time, 2)

    emit({
        "type": "segment",
        "id": seg_data["id"],
        "start": seg_data["start"],
        "end": seg_data["end"],
        "start_formatted": seg_data["start_formatted"],
        "end_formatted": seg_data["end_formatted"],
        "text": seg_data["text"],
        "words": seg_data["words"],
        "progress_pct": pct,
        "current_sec": round(current_sec, 2),
        "total_duration": round(total_duration, 2),
        "elapsed_time": round(elapsed_time, 1),
        "speed_factor": speed_factor,
    })
    return pct


def finalize_transcription(
    audio_path: str,
    output_path: str,
    detected_language: str | None,
    total_duration: float,
    segments_list: list,
    start_time: float,
) -> None:
    result_payload = {
        "audio_file": audio_path,
        "detected_language": detected_language,
        "total_duration": total_duration,
        "formatted_duration": format_timestamp(total_duration),
        "segments_count": len(segments_list),
        "processing_seconds": round(time.time() - start_time, 2),
        "segments": segments_list,
    }

    if output_path:
        out_dir = os.path.dirname(os.path.abspath(output_path))
        if out_dir and not os.path.exists(out_dir):
            os.makedirs(out_dir, exist_ok=True)
        with open(output_path, "w", encoding="utf-8") as f:
            json.dump(result_payload, f, ensure_ascii=False, indent=2)

    emit({
        "type": "done",
        "segments_count": len(segments_list),
        "total_duration": total_duration,
        "output_file": output_path,
    })


def main():
    parser = argparse.ArgumentParser(description="Cross-Vendor Whisper Transcribe Worker")
    parser.add_argument("--audio", required=True, help="Path to input audio file")
    parser.add_argument("--model", default="large-v3-turbo", help="Whisper model size (large-v3-turbo, large-v3, small)")
    parser.add_argument("--output", default="", help="Path to write output JSON")
    parser.add_argument("--device", default="auto", help="Device hint (auto, cuda, amd, rocm, directml, vulkan, cpu)")
    parser.add_argument("--compute_type", default="int8_float16", help="Compute type (int8_float16, float16, int8)")
    parser.add_argument("--batch_size", type=int, default=8, help="BatchedInferencePipeline batch size on GPU")
    parser.add_argument("--language", default="en", help="Language mode (en, hinglish, hi)")
    parser.add_argument(
        "--word_timestamps",
        action="store_true",
        default=True,
        help="Include per-word timestamps (enabled by default)",
    )
    args = parser.parse_args()

    audio_path = os.path.abspath(args.audio)
    if not os.path.exists(audio_path):
        emit({"type": "error", "message": f"Audio file not found: {audio_path}"})
        sys.exit(1)

    req_device = (args.device or "cuda").lower()
    if req_device == "cuda":
        # CTranslate2 imports optional conversion backends. Whisper inference
        # only needs its own CUDA engine, so avoid loading a second GPU stack.
        sys.modules.setdefault("torch", None)
    diag = check_cuda_diagnostics()
    emit({
        "type": "status",
        "message": (
            f"Startup CUDA check: ct2_cuda_devices={diag['ctranslate2_cuda_devices']}, "
            f"requested_device={req_device}, compute_type={args.compute_type}, language={args.language}"
        ),
    })

    try:
        # 1. NVIDIA CUDA via faster-whisper
        if req_device in ("auto", "cuda"):
            if has_nvidia_cuda(diag):
                if importlib.util.find_spec("faster_whisper") is not None:
                    run_faster_whisper(
                        audio_path,
                        args.model,
                        args.output,
                        "cuda",
                        args.compute_type,
                        args.word_timestamps,
                        batch_size=max(1, args.batch_size),
                        language_mode=args.language,
                    )
                    return
            if req_device == "cuda":
                raise RuntimeError("CUDA transcription unavailable. Check the NVIDIA driver and faster-whisper installation.")

        # 2. AMD GPU acceleration (ROCm -> whisper.cpp Vulkan -> DirectML)
        if req_device in ("auto", "amd", "rocm", "directml", "vulkan"):
            if has_rocm() and importlib.util.find_spec("whisper") is not None:
                try:
                    run_amd_torch_whisper(
                        audio_path, args.model, args.output, "rocm", args.word_timestamps, args.language
                    )
                    return
                except Exception as e:
                    emit({"type": "warning", "message": f"ROCm fallback triggered: {e}"})

            wcpp = find_whisper_cpp_cli()
            if wcpp is not None:
                try:
                    run_whisper_cpp_vulkan(
                        wcpp, audio_path, args.model, args.output, args.language
                    )
                    return
                except Exception as e:
                    emit({"type": "warning", "message": f"whisper.cpp Vulkan fallback: {e}"})

            if has_torch_directml() and importlib.util.find_spec("whisper") is not None:
                try:
                    run_amd_torch_whisper(
                        audio_path, args.model, args.output, "directml", args.word_timestamps, args.language
                    )
                    return
                except Exception as e:
                    emit({"type": "warning", "message": f"DirectML (torch) fallback: {e}"})

            if has_directml_ort() and importlib.util.find_spec("optimum") is not None:
                try:
                    run_onnx_directml_whisper(
                        audio_path, args.model, args.output, args.word_timestamps, args.language
                    )
                    return
                except Exception as e:
                    emit({"type": "warning", "message": f"DirectML (ONNX) fallback: {e}"})

        if req_device in ("amd", "directml", "vulkan", "rocm"):
            raise RuntimeError("No supported AMD speech engine available. Check GPU drivers and DirectML.")

        if req_device != "cpu":
            raise RuntimeError("No GPU speech engine available. Check drivers and run ClipDive setup.")

        # CPU transcription is reserved for machines explicitly using CPU mode.
        if importlib.util.find_spec("faster_whisper") is not None:
            run_faster_whisper(
                audio_path,
                args.model,
                args.output,
                "cpu",
                "int8",
                args.word_timestamps,
                batch_size=1,
                language_mode=args.language,
            )
            return

        emit({
            "type": "error",
            "message": "No supported Whisper backend installed (install faster-whisper or onnxruntime-directml).",
        })
        sys.exit(1)

    except Exception as e:
        flush_gpu_memory()
        emit({"type": "error", "message": f"Transcription error: {str(e)}"})
        sys.exit(1)


if __name__ == "__main__":
    main()
