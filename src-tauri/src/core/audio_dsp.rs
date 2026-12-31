use std::io::Read;
use std::path::Path;
use std::process::Stdio;

use crate::core::bin_manager::ffmpeg_command;
use crate::models::apply_low_priority_no_window;

const BYTES_PER_SAMPLE: usize = 2;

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
