use super::{bin_manager, gpu_budget, hw_profile, whisper_worker};
use crate::models::{apply_low_priority_no_window, format_seconds, AudioPeak, CancellationToken, ClipCandidate, Segment};
use crate::logger::AppLogger;
use std::{io::{BufRead, BufReader}, path::Path, process::Stdio, sync::atomic::Ordering, time::Instant};

pub struct Scan {
    pub peaks: Vec<AudioPeak>,
    pub clips: Vec<ClipCandidate>,
    pub provider: String,
    pub elapsed_secs: f64,
}

#[derive(serde::Deserialize)]
struct Event {
    seconds: Option<f64>,
    provider: Option<String>,
    peaks: Option<Vec<(f64, f32, f32)>>,
}

fn measure(path: &Path, duration: f64, token: &CancellationToken, gpu: bool,
           status: &mut impl FnMut(f32, String)) -> Result<(String, Vec<AudioPeak>), String> {
    let ffmpeg = bin_manager::resolve_ffmpeg().ok_or("FFmpeg is unavailable")?;
    let mut cmd = bin_manager::python_command();
    cmd.arg("-u").arg(whisper_worker::resolve_resource_file(&["workers", "peak_analyzer.py"]))
        .arg(ffmpeg).arg(path).arg(if gpu { "cuda" } else { "cpu" })
        .stdout(Stdio::piped()).stderr(Stdio::null());
    apply_low_priority_no_window(&mut cmd);
    let mut child = cmd.spawn().map_err(|e| format!("Cannot start audio analysis: {e}"))?;
    let _ = super::job_object::assign_child_to_app_job(&child);
    let watch = gpu_budget::Watch::start(&child, "Audio peaks", gpu);
    if cfg!(windows) && watch.is_none() {
        let _ = child.kill();
        let _ = child.wait();
        return Err("Cannot monitor audio analysis memory.".into());
    }
    token.set_child_pid(Some(child.id()));
    let mut result = None;
    for line in BufReader::new(child.stdout.take().expect("piped output")).lines().map_while(Result::ok) {
        if token.is_cancelled() || token.finish_discovery.load(Ordering::Acquire) {
            let _ = child.kill();
            break;
        }
        let Ok(event) = serde_json::from_str::<Event>(&line) else { continue };
        if let Some(seconds) = event.seconds {
            status((seconds / duration.max(1.0) * 95.0).min(95.0) as f32, "Measuring audio peaks…".into());
        }
        if let (Some(name), Some(rows)) = (event.provider, event.peaks) {
            let peaks = rows.into_iter().map(|(time, intensity, rise)| AudioPeak {
                timestamp_sec: time, timestamp_formatted: format_seconds(time),
                intensity, peak_type: format!("+{rise:.1} dB above nearby audio"), streamer_confidence: None,
            }).collect();
            result = Some((name, peaks));
        }
    }
    let exit = child.wait();
    token.set_child_pid(None);
    if token.is_cancelled() || token.finish_discovery.load(Ordering::Acquire) {
        return Err("Cancelled audio scan.".into());
    }
    if watch.as_ref().is_some_and(|w| w.exceeded()) {
        return Err("Audio analysis stopped to preserve available memory.".into());
    }
    if !exit.is_ok_and(|s| s.success()) || result.is_none() {
        return Err("Could not measure peaks. Check the audio file, FFmpeg and Python NumPy installation.".into());
    }
    Ok(result.unwrap())
}

#[allow(clippy::too_many_arguments)]
pub fn scan(path: &Path, duration: f64, segments: &[Segment], filtered: bool,
            excluded: &[(f64, f64)], cached: Vec<AudioPeak>, token: &CancellationToken,
            mut publish: impl FnMut(&ClipCandidate), mut status: impl FnMut(f32, String)) -> Result<Scan, String> {
    let start = Instant::now();
    status(0.0, "Locating audio peaks…".into());
    let (provider, mut peaks) = if !cached.is_empty() && cached.iter().all(|p| p.peak_type.ends_with("above nearby audio")) {
        ("Saved peaks".into(), cached)
    } else {
        let ram = hw_profile::detect_ram_bytes().map(|(_, free)| free).unwrap_or(0);
        if cfg!(windows) && ram < hw_profile::RAM_RESERVE + (512 << 20) {
            return Err("Free more RAM before scanning audio.".into());
        }
        let gpu = ram >= hw_profile::RAM_RESERVE + (2 << 30)
            && gpu_budget::memory().is_some_and(|m| m.available() >= 1_500_000_000);
        measure(path, duration, token, gpu, &mut status)?
    };
    peaks.sort_by(|a,b| b.intensity.total_cmp(&a.intensity));
    let mut clips = Vec::new();
    for peak in &peaks {
        if token.is_cancelled() { return Err("Cancelled audio scan.".into()); }
        if token.finish_discovery.load(Ordering::Acquire) { break; }
        let t = peak.timestamp_sec;
        let a = (t - 12.0).max(0.0);
        let b = (t + 15.0).min(duration);
        if b <= a || t >= b || excluded.iter().any(|&(x,y)| a < y && b > x) { continue; }
        let words = segments.iter().filter(|s| s.start < b && s.end > a)
            .map(|s| s.text.trim()).collect::<Vec<_>>().join(" ");
        if filtered && words.trim().is_empty() { continue; }
        let clip = ClipCandidate {
            id: format!("peak-{}", (t * 1000.0).round() as u64),
            title: format!("Audio peak · {} · {:.0}%", peak.timestamp_formatted, peak.intensity * 100.0),
            peak_energy: peak.intensity, words_per_sec: words.split_whitespace().count() as f32 / (b-a) as f32,
            start_sec: a, end_sec: b, duration_sec: b-a, preview_text: words,
            hook_tags: vec![peak.peak_type.clone()], ai_score: None, ai_reason: None,
        };
        publish(&clip);
        clips.push(clip);
        if clips.len() >= 24 { break; }
    }
    peaks.sort_by(|a,b| a.timestamp_sec.total_cmp(&b.timestamp_sec));
    let elapsed_secs = start.elapsed().as_secs_f64();
    AppLogger::info(format!("Audio peaks ({provider}): {} markers, {} review clips in {elapsed_secs:.1}s", peaks.len(), clips.len()));
    status(100.0, "Audio scan complete".into());
    Ok(Scan { peaks, clips, provider, elapsed_secs })
}
