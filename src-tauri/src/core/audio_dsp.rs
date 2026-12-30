use std::f32::consts::PI;
use std::io::{BufRead, BufReader, Read};
use std::path::Path;
use std::process::Stdio;
use std::sync::Arc;
use std::thread;
use serde_json::Value;

use crate::core::bin_manager::{ffmpeg_command, python_command};
use crate::core::whisper_worker::resolve_peak_analyzer_script;
use crate::logger::AppLogger;
use crate::models::{apply_low_priority_no_window, format_hms, AudioPeak, CancellationToken};

const SAMPLE_RATE: usize = 16_000;
const STEREO_CHANNELS: usize = 2;
const BYTES_PER_SAMPLE: usize = 2;
const WINDOW_SEC: f64 = 0.5;
const SAMPLES_PER_WINDOW: usize = 8_000; // 0.5 s @ 16 kHz per channel
const FFT_SIZE: usize = 8_192; // Next power of 2 >= SAMPLES_PER_WINDOW (1.953 Hz/bin)
const STEREO_FRAME_BYTES: usize = STEREO_CHANNELS * BYTES_PER_SAMPLE;
const STEREO_BYTES_PER_WINDOW: usize = SAMPLES_PER_WINDOW * STEREO_FRAME_BYTES;
const MONO_BYTES_PER_WINDOW: usize = SAMPLES_PER_WINDOW * BYTES_PER_SAMPLE;
const MIN_TAIL_FRAMES: usize = 160;
const SPEECH_BAND_LOW_HZ: f32 = 300.0;
const SPEECH_BAND_HIGH_HZ: f32 = 3_400.0;
const PEAK_CONSOLIDATION_GAP_SEC: f64 = 8.0;

#[derive(Debug, Clone, Copy)]
struct SpeechBandMetrics {
    /// Ratio of 300-3400 Hz power to total non-DC spectrum power (0.0..=1.0).
    ratio: f32,
    /// Parseval-normalized mean-square energy in the 300-3400 Hz speech band.
    #[allow(dead_code)]
    energy: f32,
}

/// Reusable iterative radix-2 Cooley-Tukey FFT analyzer with precomputed Hann window,
/// bit-reversal indices, and twiddle factors. Zero allocations per audio window.
struct Radix2SpeechFft {
    n: usize,
    sample_rate: usize,
    bit_rev: Vec<usize>,
    twiddle_cos: Vec<f32>,
    twiddle_sin: Vec<f32>,
    hann: Vec<f32>,
    hann_sum_sq: f32,
    speech_bin_start: usize,
    speech_bin_end: usize,
    re: Vec<f32>,
    im: Vec<f32>,
}

impl Radix2SpeechFft {
    fn new(fft_size: usize, window_len: usize, sample_rate: usize) -> Self {
        assert!(fft_size.is_power_of_two() && fft_size >= 2);
        assert!(window_len <= fft_size && window_len >= 2);

        let log_n = fft_size.trailing_zeros();
        let bit_rev: Vec<usize> = (0..fft_size)
            .map(|i| i.reverse_bits() >> (usize::BITS - log_n))
            .collect();

        let half = fft_size / 2;
        let mut twiddle_cos = Vec::with_capacity(half);
        let mut twiddle_sin = Vec::with_capacity(half);
        let angle_step = -2.0 * PI / fft_size as f32;
        for m in 0..half {
            let angle = angle_step * m as f32;
            let (s, c) = angle.sin_cos();
            twiddle_cos.push(c);
            twiddle_sin.push(s);
        }

        let denom = (window_len - 1) as f32;
        let mut hann = Vec::with_capacity(window_len);
        let mut hann_sum_sq = 0.0f32;
        for i in 0..window_len {
            let w = 0.5 * (1.0 - (2.0 * PI * i as f32 / denom).cos());
            hann_sum_sq += w * w;
            hann.push(w);
        }

        let bin_hz = sample_rate as f32 / fft_size as f32;
        let speech_bin_start = (SPEECH_BAND_LOW_HZ / bin_hz).ceil().max(1.0) as usize;
        let speech_bin_end = ((SPEECH_BAND_HIGH_HZ / bin_hz).floor() as usize).min(half);

        Self {
            n: fft_size,
            sample_rate,
            bit_rev,
            twiddle_cos,
            twiddle_sin,
            hann,
            hann_sum_sq: hann_sum_sq.max(1e-8),
            speech_bin_start,
            speech_bin_end,
            re: vec![0.0; fft_size],
            im: vec![0.0; fft_size],
        }
    }

    fn compute_speech_band(&mut self, samples: &[f32]) -> SpeechBandMetrics {
        let n = self.n;
        let copy_len = samples.len().min(self.hann.len());

        // Clear working buffers and load Hann-windowed samples in bit-reversed order.
        self.re.fill(0.0);
        self.im.fill(0.0);
        for i in 0..copy_len {
            let dst = self.bit_rev[i];
            self.re[dst] = samples[i] * self.hann[i];
        }

        // Iterative Cooley-Tukey butterfly stages.
        let mut len = 2usize;
        while len <= n {
            let half = len / 2;
            let step = n / len;
            let mut base = 0usize;
            while base < n {
                for k in 0..half {
                    let tw_idx = k * step;
                    let wr = self.twiddle_cos[tw_idx];
                    let wi = self.twiddle_sin[tw_idx];

                    let i0 = base + k;
                    let i1 = i0 + half;

                    let u_re = self.re[i0];
                    let u_im = self.im[i0];
                    let v_re = self.re[i1];
                    let v_im = self.im[i1];

                    let t_re = wr * v_re - wi * v_im;
                    let t_im = wr * v_im + wi * v_re;

                    self.re[i0] = u_re + t_re;
                    self.im[i0] = u_im + t_im;
                    self.re[i1] = u_re - t_re;
                    self.im[i1] = u_im - t_im;
                }
                base += len;
            }
            len <<= 1;
        }

        let nyquist = n / 2;
        let mut speech_power = 0.0f64;
        let mut total_power = 0.0f64;
        for k in 1..=nyquist {
            let r = self.re[k] as f64;
            let im = self.im[k] as f64;
            let p = r * r + im * im;
            total_power += p;
            if k >= self.speech_bin_start && k <= self.speech_bin_end {
                speech_power += p;
            }
        }

        let ratio = (speech_power / (total_power + 1e-8)).clamp(0.0, 1.0) as f32;
        // Single-sided Parseval normalization: approximates mean-square energy in [300, 3400] Hz.
        let energy = (2.0 * speech_power / (n as f64 * self.hann_sum_sq as f64)) as f32;
        let _ = self.sample_rate;

        SpeechBandMetrics { ratio, energy }
    }
}

/// Computes `mid_rms`, `side_rms`, and `speech_band_metrics` from interleaved stereo s16le bytes.
fn compute_stereo_window_features(
    pcm_bytes: &[u8],
    frames: usize,
    mid_buf: &mut [f32],
    fft: &mut Radix2SpeechFft,
) -> (f32, f32, SpeechBandMetrics) {
    let mut mid_sq = 0.0f64;
    let mut side_sq = 0.0f64;

    for i in 0..frames {
        let off = i * STEREO_FRAME_BYTES;
        let left = i16::from_le_bytes([pcm_bytes[off], pcm_bytes[off + 1]]) as f32 / 32768.0;
        let right = i16::from_le_bytes([pcm_bytes[off + 2], pcm_bytes[off + 3]]) as f32 / 32768.0;
        let mid = 0.5 * (left + right);
        let side = 0.5 * (left - right);
        mid_buf[i] = mid;
        mid_sq += (mid as f64) * (mid as f64);
        side_sq += (side as f64) * (side as f64);
    }

    let inv_n = 1.0 / frames.max(1) as f64;
    let mid_rms = (mid_sq * inv_n).sqrt() as f32;
    let side_rms = (side_sq * inv_n).sqrt() as f32;
    let speech = if frames == SAMPLES_PER_WINDOW {
        fft.compute_speech_band(&mid_buf[..frames])
    } else {
        SpeechBandMetrics {
            ratio: 0.5,
            energy: mid_rms * mid_rms * 0.5,
        }
    };

    (mid_rms, side_rms, speech)
}

/// Separates center-panned dry streamer mic peaks from wide-stereo game explosions/music/NPC dialogue.
/// Matches `workers/peak_analyzer.py::score_streamer_windows`.
fn score_streamer_windows(
    mid_vals: &[f32],
    side_vals: &[f32],
    speech_vals: &[f32],
    window_sec: f64,
) -> (Vec<AudioPeak>, bool) {
    if mid_vals.is_empty() {
        return (Vec::new(), false);
    }

    let n = mid_vals.len() as f32;
    let avg_rms: f32 = mid_vals.iter().copied().sum::<f32>() / n;
    let var: f32 = mid_vals
        .iter()
        .map(|&r| {
            let d = r - avg_rms;
            d * d
        })
        .sum::<f32>()
        / n;
    let std_dev = var.sqrt().max(0.001);

    let active_cutoff = (avg_rms * 0.5).max(0.005);
    let mut active_side_ratios: Vec<f32> = mid_vals
        .iter()
        .zip(side_vals.iter())
        .filter_map(|(&m, &s)| {
            if m > active_cutoff {
                Some(s / (m + 1e-6))
            } else {
                None
            }
        })
        .collect();

    let median_side_ratio = if active_side_ratios.is_empty() {
        0.0
    } else {
        active_side_ratios.sort_by(|a, b| a.total_cmp(b));
        active_side_ratios[active_side_ratios.len() / 2]
    };
    let is_stereo_separated = median_side_ratio >= 0.06;

    let threshold = avg_rms + (1.85 * std_dev);
    let mut raw_peaks = Vec::new();

    for idx in 0..mid_vals.len() {
        let mid_r = mid_vals[idx];
        if mid_r <= threshold {
            continue;
        }

        let side_r = side_vals[idx];
        let speech_r = speech_vals[idx];
        let prev_r = if idx > 0 { mid_vals[idx - 1] } else { mid_r };
        let delta = mid_r - prev_r;

        // Center-mic isolation: 1.0 when L==R (pure center mic), ~0.5 when hard-panned/wide stereo, 0.0 out-of-phase.
        let center_iso = mid_r / (mid_r + side_r + 1e-6);
        let speech_norm = ((speech_r - 0.12) / 0.55).clamp(0.0, 1.0);

        let streamer_conf = if is_stereo_separated {
            let iso_norm = ((center_iso - 0.52) / 0.38).clamp(0.0, 1.0);
            let conf = (0.62 * iso_norm + 0.38 * speech_norm).clamp(0.0, 1.0);
            // Suppress wide-stereo game explosions, boss music, or reverberant NPC cutscenes.
            if center_iso < 0.60 && speech_r < 0.38 {
                continue;
            }
            if conf < 0.34 {
                continue;
            }
            conf
        } else {
            // Mono / dual-mono fallback: rely on vocal speech-band vs sub-bass/SFX rumble.
            let conf = (0.25 + 0.75 * speech_norm).clamp(0.0, 1.0);
            if speech_r < 0.14 {
                continue;
            }
            conf
        };

        let time_sec = (idx + 1) as f64 * window_sec;
        let burst_bonus = (delta / (std_dev * 2.5)).max(0.0) * 0.2;
        let intensity = (((mid_r - threshold) / (std_dev * 3.0)) + burst_bonus).clamp(0.1, 1.0);
        let peak_type = if streamer_conf >= 0.62 {
            if intensity > 0.72 {
                "Streamer Outburst / Reaction"
            } else {
                "Streamer Laughter / Hype"
            }
        } else if intensity > 0.72 {
            "High Energy Outburst / Scream"
        } else {
            "Laughter / Volume Spike"
        };

        raw_peaks.push(AudioPeak {
            timestamp_sec: (time_sec * 100.0).round() / 100.0,
            timestamp_formatted: format_hms(time_sec),
            intensity: (intensity * 1000.0).round() / 1000.0,
            peak_type: peak_type.to_string(),
            streamer_confidence: Some((streamer_conf * 1000.0).round() / 1000.0),
        });
    }

    (raw_peaks, is_stereo_separated)
}

/// Consolidates burst peaks occurring within `min_gap_sec` seconds, keeping the strongest peak.
fn consolidate_peaks(raw_peaks: Vec<AudioPeak>, min_gap_sec: f64) -> Vec<AudioPeak> {
    let mut consolidated: Vec<AudioPeak> = Vec::new();
    for peak in raw_peaks {
        if let Some(last) = consolidated.last_mut() {
            if (peak.timestamp_sec - last.timestamp_sec).abs() < min_gap_sec {
                if peak.intensity > last.intensity {
                    *last = peak;
                }
                continue;
            }
        }
        consolidated.push(peak);
    }
    consolidated
}

fn read_exact_or_eof(reader: &mut impl Read, buf: &mut [u8]) -> Result<usize, std::io::Error> {
    let mut bytes_read = 0;
    while bytes_read < buf.len() {
        match reader.read(&mut buf[bytes_read..]) {
            Ok(0) => break,
            Ok(n) => bytes_read += n,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e),
        }
    }
    Ok(bytes_read)
}

pub struct AudioDspAnalyzer;

impl AudioDspAnalyzer {
    pub fn new() -> Self {
        Self
    }

    /// Overlap the existing streaming audio scan with Whisper. Only the native
    /// decoder runs concurrently. The optional CUDA fallback waits for Whisper.
    pub fn during_transcription<T>(
        &self,
        audio: &Path,
        token: &Arc<CancellationToken>,
        cached: Vec<AudioPeak>,
        transcribe: impl FnOnce() -> Result<T, String>,
    ) -> Result<(T, f64, Vec<AudioPeak>, f64), String> {
        use std::time::Instant;
        if token.is_cancelled() {
            return Err("Cancelled by user".into());
        }
        if !cached.is_empty() {
            let start = Instant::now();
            return Ok((transcribe()?, start.elapsed().as_secs_f64(), cached, 0.0));
        }

        let scan_token = token.peak_scan_token();
        let silent = |_: f32, _: String| {};
        let (transcript, speech_secs, scan, mut scan_secs) = thread::scope(|scope| {
            let worker = scope.spawn(|| {
                let start = Instant::now();
                let peaks = self.run_rust_stereo_peaks(audio, &scan_token, &silent)
                    .or_else(|err| {
                        if scan_token.is_cancelled() { return Err(err); }
                        AppLogger::warn(format!("Stereo peak scan failed, using mono: {err}"));
                        self.run_rust_mono_peaks(audio, &scan_token, &silent)
                    });
                (peaks, start.elapsed().as_secs_f64())
            });
            let start = Instant::now();
            let speech = transcribe();
            let speech_secs = start.elapsed().as_secs_f64();
            if speech.is_err() { scan_token.cancel(); }
            let (peaks, scan_secs) = worker.join().map_err(|_| "Audio scan failed".to_string())?;
            Ok::<_, String>((speech?, speech_secs, peaks, scan_secs))
        })?;
        if token.is_cancelled() {
            return Err("Cancelled by user".into());
        }
        let peaks = match scan {
            Ok(peaks) => peaks,
            Err(err) => {
                let script = resolve_peak_analyzer_script();
                if !script.exists() { return Err(err); }
                AppLogger::warn(format!("Native peak scan failed, using GPU fallback: {err}"));
                let start = Instant::now();
                let peaks = self.run_python_cuda_peaks(&script, audio, token, &silent)?;
                scan_secs += start.elapsed().as_secs_f64();
                peaks
            }
        };
        AppLogger::info(format!("Audio scan: {scan_secs:.1}s, {} peaks (overlaps transcription)", peaks.len()));
        Ok((transcript, speech_secs, peaks, scan_secs))
    }

    fn run_rust_stereo_peaks<F>(
        &self,
        audio_path: &Path,
        cancel_token: &Arc<CancellationToken>,
        progress_callback: &F,
    ) -> Result<Vec<AudioPeak>, String>
    where
        F: Fn(f32, String),
    {
        progress_callback(
            10.0,
            "Decoding stereo 16 kHz PCM stream (FFmpeg -threads 1)...".to_string(),
        );
        AppLogger::emit_cmd_line(
            "CMD",
            "info",
            format!(
                "ffmpeg -v quiet -threads 1 -i \"{}\" -vn -ac 2 -ar 16000 -f s16le pipe:1",
                audio_path.display()
            ),
        );

        let mut cmd = ffmpeg_command();
        cmd.args(["-v", "quiet", "-threads", "1", "-i"])
            .arg(audio_path)
            .args(["-vn", "-ac", "2", "-ar", "16000", "-f", "s16le", "pipe:1"])
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        apply_low_priority_no_window(&mut cmd);

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("Failed to spawn ffmpeg for stereo audio DSP: {}", e))?;
        let _ = crate::core::job_object::assign_child_to_app_job(&child);

        cancel_token.set_child_pid(Some(child.id()));
        let mut stdout = child
            .stdout
            .take()
            .ok_or_else(|| "Failed to capture ffmpeg stereo stdout".to_string())?;

        progress_callback(
            30.0,
            "Computing stereo mid/side RMS & 300-3400 Hz speech-band FFT...".to_string(),
        );

        // Bounded single-window buffer (~32 KB PCM + ~32 KB f32 mid + ~200 KB FFT scratch).
        let mut buf = vec![0u8; STEREO_BYTES_PER_WINDOW];
        let mut mid_buf = vec![0.0f32; SAMPLES_PER_WINDOW];
        let mut fft = Radix2SpeechFft::new(FFT_SIZE, SAMPLES_PER_WINDOW, SAMPLE_RATE);

        let mut mid_vals: Vec<f32> = Vec::new();
        let mut side_vals: Vec<f32> = Vec::new();
        let mut speech_vals: Vec<f32> = Vec::new();
        let mut total_bytes_read = 0u64;
        let mut read_err: Option<String> = None;

        loop {
            if cancel_token.is_cancelled() {
                let _ = child.kill();
                let _ = child.wait();
                cancel_token.set_child_pid(None);
                return Err("Cancelled by user".to_string());
            }

            let bytes_read = match read_exact_or_eof(&mut stdout, &mut buf) {
                Ok(n) => n,
                Err(e) => {
                    read_err = Some(format!("FFmpeg stereo PCM read error: {}", e));
                    break;
                }
            };

            if bytes_read == 0 {
                break;
            }
            total_bytes_read += bytes_read as u64;

            let frames = bytes_read / STEREO_FRAME_BYTES;
            if frames == SAMPLES_PER_WINDOW || frames >= MIN_TAIL_FRAMES {
                let (mid_r, side_r, speech) =
                    compute_stereo_window_features(&buf, frames, &mut mid_buf, &mut fft);
                mid_vals.push(mid_r);
                side_vals.push(side_r);
                speech_vals.push(speech.ratio);
            }
        }

        let status = child
            .wait()
            .map_err(|e| format!("Failed to wait for ffmpeg stereo process: {}", e))?;
        cancel_token.set_child_pid(None);

        if cancel_token.is_cancelled() {
            return Err("Cancelled by user".to_string());
        }

        if let Some(err) = read_err {
            if total_bytes_read == 0 {
                return Err(err);
            }
            AppLogger::warn(err);
        }

        if !status.success() && total_bytes_read == 0 {
            return Err("FFmpeg failed to decode stereo 16 kHz PCM stream.".to_string());
        }

        if mid_vals.is_empty() {
            if !status.success() {
                return Err("FFmpeg stereo decode exited with error before producing a window.".to_string());
            }
            progress_callback(100.0, "Detected 0 hype audio peaks (Rust DSP).".to_string());
            return Ok(Vec::new());
        }

        progress_callback(
            80.0,
            "Scoring streamer mic isolation & consolidating hype peaks...".to_string(),
        );

        let (raw_peaks, is_stereo_separated) =
            score_streamer_windows(&mid_vals, &side_vals, &speech_vals, WINDOW_SEC);
        let consolidated = consolidate_peaks(raw_peaks, PEAK_CONSOLIDATION_GAP_SEC);

        let mode_label = if is_stereo_separated {
            "stereo mid/side + FFT"
        } else {
            "dual-mono + speech FFT"
        };
        progress_callback(
            100.0,
            format!(
                "Detected {} hype audio peaks (Rust {}).",
                consolidated.len(),
                mode_label
            ),
        );

        Ok(consolidated)
    }

    fn run_rust_mono_peaks<F>(
        &self,
        audio_path: &Path,
        cancel_token: &Arc<CancellationToken>,
        progress_callback: &F,
    ) -> Result<Vec<AudioPeak>, String>
    where
        F: Fn(f32, String),
    {
        progress_callback(
            10.0,
            "Decoding mono 16 kHz PCM stream (FFmpeg -threads 1)...".to_string(),
        );
        AppLogger::emit_cmd_line(
            "CMD",
            "info",
            format!(
                "ffmpeg -v quiet -threads 1 -i \"{}\" -vn -ac 1 -ar 16000 -f s16le pipe:1",
                audio_path.display()
            ),
        );

        let mut cmd = ffmpeg_command();
        cmd.args(["-v", "quiet", "-threads", "1", "-i"])
            .arg(audio_path)
            .args(["-vn", "-ac", "1", "-ar", "16000", "-f", "s16le", "pipe:1"])
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        apply_low_priority_no_window(&mut cmd);

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("Failed to spawn ffmpeg for mono audio DSP: {}", e))?;
        let _ = crate::core::job_object::assign_child_to_app_job(&child);

        cancel_token.set_child_pid(Some(child.id()));
        let mut stdout = child
            .stdout
            .take()
            .ok_or_else(|| "Failed to capture ffmpeg mono stdout".to_string())?;

        progress_callback(30.0, "Computing audio RMS loudness envelope...".to_string());

        let mut buf = vec![0u8; MONO_BYTES_PER_WINDOW];
        let mut rms_timeline: Vec<(f64, f32)> = Vec::new();
        let mut total_samples_processed = 0u64;

        loop {
            if cancel_token.is_cancelled() {
                let _ = child.kill();
                let _ = child.wait();
                cancel_token.set_child_pid(None);
                return Err("Cancelled by user".to_string());
            }

            let bytes_read = match read_exact_or_eof(&mut stdout, &mut buf) {
                Ok(n) => n,
                Err(_) => break,
            };

            if bytes_read == 0 {
                break;
            }

            let samples_in_chunk = bytes_read / BYTES_PER_SAMPLE;
            let mut sum_sq = 0.0f64;

            for i in 0..samples_in_chunk {
                let sample = i16::from_le_bytes([buf[i * 2], buf[i * 2 + 1]]) as f64 / 32768.0;
                sum_sq += sample * sample;
            }

            total_samples_processed += samples_in_chunk as u64;
            let rms = (sum_sq / samples_in_chunk.max(1) as f64).sqrt() as f32;
            let time_sec = total_samples_processed as f64 / SAMPLE_RATE as f64;
            rms_timeline.push((time_sec, rms));
        }

        let status = child
            .wait()
            .map_err(|e| format!("Failed to wait for ffmpeg mono process: {}", e))?;
        cancel_token.set_child_pid(None);

        if cancel_token.is_cancelled() {
            return Err("Cancelled by user".to_string());
        }

        if rms_timeline.is_empty() && !status.success() {
            return Err("FFmpeg failed to decode mono 16 kHz PCM stream.".to_string());
        }

        progress_callback(80.0, "Detecting excitement peaks and laughter bursts...".to_string());

        if rms_timeline.is_empty() {
            return Ok(Vec::new());
        }

        let count = rms_timeline.len() as f32;
        let avg_rms: f32 = rms_timeline.iter().map(|(_, r)| *r).sum::<f32>() / count;
        let variance: f32 = rms_timeline
            .iter()
            .map(|(_, r)| (r - avg_rms).powi(2))
            .sum::<f32>()
            / count;
        let std_dev = variance.sqrt().max(0.001);

        let threshold = avg_rms + (1.85 * std_dev);
        let mut raw_peaks: Vec<AudioPeak> = Vec::new();

        for &(time_sec, rms) in &rms_timeline {
            if rms > threshold {
                let intensity = ((rms - threshold) / (std_dev * 3.0)).clamp(0.1, 1.0);
                raw_peaks.push(AudioPeak {
                    timestamp_sec: (time_sec * 100.0).round() / 100.0,
                    timestamp_formatted: format_hms(time_sec),
                    intensity: (intensity * 1000.0).round() / 1000.0,
                    peak_type: if intensity > 0.72 {
                        "High Energy Outburst / Scream".to_string()
                    } else {
                        "Laughter / Volume Spike".to_string()
                    },
                    streamer_confidence: None,
                });
            }
        }

        let consolidated_peaks = consolidate_peaks(raw_peaks, PEAK_CONSOLIDATION_GAP_SEC);

        progress_callback(
            100.0,
            format!("Detected {} audio peaks (mono RMS fallback).", consolidated_peaks.len()),
        );

        Ok(consolidated_peaks)
    }

    fn run_python_cuda_peaks<F>(
        &self,
        script_path: &Path,
        audio_path: &Path,
        cancel_token: &Arc<CancellationToken>,
        progress_callback: &F,
    ) -> Result<Vec<AudioPeak>, String>
    where
        F: Fn(f32, String),
    {
        AppLogger::emit_cmd_line(
            "CMD",
            "info",
            format!("python -u \"{}\" --audio \"{}\"", script_path.display(), audio_path.display()),
        );
        let mut cmd = python_command();
        cmd.arg("-u")
            .arg(script_path)
            .arg("--audio")
            .arg(audio_path)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        apply_low_priority_no_window(&mut cmd);

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("Failed to spawn peak analyzer: {}", e))?;
        let _ = crate::core::job_object::assign_child_to_app_job(&child);
        cancel_token.set_child_pid(Some(child.id()));

        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| "Failed to capture peak analyzer stdout".to_string())?;
        let stderr_pipe = child.stderr.take();
        let stderr_handle = thread::spawn(move || {
            let mut buf = String::new();
            if let Some(s) = stderr_pipe {
                let err_reader = BufReader::new(s);
                for line in err_reader.lines().map_while(Result::ok) {
                    let trimmed = line.trim();
                    if !trimmed.is_empty() {
                        AppLogger::emit_cmd_line("APP", "stderr", trimmed);
                        if !buf.is_empty() {
                            buf.push('\n');
                        }
                        buf.push_str(trimmed);
                    }
                }
            }
            buf
        });

        let reader = BufReader::new(stdout);
        let mut final_peaks: Option<Vec<AudioPeak>> = None;

        for line in reader.lines() {
            if cancel_token.is_cancelled() {
                let _ = child.kill();
                let _ = child.wait();
                cancel_token.set_child_pid(None);
                let _ = stderr_handle.join();
                return Err("Cancelled by user".to_string());
            }

            if let Ok(line_str) = line {
                let trimmed = line_str.trim();
                if trimmed.is_empty() {
                    continue;
                }
                if let Ok(val) = serde_json::from_str::<Value>(trimmed) {
                    match val["type"].as_str().unwrap_or("") {
                        "status" => {
                            let pct = val["progress"].as_f64().unwrap_or(20.0) as f32;
                            let msg = val["message"].as_str().unwrap_or("Analyzing audio on GPU...");
                            AppLogger::emit_cmd_line("APP", "stdout", msg);
                            progress_callback(pct, msg.to_string());
                        }
                        "result" => {
                            if let Ok(peaks) = serde_json::from_value::<Vec<AudioPeak>>(val["peaks"].clone()) {
                                final_peaks = Some(peaks);
                            }
                        }
                        "error" => {
                            let msg = val["message"].as_str().unwrap_or("Peak analyzer error").to_string();
                            AppLogger::emit_cmd_line("APP", "error", &msg);
                            let _ = child.kill();
                            let _ = child.wait();
                            cancel_token.set_child_pid(None);
                            let _ = stderr_handle.join();
                            return Err(msg);
                        }
                        _ => {}
                    }
                } else {
                    AppLogger::emit_cmd_line("APP", "stdout", trimmed);
                }
            }
        }

        let status = child
            .wait()
            .map_err(|e| format!("Failed to wait for peak analyzer: {}", e))?;
        cancel_token.set_child_pid(None);
        let stderr_text = stderr_handle.join().unwrap_or_default();

        if cancel_token.is_cancelled() {
            return Err("Cancelled by user".to_string());
        }

        if status.success() {
            if let Some(peaks) = final_peaks {
                return Ok(peaks);
            }
        }
        let err_detail = stderr_text.trim();
        if err_detail.is_empty() {
            Err("Peak analyzer did not return results".to_string())
        } else {
            Err(format!("Peak analyzer failed: {}", err_detail))
        }
    }
}

/// Converts raw little-endian 16-bit mono PCM bytes into normalized `[0.0, 1.0]`
/// amplitude bars for visual waveform rendering in the clip trimmer.
pub fn compute_waveform_bars_from_pcm16(pcm_bytes: &[u8], bars: usize) -> Vec<f32> {
    let target_bars = bars.clamp(16, 400);
    let total_samples = pcm_bytes.len() / BYTES_PER_SAMPLE;
    if total_samples == 0 {
        return vec![0.0; target_bars];
    }

    let mut raw = Vec::with_capacity(target_bars);
    let mut max_amp = 0.0f32;

    for b in 0..target_bars {
        let start = (b * total_samples) / target_bars;
        let end = (((b + 1) * total_samples) / target_bars).max(start + 1).min(total_samples);
        if start >= total_samples {
            raw.push(0.0);
            continue;
        }

        let mut peak = 0.0f32;
        let mut sum_sq = 0.0f64;
        let count = end - start;
        for i in start..end {
            let offset = i * BYTES_PER_SAMPLE;
            let s = i16::from_le_bytes([pcm_bytes[offset], pcm_bytes[offset + 1]]) as f32 / 32768.0;
            let abs_s = s.abs();
            if abs_s > peak {
                peak = abs_s;
            }
            sum_sq += (s as f64) * (s as f64);
        }
        let rms = (sum_sq / count as f64).sqrt() as f32;
        // Hybrid peak + RMS so speech syllables and sustained audio both read clearly.
        let val = 0.6 * peak + 0.4 * rms;
        if val > max_amp {
            max_amp = val;
        }
        raw.push(val);
    }

    if max_amp < 1e-4 {
        return vec![0.0; target_bars];
    }

    raw.into_iter()
        .map(|v| {
            let norm = (v / max_amp).clamp(0.0, 1.0).powf(0.82);
            (norm * 1000.0).round() / 1000.0
        })
        .collect()
}

/// Extracts a normalized mono waveform slice from `audio_path` using fast FFmpeg seek (`-ss` before `-i`).
pub fn extract_audio_waveform_window(
    audio_path: &Path,
    start_sec: f64,
    end_sec: f64,
    bars: usize,
) -> Result<Vec<f32>, String> {
    if !audio_path.exists() || !audio_path.is_file() {
        return Err("Audio file not found for waveform extraction.".to_string());
    }
    let start = if start_sec.is_finite() {
        start_sec.max(0.0)
    } else {
        0.0
    };
    let end = if end_sec.is_finite() {
        end_sec.max(start + 0.25)
    } else {
        start + 30.0
    };
    let duration = (end - start).clamp(0.25, 3600.0);
    let target_bars = bars.clamp(16, 400);

    let mut cmd = ffmpeg_command();
    cmd.args([
        "-v",
        "quiet",
        "-threads",
        "2",
        "-ss",
        &format!("{:.3}", start),
        "-t",
        &format!("{:.3}", duration),
        "-i",
    ])
    .arg(audio_path)
    .args(["-vn", "-ac", "1", "-ar", "4000", "-f", "s16le", "pipe:1"])
    .stdout(Stdio::piped())
    .stderr(Stdio::null());
    apply_low_priority_no_window(&mut cmd);

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to spawn ffmpeg for waveform extraction: {}", e))?;
    let _ = crate::core::job_object::assign_child_to_app_job(&child);

    let mut stdout = child
        .stdout
        .take()
        .ok_or_else(|| "Failed to capture ffmpeg waveform stdout".to_string())?;

    let mut pcm_bytes = Vec::new();
    let read_res = stdout.read_to_end(&mut pcm_bytes);
    let status = child
        .wait()
        .map_err(|e| format!("Failed to wait for ffmpeg waveform extraction: {}", e))?;

    if read_res.is_err() && pcm_bytes.is_empty() {
        return Err("Failed to read decoded waveform audio stream.".to_string());
    }
    if !status.success() && pcm_bytes.is_empty() {
        return Err("FFmpeg failed to extract audio waveform window.".to_string());
    }

    Ok(compute_waveform_bars_from_pcm16(&pcm_bytes, target_bars))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sine_wave(freq_hz: f32, amp: f32, len: usize, sample_rate: usize) -> Vec<f32> {
        (0..len)
            .map(|i| amp * (2.0 * PI * freq_hz * i as f32 / sample_rate as f32).sin())
            .collect()
    }

    #[test]
    fn fft_distinguishes_speech_band_from_rumble() {
        let mut fft = Radix2SpeechFft::new(FFT_SIZE, SAMPLES_PER_WINDOW, SAMPLE_RATE);

        let speech_tone = sine_wave(1000.0, 0.5, SAMPLES_PER_WINDOW, SAMPLE_RATE);
        let rumble_tone = sine_wave(60.0, 0.5, SAMPLES_PER_WINDOW, SAMPLE_RATE);

        let speech_metrics = fft.compute_speech_band(&speech_tone);
        let rumble_metrics = fft.compute_speech_band(&rumble_tone);

        assert!(
            speech_metrics.ratio > 0.98,
            "expected 1000 Hz speech tone ratio > 0.98, got {}",
            speech_metrics.ratio
        );
        assert!(
            rumble_metrics.ratio < 0.02,
            "expected 60 Hz rumble tone ratio < 0.02, got {}",
            rumble_metrics.ratio
        );
        assert!(
            speech_metrics.energy > rumble_metrics.energy * 50.0,
            "expected speech energy ({}) >> rumble energy ({})",
            speech_metrics.energy,
            rumble_metrics.energy
        );
    }

    #[test]
    fn center_panned_outscores_hard_panned_and_out_of_phase() {
        // Build a baseline with wide-stereo game bed so `is_stereo_separated` is true.
        let mut mid_vals = vec![0.05f32; 40];
        let mut side_vals = vec![0.03f32; 40];
        let mut speech_vals = vec![0.25f32; 40];

        // Index 5: pure center-panned speech burst (L == R -> mid=0.80, side=0.00).
        mid_vals[5] = 0.80;
        side_vals[5] = 0.00;
        speech_vals[5] = 0.72;

        // Index 25: hard-panned burst (L=1.60, R=0.00 -> mid=0.80, side=0.80), same speech ratio.
        mid_vals[25] = 0.80;
        side_vals[25] = 0.80;
        speech_vals[25] = 0.72;

        // Index 35: out-of-phase burst (L=0.80, R=-0.80 -> mid=0.00, side=0.80).
        mid_vals[35] = 0.00;
        side_vals[35] = 0.80;
        speech_vals[35] = 0.72;

        let (peaks, is_stereo_separated) =
            score_streamer_windows(&mid_vals, &side_vals, &speech_vals, WINDOW_SEC);
        assert!(is_stereo_separated, "expected stereo-separated detection mode");

        let center_peak = peaks
            .iter()
            .find(|p| (p.timestamp_sec - 3.0).abs() < 0.01)
            .expect("center-panned speech burst should be detected");
        let center_conf = center_peak
            .streamer_confidence
            .expect("stereo peaks must populate streamer_confidence");
        assert!(
            center_conf > 0.9,
            "expected center-panned streamer_confidence > 0.9, got {}",
            center_conf
        );
        assert!(center_peak.peak_type.starts_with("Streamer "));

        // Hard-panned burst either gets suppressed (< 0.34) or has strictly lower confidence.
        if let Some(hard_peak) = peaks.iter().find(|p| (p.timestamp_sec - 13.0).abs() < 0.01) {
            let hard_conf = hard_peak.streamer_confidence.unwrap_or(0.0);
            assert!(
                center_conf > hard_conf,
                "center_conf ({}) should exceed hard-panned conf ({})",
                center_conf,
                hard_conf
            );
        }

        // Out-of-phase burst (mid == 0) must never produce a peak.
        assert!(
            peaks.iter().all(|p| (p.timestamp_sec - 18.0).abs() > 0.01),
            "out-of-phase burst should not produce a peak"
        );
    }

    #[test]
    fn eight_second_consolidation_keeps_strongest_peak() {
        let raw_peaks = vec![
            AudioPeak {
                timestamp_sec: 10.0,
                timestamp_formatted: format_hms(10.0),
                intensity: 0.45,
                peak_type: "Streamer Laughter / Hype".to_string(),
                streamer_confidence: Some(0.75),
            },
            AudioPeak {
                timestamp_sec: 13.5,
                timestamp_formatted: format_hms(13.5),
                intensity: 0.92,
                peak_type: "Streamer Outburst / Reaction".to_string(),
                streamer_confidence: Some(0.95),
            },
            AudioPeak {
                timestamp_sec: 17.0,
                timestamp_formatted: format_hms(17.0),
                intensity: 0.61,
                peak_type: "Streamer Laughter / Hype".to_string(),
                streamer_confidence: Some(0.80),
            },
            // Outside 8s window from 13.5s -> should remain a separate peak.
            AudioPeak {
                timestamp_sec: 25.0,
                timestamp_formatted: format_hms(25.0),
                intensity: 0.55,
                peak_type: "Laughter / Volume Spike".to_string(),
                streamer_confidence: Some(0.50),
            },
        ];

        let consolidated = consolidate_peaks(raw_peaks, PEAK_CONSOLIDATION_GAP_SEC);
        assert_eq!(consolidated.len(), 2);
        assert!((consolidated[0].timestamp_sec - 13.5).abs() < 1e-6);
        assert!((consolidated[0].intensity - 0.92).abs() < 1e-6);
        assert_eq!(consolidated[0].streamer_confidence, Some(0.95));
        assert_eq!(consolidated[0].peak_type, "Streamer Outburst / Reaction");
        assert!((consolidated[1].timestamp_sec - 25.0).abs() < 1e-6);
    }

    #[test]
    fn waveform_bars_handle_silence_impulse_and_clamping() {
        // Empty input returns clamped zero bars.
        let empty = compute_waveform_bars_from_pcm16(&[], 4);
        assert_eq!(empty.len(), 16);
        assert!(empty.iter().all(|&v| v == 0.0));

        // Pure silence stays flat at zero (no noise amplification).
        let silence = vec![0u8; 640];
        let silent_bars = compute_waveform_bars_from_pcm16(&silence, 32);
        assert_eq!(silent_bars.len(), 32);
        assert!(silent_bars.iter().all(|&v| v == 0.0));

        // Single loud burst in the second half peaks at 1.0 while quiet half stays much lower.
        let mut pcm = Vec::with_capacity(320 * 2);
        for i in 0..320 {
            let sample: i16 = if i >= 160 && i < 180 { 24_000 } else { 1_200 };
            pcm.extend_from_slice(&sample.to_le_bytes());
        }
        let bars = compute_waveform_bars_from_pcm16(&pcm, 32);
        assert_eq!(bars.len(), 32);
        assert!(bars[16] > 0.99, "expected burst bar ~1.0, got {}", bars[16]);
        assert!(bars[0] < 0.25, "expected quiet bar < 0.25, got {}", bars[0]);
    }
}
