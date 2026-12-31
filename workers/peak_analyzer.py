"""Stream mono audio, measuring 100 ms energy on CUDA when available."""
import json
import subprocess
import sys
import numpy as np


def emit(**data):
    print(json.dumps(data), flush=True)


def cuda_energy():
    # Use the CUDA 12 runtime already supplied for speech recognition.
    # Each batch computes 600 independent dot products of 800 samples.
    import ctypes as ct
    import os
    from pathlib import Path
    base = Path(os.environ["CLIPDIVE_DATA_DIR"]) / "speaker_gpu" / "nvidia"
    runtime = ct.WinDLL(str(base / "cuda_runtime/bin/cudart64_12.dll"))
    blas = ct.WinDLL(str(base / "cublas/bin/cublas64_12.dll"))

    def check(code):
        if code:
            raise RuntimeError(f"CUDA operation failed ({code})")

    ptr = ct.c_void_p
    handle, audio, output = ptr(), ptr(), ptr()
    check(blas.cublasCreate_v2(ct.byref(handle)))
    check(runtime.cudaMalloc(ct.byref(audio), ct.c_size_t(600 * 800 * 4)))
    check(runtime.cudaMalloc(ct.byref(output), ct.c_size_t(600 * 4)))
    alpha, beta = ct.c_float(1 / 800), ct.c_float(0)
    stride = ct.c_longlong

    def compute(frames):
        frames = np.ascontiguousarray(frames, dtype=np.float32)
        count, width = frames.shape
        if width != 800 or not 1 <= count <= 600:
            raise ValueError("Invalid frame batch")
        values = np.empty(count, dtype=np.float32)
        check(runtime.cudaMemcpy(audio, ptr(frames.ctypes.data), ct.c_size_t(frames.nbytes), 1))
        check(blas.cublasSgemmStridedBatched(
            handle, 1, 0, 1, 1, width, ct.byref(alpha),
            audio, width, stride(width), audio, width, stride(width),
            ct.byref(beta), output, 1, stride(1), count))
        check(runtime.cudaMemcpy(ptr(values.ctypes.data), output, ct.c_size_t(values.nbytes), 2))
        return values

    # The short-lived worker owns the context and releases it on exit.
    return compute


def scan(ffmpeg, path, gpu):
    compute = None
    if gpu:
        try:
            compute = cuda_energy()
        except Exception:
            try:
                import torch
                if torch.cuda.is_available():
                    def compute(frames):
                        return torch.from_numpy(frames).to("cuda").square().mean(dim=1).cpu().numpy()
            except Exception:
                pass
    levels = []
    command = [ffmpeg, "-nostdin", "-v", "error", "-threads", "2", "-i", path,
               "-map", "0:a:0", "-vn", "-ac", "1", "-ar", "8000", "-f", "s16le", "-"]
    with subprocess.Popen(command, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                          creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0)) as proc:
        while block := proc.stdout.read(2 * 8000 * 60):
            samples = np.frombuffer(block, dtype="<i2").astype(np.float32) / 32768
            if samples.size % 800:
                samples = np.pad(samples, (0, 800 - samples.size % 800))
            frames = samples.reshape(-1, 800)
            energy = None
            if compute is not None:
                try:
                    energy = compute(frames)
                except Exception:
                    compute = None
            if energy is None:
                energy = np.mean(frames * frames, axis=1)
            levels.append(energy)
            emit(seconds=len(levels) * 60)
        if proc.wait() or not levels:
            raise RuntimeError("Audio decoding failed")
    db = 10 * np.log10(np.maximum(np.concatenate(levels), 1e-10))
    # Smooth brief clicks. Compare each crest with the surrounding 30 seconds.
    smooth = np.convolve(np.pad(db, 1, mode="edge"), [0.25, 0.5, 0.25], mode="valid")
    maxima = np.flatnonzero((smooth >= -36) & (smooth >= np.r_[-101, smooth[:-1]])
                            & (smooth > np.r_[smooth[1:], -101]))
    candidates = []
    for i in maxima:
        local = smooth[max(0, i - 150):i + 151]
        rise = float(smooth[i]) - max(-48, float(np.median(local)))
        if rise >= 5:
            score = min(rise, 24) * 0.65 + (36 + float(smooth[i])) * 0.35
            candidates.append((score, int(i), rise))
    blocked = np.zeros(len(db), dtype=bool)
    peaks = []
    for score, i, rise in sorted(candidates, reverse=True):
        if blocked[i]:
            continue
        blocked[max(0, i - 300):i + 301] = True
        peaks.append([i / 10 + 0.05, round(min(score / 28.2, 1), 3), round(rise, 1)])
    emit(provider="CUDA" if compute is not None else "CPU", peaks=peaks)


if __name__ == "__main__":
    scan(sys.argv[1], sys.argv[2], sys.argv[3] == "cuda")
