"""Prepare the same local caches that the ClipDive workers use, during setup."""
import argparse
import os
from pathlib import Path
import subprocess
import sys


def verify_speech(name: str, offline: bool) -> None:
    from faster_whisper.utils import download_model

    print(f"Checking Whisper {name}...", flush=True)
    for local_only in ([True] if offline else [True, False]):
        try:
            folder = Path(download_model(name, local_files_only=local_only))
            if (folder / "model.bin").stat().st_size > 1_000_000 and any(
                f.stat().st_size > 0 for f in folder.glob("vocabulary.*")
            ) and all(
                (folder / f).stat().st_size > 0
                for f in ("config.json", "tokenizer.json")
            ):
                return
        except Exception:
            if offline or not local_only:
                raise
        if local_only and not offline:
            print(f"Downloading Whisper {name}...", flush=True)
    raise RuntimeError(f"Incomplete Whisper cache for {name}")


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--check", action="store_true", help="Verify offline without downloading")
    parser.add_argument("--cuda", action="store_true")
    args = parser.parse_args()
    import speaker_diarizer

    if args.check:
        speaker = Path(os.environ["CLIPDIVE_MODELS_DIR"]) / speaker_diarizer.DEFAULT_MODEL_NAME
        if not speaker.is_file():
            raise RuntimeError("Missing local voiceprint model")
    else:
        speaker = speaker_diarizer.ensure_speaker_model()
        if not speaker:
            raise RuntimeError("Voiceprint model installation failed")

    if args.cuda:
        # The two workers use different ONNX/cuDNN libraries. Check them in
        # separate processes, just as they run during real transcription.
        subprocess.run([
            sys.executable, "-B", "-c",
            "import sys; sys.path.insert(0, sys.argv[1]); "
            "from speaker_diarizer import create_ort_session; "
            "print('Voice identification ready on', create_ort_session(sys.argv[2])[1])",
            str(Path(__file__).parent), str(speaker),
        ], check=True)
        sys.modules.setdefault("torch", None)
        import ctranslate2

        if ctranslate2.get_cuda_device_count() < 1:
            raise RuntimeError("CTranslate2 cannot access CUDA. Check the NVIDIA driver.")
        # Exercise the actual DLL loader without loading a multi-GB model.
        if os.name == "nt":
            import ctypes
            ctypes.WinDLL("cublas64_12.dll", winmode=0)

    for name in ("large-v3-turbo", "large-v3", "small"):
        verify_speech(name, args.check)
    print("Speech models ready.", flush=True)


if __name__ == "__main__":
    main()
