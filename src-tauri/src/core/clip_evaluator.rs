//! Highlight Clip Selector (Gemma 4 E4B/E2B Q4_K_M GGUF via portable official llama-server CUDA).
//!
//! Pure-Rust port of `workers/clip_evaluator.py`:
//! - Requires NO Python, NO Ollama, NO Hugging Face token, and NO C++ compiler.
//! - Reuses an already-downloaded HF Hub GGUF cache or `data/models/gguf/` before downloading.
//! - Reuses an existing `llama-server.exe` + `ggml-cuda.dll` in `data/llama/` (or legacy
//!   `%LOCALAPPDATA%\com.clipdive.desktop\llama` or legacy `%LOCALAPPDATA%\com.aiyoutubecliper.app\llama`) before auto-downloading the official
//!   `ggml-org/llama.cpp` Windows CUDA 12.4 portable release zips.
//! - Launches an ephemeral loopback `llama-server` strictly on GPU (`--n-gpu-layers 99`)
//!   and terminates it unconditionally via a `Drop` guard on exit, error, or cancellation.
//! - Analyzes ONLY timestamped transcript text (zero audio or peak energy hints).

use std::collections::HashSet;
use std::fs::{self, File};
use std::io::{BufReader, Read, Write};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use crate::core::whisper_worker::{
    get_resource_dir, resolve_data_dir, resolve_resource_file_with, ClipEvaluatorOutcome,
};
use crate::logger::AppLogger;
use crate::models::{apply_low_priority_no_window, CancellationToken, ClipCandidate, Segment};

pub const PRIMARY_REPO_ID: &str = "unsloth/gemma-4-E4B-it-GGUF";
pub const PRIMARY_FILENAME: &str = "gemma-4-E4B-it-Q4_K_M.gguf";
/// Leave room for GPU-resident embedding tables and the attention cache.
/// 5.5 GiB minimum free VRAM for Gemma 4 E4B Q4_K_M.
pub const PRIMARY_MIN_FREE_VRAM_BYTES: u64 = 5632 * 1024 * 1024;

pub const COMPACT_REPO_ID: &str = "unsloth/gemma-4-E2B-it-GGUF";
pub const COMPACT_FILENAME: &str = "gemma-4-E2B-it-Q4_K_M.gguf";
/// 3.75 GiB minimum free VRAM for Gemma 4 E2B Q4_K_M.
pub const COMPACT_MIN_FREE_VRAM_BYTES: u64 = 3840 * 1024 * 1024;

const LLAMA_RELEASES_API: &str =
    "https://api.github.com/repos/ggml-org/llama.cpp/releases?per_page=10";
const USER_AGENT: &str = "ClipDive/0.7.0";
const CUDART_ZIP_NAME: &str = "cudart-llama-bin-win-cuda-12.4-x64.zip";

#[allow(dead_code)]
pub const DEFAULT_MIN_SCORE: u8 = 7;
pub const MAX_WINDOW_SECS: f64 = 900.0;
pub const MAX_WINDOW_CHARS: usize = 11000;
// Decimal GB. Leave space for transient CUDA allocations and desktop activity.
const GEMMA_VRAM_LIMIT: u64 = 7_000_000_000;
const MIB: u64 = 1024 * 1024;

fn context_options(free: u64, primary: bool) -> impl Iterator<Item = usize> {
    // Minimum free memory includes headroom above the measured E4B allocation.
    [(90112, 6800), (81920, 6650), (65536, 6400), (32768, 6100), (16384, 5800), (8192, 0)]
        .into_iter()
        .filter(move |&(tokens, minimum_mib)| {
            free >= minimum_mib * MIB && (primary || tokens <= 16384)
        })
        .map(|(tokens, _)| tokens)
}

fn transcript_char_limit(context: usize) -> usize {
    match context {
        0..=8192 => 4500,
        8193..=16384 => MAX_WINDOW_CHARS,
        _ => 2 * MAX_WINDOW_CHARS,
    }
}
pub const OVERLAP_SECS: f64 = 60.0;
// Gemma joins a setup and payoff in one pick. Only reconcile overlapping cuts here.
const MERGE_GAP_SECS: f64 = 0.0;
const MAX_MERGED_SECS: f64 = 120.0;
const MAX_DEDUPE_OVERLAP_RATIO: f64 = 0.4;
const MAX_EXCLUDE_OVERLAP_RATIO: f64 = 0.35;

const RULES_FILENAME: &str = "clip_selection_rules.md";
const EMBEDDED_RULEBOOK: &str = include_str!("../../../workers/clip_selection_rules.md");

const FALLBACK_RULEBOOK: &str = "Pick only complete, self-contained moments genuinely worth sharing on YouTube Shorts and Instagram Reels. Reject stream tech/settings talk, housekeeping, chat reading, lone reactions without context, garbled speech, mundane gameplay, and off-language lines. Return {\"clips\": []} when nothing stands out.";

const STDERR_TAIL_MAX_BYTES: usize = 2048;

#[derive(Debug, Clone)]
struct ModelCandidate {
    repo_id: &'static str,
    filename: &'static str,
    label: &'static str,
    short_tag: &'static str,
}

#[derive(Debug, Clone)]
struct WindowSegment {
    start: f64,
    end: f64,
    text: String,
    is_streamer: Option<bool>,
}

fn clip_selection_schema() -> Value {
    json!({
        "type": "object",
        "properties": {
            "clips": {
                "type": "array",
                "maxItems": 5,
                "items": {
                    "type": "object",
                    "properties": {
                        "start_sec": { "type": "number" },
                        "end_sec": { "type": "number" },
                        "topic_summary": { "type": "string" },
                        "is_stream_tech_or_meta": { "type": "boolean" },
                        "is_minor_or_mundane": { "type": "boolean" },
                        "makes_sense_alone": { "type": "boolean" },
                        "category": {
                            "type": "string",
                            "enum": [
                                "shareable_highlight",
                                "stream_tech_or_settings",
                                "boring_chat_or_housekeeping",
                                "no_context_or_gibberish",
                                "mundane_gameplay",
                                "wrong_language"
                            ]
                        },
                        "detected_lang": {
                            "type": "string",
                            "enum": ["hinglish", "hindi", "english", "other"]
                        },
                        "worth_sharing": { "type": "boolean" },
                        "title": { "type": "string" }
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
                        "title"
                    ],
                    "additionalProperties": false
                }
            }
        },
        "required": ["clips"],
        "additionalProperties": false
    })
}

fn review_schema() -> Value {
    json!({
        "type": "object",
        "properties": {
            "what_literally_happens": { "type": "string" },
            "is_just_reaction_without_cause": { "type": "boolean" },
            "is_ordinary_shopping_or_menu_talk": { "type": "boolean" },
            "is_stream_or_tech_talk": { "type": "boolean" },
            "stranger_would_share_it": { "type": "boolean" }
        },
        "required": [
            "what_literally_happens",
            "is_just_reaction_without_cause",
            "is_ordinary_shopping_or_menu_talk",
            "is_stream_or_tech_talk",
            "stranger_would_share_it"
        ],
        "additionalProperties": false
    })
}

fn build_http_agent(read_timeout_secs: u64) -> ureq::Agent {
    ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_secs(20))
        .timeout_read(Duration::from_secs(read_timeout_secs))
        .user_agent(USER_AGENT)
        .build()
}

fn is_cancelled(cancel_token: Option<&Arc<CancellationToken>>) -> bool {
    cancel_token.is_some_and(|t| t.is_cancelled())
}

fn parse_nvidia_free_vram_mib(stdout: &str) -> Option<u64> {
    let first_line = stdout.lines().find(|l| !l.trim().is_empty())?;
    let mib: u64 = first_line.trim().parse().ok()?;
    Some(mib.saturating_mul(1024 * 1024))
}

pub fn get_free_vram_bytes() -> u64 {
    let mut cmd = Command::new("nvidia-smi");
    cmd.args([
        "--query-gpu=memory.free",
        "--format=csv,noheader,nounits",
    ]);
    apply_low_priority_no_window(&mut cmd);

    if let Ok(output) = cmd.output() {
        if output.status.success() {
            let stdout = String::from_utf8_lossy(&output.stdout);
            if let Some(bytes) = parse_nvidia_free_vram_mib(&stdout) {
                return bytes;
            }
        }
    }
    0
}

fn resolve_llama_dir() -> PathBuf {
    if let Ok(env_data) = std::env::var("CLIPDIVE_DATA_DIR")
        .or_else(|_| std::env::var("YTTCLIPER_DATA_DIR"))
    {
        let trimmed = env_data.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed).join("llama");
        }
    }
    resolve_data_dir().join("llama")
}

fn legacy_local_appdata_llama_dir() -> Option<PathBuf> {
    let local_app = std::env::var("LOCALAPPDATA").ok()?;
    let trimmed = local_app.trim();
    if trimmed.is_empty() {
        return None;
    }
    Some(PathBuf::from(trimmed).join("com.aiyoutubecliper.app").join("llama"))
}

fn llama_server_exe_name() -> &'static str {
    if cfg!(windows) {
        "llama-server.exe"
    } else {
        "llama-server"
    }
}

fn find_llama_server_exe(dir: &Path) -> Option<PathBuf> {
    if !dir.is_dir() {
        return None;
    }
    let exe_name = llama_server_exe_name();
    let direct = dir.join(exe_name);
    if direct.is_file() {
        return Some(direct);
    }

    let mut stack = vec![dir.to_path_buf()];
    while let Some(cur) = stack.pop() {
        let Ok(entries) = fs::read_dir(&cur) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() {
                stack.push(path);
            } else if path.file_name().and_then(|n| n.to_str()) == Some(exe_name) {
                return Some(path);
            }
        }
    }
    None
}

fn has_cuda_runtime_sibling(server_exe: &Path) -> bool {
    if !cfg!(windows) {
        return true;
    }
    server_exe
        .parent()
        .is_some_and(|p| p.join("ggml-cuda.dll").is_file())
}

fn find_existing_llama_server(primary_dir: &Path) -> Option<PathBuf> {
    if let Some(exe) = find_llama_server_exe(primary_dir) {
        if has_cuda_runtime_sibling(&exe) {
            return Some(exe);
        }
    }
    if let Some(legacy) = legacy_local_appdata_llama_dir() {
        if legacy != primary_dir {
            if let Some(exe) = find_llama_server_exe(&legacy) {
                if has_cuda_runtime_sibling(&exe) {
                    return Some(exe);
                }
            }
        }
    }
    None
}

fn is_llama_cuda_asset_name(name: &str) -> bool {
    let Some(rest) = name.strip_prefix("llama-b") else {
        return false;
    };
    let Some(digits) = rest.strip_suffix("-bin-win-cuda-12.4-x64.zip") else {
        return false;
    };
    !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit())
}

fn download_file_atomic<F>(
    agent: &ureq::Agent,
    url: &str,
    dest_path: &Path,
    label: &str,
    progress_base: f32,
    progress_span: f32,
    cancel_token: Option<&Arc<CancellationToken>>,
    on_status: &mut F,
) -> Result<(), String>
where
    F: FnMut(f32, String),
{
    if is_cancelled(cancel_token) {
        return Err("Cancelled by user".to_string());
    }
    if let Some(parent) = dest_path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("Failed to create download directory {}: {}", parent.display(), e))?;
    }

    let tmp_path = PathBuf::from(format!("{}.part", dest_path.display()));
    let resp = agent
        .get(url)
        .set("User-Agent", USER_AGENT)
        .call()
        .map_err(|e| format!("Failed to download {}: {}", label, e))?;

    let total: u64 = resp
        .header("Content-Length")
        .and_then(|s| s.trim().parse::<u64>().ok())
        .unwrap_or(0);

    let mut reader = resp.into_reader();
    let mut out = File::create(&tmp_path)
        .map_err(|e| format!("Failed to create temp file {}: {}", tmp_path.display(), e))?;

    let mut buf = vec![0u8; 1024 * 1024];
    let mut done: u64 = 0;
    let mut last_report = Instant::now() - Duration::from_secs(1);

    loop {
        if is_cancelled(cancel_token) {
            drop(out);
            let _ = fs::remove_file(&tmp_path);
            return Err("Cancelled by user".to_string());
        }
        let n = match reader.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => n,
            Err(e) => {
                drop(out);
                let _ = fs::remove_file(&tmp_path);
                return Err(format!("Network error while downloading {}: {}", label, e));
            }
        };
        if let Err(e) = out.write_all(&buf[..n]) {
            drop(out);
            let _ = fs::remove_file(&tmp_path);
            return Err(format!("Disk write error for {}: {}", label, e));
        }
        done = done.saturating_add(n as u64);

        let now = Instant::now();
        if now.duration_since(last_report) >= Duration::from_millis(400)
            || (total > 0 && done >= total)
        {
            last_report = now;
            let frac = if total > 0 {
                (done as f64 / total as f64).clamp(0.0, 1.0) as f32
            } else {
                0.0
            };
            let pct = progress_base + progress_span * frac;
            let mb_done = done as f64 / (1024.0 * 1024.0);
            let msg = if total > 0 {
                let mb_tot = total as f64 / (1024.0 * 1024.0);
                format!(
                    "Downloading {}: {:.0}/{:.0} MB (first run only)...",
                    label, mb_done, mb_tot
                )
            } else {
                format!("Downloading {}: {:.0} MB (first run only)...", label, mb_done)
            };
            on_status((pct * 10.0).round() / 10.0, msg);
        }
    }

    if let Err(e) = out.flush() {
        drop(out);
        let _ = fs::remove_file(&tmp_path);
        return Err(format!("Failed to flush {}: {}", label, e));
    }
    drop(out);

    if dest_path.exists() {
        let _ = fs::remove_file(dest_path);
    }
    fs::rename(&tmp_path, dest_path).map_err(|e| {
        let _ = fs::remove_file(&tmp_path);
        format!("Failed to finalize {}: {}", dest_path.display(), e)
    })
}

fn extract_flat_zip(zip_path: &Path, target_dir: &Path) -> Result<(), String> {
    fs::create_dir_all(target_dir)
        .map_err(|e| format!("Failed to create target dir {}: {}", target_dir.display(), e))?;
    let file = File::open(zip_path)
        .map_err(|e| format!("Failed to open archive {}: {}", zip_path.display(), e))?;
    let mut archive = zip::ZipArchive::new(BufReader::new(file))
        .map_err(|e| format!("Failed to read zip archive {}: {}", zip_path.display(), e))?;

    for i in 0..archive.len() {
        let mut entry = archive
            .by_index(i)
            .map_err(|e| format!("Failed reading zip entry {}: {}", i, e))?;
        if entry.is_dir() {
            continue;
        }
        let raw_name = entry.name().to_string();
        let fname = raw_name
            .rsplit(|c| c == '/' || c == '\\')
            .find(|s| !s.is_empty());
        let Some(fname) = fname else {
            continue;
        };
        // Skip relative traversal markers just in case.
        if fname == "." || fname == ".." {
            continue;
        }
        let out_path = target_dir.join(fname);
        let mut out = File::create(&out_path)
            .map_err(|e| format!("Failed to create extracted file {}: {}", out_path.display(), e))?;
        std::io::copy(&mut entry, &mut out)
            .map_err(|e| format!("Failed extracting {}: {}", fname, e))?;
    }
    Ok(())
}

fn ensure_llama_server<F>(
    local_only: bool,
    cancel_token: Option<&Arc<CancellationToken>>,
    on_status: &mut F,
) -> Result<PathBuf, String>
where
    F: FnMut(f32, String),
{
    let llama_dir = resolve_llama_dir();
    if let Some(existing) = find_existing_llama_server(&llama_dir) {
        return Ok(existing);
    }
    if local_only {
        return Err("llama-server.exe CUDA runtime not cached locally".to_string());
    }

    fs::create_dir_all(&llama_dir)
        .map_err(|e| format!("Failed to create llama runtime directory: {}", e))?;
    on_status(
        2.0,
        "Fetching portable CUDA inference engine (ggml-org/llama.cpp, first run only)..."
            .to_string(),
    );

    let api_agent = build_http_agent(30);
    let releases: Value = api_agent
        .get(LLAMA_RELEASES_API)
        .set("User-Agent", USER_AGENT)
        .call()
        .map_err(|e| format!("Failed to query ggml-org/llama.cpp releases: {}", e))?
        .into_json()
        .map_err(|e| format!("Failed to parse llama.cpp releases JSON: {}", e))?;

    let mut llama_asset: Option<(String, String)> = None;
    let mut cudart_asset: Option<(String, String)> = None;

    if let Some(rel_arr) = releases.as_array() {
        for rel in rel_arr {
            let Some(assets) = rel.get("assets").and_then(Value::as_array) else {
                continue;
            };
            let mut cand_llama = None;
            let mut cand_cudart = None;
            for asset in assets {
                let name = asset.get("name").and_then(Value::as_str).unwrap_or("");
                let url = asset
                    .get("browser_download_url")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                if url.is_empty() {
                    continue;
                }
                if is_llama_cuda_asset_name(name) {
                    cand_llama = Some((name.to_string(), url.to_string()));
                } else if name == CUDART_ZIP_NAME {
                    cand_cudart = Some((name.to_string(), url.to_string()));
                }
            }
            if cand_llama.is_some() && cand_cudart.is_some() {
                llama_asset = cand_llama;
                cudart_asset = cand_cudart;
                break;
            }
        }
    }

    let (llama_name, llama_url) = llama_asset
        .ok_or_else(|| "Could not find Windows CUDA 12.4 llama.cpp asset in recent releases.".to_string())?;
    let (cudart_name, cudart_url) = cudart_asset
        .ok_or_else(|| "Could not find Windows CUDA 12.4 cudart asset in recent releases.".to_string())?;

    let llama_zip = llama_dir.join(&llama_name);
    let cudart_zip = llama_dir.join(&cudart_name);
    let dl_agent = build_http_agent(180);

    let step_res = (|| -> Result<(), String> {
        download_file_atomic(
            &dl_agent,
            &llama_url,
            &llama_zip,
            "llama.cpp CUDA engine",
            2.0,
            2.0,
            cancel_token,
            on_status,
        )?;
        download_file_atomic(
            &dl_agent,
            &cudart_url,
            &cudart_zip,
            "CUDA 12.4 runtime DLLs",
            4.0,
            2.0,
            cancel_token,
            on_status,
        )?;
        on_status(
            6.0,
            "Extracting portable CUDA inference engine...".to_string(),
        );
        extract_flat_zip(&llama_zip, &llama_dir)?;
        extract_flat_zip(&cudart_zip, &llama_dir)?;
        Ok(())
    })();

    let _ = fs::remove_file(&llama_zip);
    let _ = fs::remove_file(&cudart_zip);
    step_res?;

    find_llama_server_exe(&llama_dir)
        .ok_or_else(|| "llama-server.exe missing after archive extraction.".to_string())
}

fn hf_hub_cache_dirs() -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Ok(explicit) = std::env::var("HF_HUB_CACHE") {
        let t = explicit.trim();
        if !t.is_empty() {
            dirs.push(PathBuf::from(t));
        }
    }
    if let Ok(hf_home) = std::env::var("HF_HOME") {
        let t = hf_home.trim();
        if !t.is_empty() {
            dirs.push(PathBuf::from(t).join("hub"));
        }
    }
    for env_key in ["USERPROFILE", "HOME"] {
        if let Ok(home) = std::env::var(env_key) {
            let t = home.trim();
            if !t.is_empty() {
                dirs.push(PathBuf::from(t).join(".cache").join("huggingface").join("hub"));
            }
        }
    }
    dirs
}

fn find_hf_cached_gguf_in(hub_dir: &Path, repo_id: &str, filename: &str) -> Option<PathBuf> {
    let repo_folder = format!("models--{}", repo_id.replace('/', "--"));
    let repo_dir = hub_dir.join(repo_folder);
    let snapshots_dir = repo_dir.join("snapshots");
    if !snapshots_dir.is_dir() {
        return None;
    }

    // Prefer the snapshot hash recorded in refs/main when present.
    let main_ref = repo_dir.join("refs").join("main");
    if let Ok(rev) = fs::read_to_string(main_ref) {
        let rev = rev.trim();
        if !rev.is_empty() {
            let candidate = snapshots_dir.join(rev).join(filename);
            if candidate.is_file() && candidate.metadata().is_ok_and(|m| m.len() > 0) {
                return Some(candidate);
            }
        }
    }

    let entries = fs::read_dir(&snapshots_dir).ok()?;
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        let candidate = path.join(filename);
        if candidate.is_file() && candidate.metadata().is_ok_and(|m| m.len() > 0) {
            return Some(candidate);
        }
    }
    None
}

fn resolve_local_gguf(repo_id: &str, filename: &str) -> Option<PathBuf> {
    for hub in hf_hub_cache_dirs() {
        if let Some(found) = find_hf_cached_gguf_in(&hub, repo_id, filename) {
            return Some(found);
        }
    }
    let app_cache = resolve_data_dir().join("models").join("gguf").join(filename);
    if app_cache.is_file() && app_cache.metadata().is_ok_and(|m| m.len() > 0) {
        return Some(app_cache);
    }
    None
}

fn ensure_gguf_model<F>(
    repo_id: &str,
    filename: &str,
    local_only: bool,
    cancel_token: Option<&Arc<CancellationToken>>,
    on_status: &mut F,
) -> Result<PathBuf, String>
where
    F: FnMut(f32, String),
{
    if let Some(cached) = resolve_local_gguf(repo_id, filename) {
        return Ok(cached);
    }
    if local_only {
        return Err(format!("not_cached: {}", filename));
    }

    let dest_path = resolve_data_dir().join("models").join("gguf").join(filename);
    let url = format!(
        "https://huggingface.co/{}/resolve/main/{}",
        repo_id, filename
    );
    on_status(6.5, format!("Downloading {} (first run only)...", filename));
    let dl_agent = build_http_agent(180);
    download_file_atomic(
        &dl_agent,
        &url,
        &dest_path,
        filename,
        6.5,
        1.5,
        cancel_token,
        on_status,
    )?;
    Ok(dest_path)
}

fn pick_free_port() -> Result<u16, String> {
    let listener = TcpListener::bind("127.0.0.1:0")
        .map_err(|e| format!("Failed to bind ephemeral loopback port: {}", e))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("Failed to read bound port: {}", e))?
        .port();
    Ok(port)
}

/// Owns an ephemeral `llama-server` child process and guarantees termination on drop.
struct LlamaServerGuard<'a> {
    child: Option<Child>,
    stderr_handle: Option<JoinHandle<String>>,
    cancel_token: Option<&'a Arc<CancellationToken>>,
    port: u16,
}

impl<'a> LlamaServerGuard<'a> {
    fn start(
        server_exe: &Path,
        model_path: &Path,
        port: u16,
        context: usize,
        cancel_token: Option<&'a Arc<CancellationToken>>,
    ) -> Result<Self, String> {
        let mut cmd = Command::new(server_exe);
        cmd.args([
            "--model",
            &model_path.to_string_lossy(),
            "--host",
            "127.0.0.1",
            "--port",
            &port.to_string(),
            "--n-gpu-layers",
            "99",
            // Gemma stores input embeddings separately even when all layers are offloaded.
            "--override-tensor",
            ".*embd.*=CUDA0",
            "--fit",
            "off",
            "--ctx-size",
            &context.to_string(),
            "--batch-size",
            "512",
            "--parallel",
            "1",
            "--flash-attn",
            "on",
            "--no-webui",
            "--log-disable",
        ])
        .stdout(Stdio::null())
        .stderr(Stdio::piped());

        if let Some(parent) = server_exe.parent() {
            cmd.current_dir(parent);
        }
        apply_low_priority_no_window(&mut cmd);

        AppLogger::emit_cmd_line(
            "CMD",
            "info",
            format!(
                "\"{}\" --model \"{}\" --host 127.0.0.1 --port {} --n-gpu-layers 99 --override-tensor .*embd.*=CUDA0 --fit off --ctx-size {context} --batch-size 512 --parallel 1 --flash-attn on --no-webui --log-disable",
                server_exe.display(),
                model_path.display(),
                port
            ),
        );

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("Failed to spawn llama-server: {}", e))?;
        let _ = crate::core::job_object::assign_child_to_app_job(&child);

        if let Some(tok) = cancel_token {
            tok.set_child_pid(Some(child.id()));
        }

        let stderr_pipe = child.stderr.take();
        let stderr_handle = thread::spawn(move || {
            let mut buf = Vec::<u8>::new();
            if let Some(mut s) = stderr_pipe {
                let mut chunk = [0u8; 1024];
                loop {
                    match s.read(&mut chunk) {
                        Ok(0) | Err(_) => break,
                        Ok(n) => {
                            buf.extend_from_slice(&chunk[..n]);
                            if buf.len() > STDERR_TAIL_MAX_BYTES {
                                let drop_n = buf.len() - STDERR_TAIL_MAX_BYTES;
                                buf.drain(0..drop_n);
                            }
                        }
                    }
                }
            }
            String::from_utf8_lossy(&buf).trim().to_string()
        });

        Ok(Self {
            child: Some(child),
            stderr_handle: Some(stderr_handle),
            cancel_token,
            port,
        })
    }

    fn take_stderr_tail(&mut self) -> String {
        if let Some(handle) = self.stderr_handle.take() {
            return handle.join().unwrap_or_default();
        }
        String::new()
    }

    fn wait_for_health(&mut self, timeout_secs: u64, before_free: u64) -> Result<u64, String> {
        let agent = ureq::AgentBuilder::new()
            .timeout_connect(Duration::from_secs(2))
            .timeout_read(Duration::from_secs(2))
            .build();
        let url = format!("http://127.0.0.1:{}/health", self.port);
        let deadline = Instant::now() + Duration::from_secs(timeout_secs);
        let mut peak = 0;

        while Instant::now() < deadline {
            if is_cancelled(self.cancel_token) {
                return Err("Cancelled by user".to_string());
            }
            if let Some(ref mut child) = self.child {
                if let Ok(Some(status)) = child.try_wait() {
                    let err_txt = self.take_stderr_tail();
                    let snippet = tail_chars(&err_txt, 500);
                    return Err(format!(
                        "llama-server exited early (code {:?}): {}",
                        status.code(),
                        snippet
                    ));
                }
            }
            let free = get_free_vram_bytes();
            if free == 0 {
                return Err("Unable to verify CUDA memory usage".to_string());
            }
            peak = peak.max(before_free.saturating_sub(free));
            if peak >= GEMMA_VRAM_LIMIT {
                return Err("Gemma reached the 7 GB GPU budget".to_string());
            }
            if let Ok(resp) = agent.get(&url).call() {
                if resp.status() == 200 {
                    if let Ok(val) = resp.into_json::<Value>() {
                        if val.get("status").and_then(Value::as_str) == Some("ok") {
                            return Ok(peak);
                        }
                    }
                }
            }
            thread::sleep(Duration::from_millis(250));
        }
        Err("Timed out waiting for llama-server CUDA health check.".to_string())
    }

    fn stop(&mut self) {
        if let Some(mut child) = self.child.take() {
            if child.try_wait().ok().flatten().is_none() {
                let _ = child.kill();
                let deadline = Instant::now() + Duration::from_secs(5);
                while Instant::now() < deadline {
                    if child.try_wait().ok().flatten().is_some() {
                        break;
                    }
                    thread::sleep(Duration::from_millis(50));
                }
            }
        }
        if let Some(tok) = self.cancel_token {
            tok.set_child_pid(None);
        }
        if let Some(handle) = self.stderr_handle.take() {
            let _ = handle.join();
        }
    }
}

impl Drop for LlamaServerGuard<'_> {
    fn drop(&mut self) {
        self.stop();
    }
}

fn tail_chars(s: &str, max_chars: usize) -> String {
    let chars: Vec<char> = s.chars().collect();
    if chars.len() <= max_chars {
        return s.to_string();
    }
    chars[chars.len() - max_chars..].iter().collect()
}

fn take_chars(s: &str, max_chars: usize) -> String {
    s.chars().take(max_chars).collect()
}

pub fn format_mmss(sec: f64) -> String {
    let safe = if sec.is_finite() { sec.max(0.0) } else { 0.0 };
    let total = safe.round() as u64;
    let h = total / 3600;
    let m = (total % 3600) / 60;
    let s = total % 60;
    if h > 0 {
        format!("{:02}:{:02}:{:02}", h, m, s)
    } else {
        format!("{:02}:{:02}", m, s)
    }
}

fn round_n(value: f64, decimals: u32) -> f64 {
    let factor = 10_f64.powi(decimals as i32);
    (value * factor).round() / factor
}

pub fn parse_timestamp_sec(val: &Value) -> Option<f64> {
    match val {
        Value::Null | Value::Bool(_) => None,
        Value::Number(n) => {
            let f = n.as_f64()?;
            if f.is_finite() && f >= 0.0 {
                Some(f)
            } else {
                None
            }
        }
        Value::String(raw) => {
            let text = raw
                .trim()
                .trim_matches(|c| matches!(c, '[' | ']' | '(' | ')'))
                .trim();
            if text.is_empty() {
                return None;
            }
            if text.contains(':') {
                let parts: Vec<&str> = text.split(':').collect();
                let mut nums = Vec::with_capacity(parts.len());
                for p in parts {
                    let f: f64 = p.trim().parse().ok()?;
                    if !f.is_finite() || f < 0.0 {
                        return None;
                    }
                    nums.push(f);
                }
                return match nums.len() {
                    2 => Some(nums[0] * 60.0 + nums[1]),
                    3 => Some(nums[0] * 3600.0 + nums[1] * 60.0 + nums[2]),
                    _ => None,
                };
            }
            extract_first_unsigned_number(text)
        }
        _ => None,
    }
}

fn extract_first_unsigned_number(s: &str) -> Option<f64> {
    let bytes = s.as_bytes();
    let mut start = None;
    for (i, &b) in bytes.iter().enumerate() {
        if b.is_ascii_digit() {
            start = Some(i);
            break;
        }
    }
    let start = start?;
    let mut end = start;
    let mut seen_dot = false;
    while end < bytes.len() {
        let b = bytes[end];
        if b.is_ascii_digit() {
            end += 1;
        } else if b == b'.' && !seen_dot && end + 1 < bytes.len() && bytes[end + 1].is_ascii_digit()
        {
            seen_dot = true;
            end += 1;
        } else {
            break;
        }
    }
    let f: f64 = s[start..end].parse().ok()?;
    if f.is_finite() && f >= 0.0 {
        Some(f)
    } else {
        None
    }
}

fn strip_tag_block(input: &str, open_tag: &str, close_tag: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(start) = rest.find(open_tag) {
        out.push_str(&rest[..start]);
        let after_open = &rest[start + open_tag.len()..];
        if let Some(end) = after_open.find(close_tag) {
            rest = &after_open[end + close_tag.len()..];
        } else {
            // Unclosed thinking block — drop remainder to avoid parsing thought text as JSON.
            return out.trim().to_string();
        }
    }
    out.push_str(rest);
    out
}

pub fn strip_thinking_and_fences(raw: &str) -> String {
    let mut text = raw.trim().to_string();
    if text.is_empty() {
        return text;
    }
    text = strip_tag_block(&text, "<|channel>thought", "<channel|>");
    text = strip_tag_block(&text, "<think>", "</think>");
    let mut trimmed = text.trim();

    if let Some(after_bt) = trimmed.strip_prefix("```") {
        let after_lang = if after_bt
            .get(..4)
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case("json"))
        {
            &after_bt[4..]
        } else {
            after_bt
        };
        trimmed = after_lang.trim_start();
    }
    if let Some(before_bt) = trimmed.strip_suffix("```") {
        trimmed = before_bt.trim_end();
    }
    trimmed.trim().to_string()
}

pub fn parse_clips_payload(raw: &str) -> Vec<Value> {
    let text = strip_thinking_and_fences(raw);
    if text.is_empty() {
        return Vec::new();
    }

    if let Ok(val) = serde_json::from_str::<Value>(&text) {
        if let Some(arr) = val.get("clips").and_then(Value::as_array) {
            return arr.iter().filter(|x| x.is_object()).cloned().collect();
        }
        if let Some(arr) = val.as_array() {
            return arr.iter().filter(|x| x.is_object()).cloned().collect();
        }
    }

    if let (Some(open), Some(close)) = (text.find('{'), text.rfind('}')) {
        if close > open {
            if let Ok(val) = serde_json::from_str::<Value>(&text[open..=close]) {
                if let Some(arr) = val.get("clips").and_then(Value::as_array) {
                    return arr.iter().filter(|x| x.is_object()).cloned().collect();
                }
            }
        }
    }
    Vec::new()
}

fn parse_review_verdict(raw: &str) -> Option<Value> {
    let text = strip_thinking_and_fences(raw);
    if text.is_empty() {
        return None;
    }
    if let Ok(val) = serde_json::from_str::<Value>(&text) {
        if val.is_object() {
            return Some(val);
        }
    }
    if let (Some(open), Some(close)) = (text.find('{'), text.rfind('}')) {
        if close > open {
            if let Ok(val) = serde_json::from_str::<Value>(&text[open..=close]) {
                if val.is_object() {
                    return Some(val);
                }
            }
        }
    }
    None
}

fn allowed_languages(language_mode: &str) -> HashSet<String> {
    let mode = language_mode.trim().to_ascii_lowercase();
    match mode.as_str() {
        "hinglish" => ["hinglish", "hindi", "hi"]
            .into_iter()
            .map(String::from)
            .collect(),
        "hi" => ["hindi", "hi", "hinglish"]
            .into_iter()
            .map(String::from)
            .collect(),
        "en" => ["english", "en"].into_iter().map(String::from).collect(),
        other => [other.to_string()].into_iter().collect(),
    }
}

fn build_transcript_windows(
    segments: &[Segment],
    max_window_secs: f64,
    max_chars: usize,
    overlap_secs: f64,
) -> Vec<Vec<WindowSegment>> {
    let mut cleaned = Vec::with_capacity(segments.len());
    for s in segments {
        let txt = s.text.replace('\u{FFFD}', "").trim().to_string();
        if txt.is_empty() {
            continue;
        }
        let start = if s.start.is_finite() { s.start } else { 0.0 };
        let mut end = if s.end.is_finite() { s.end } else { start };
        if end < start {
            end = start;
        }
        cleaned.push(WindowSegment {
            start,
            end,
            text: txt,
            is_streamer: s.is_streamer,
        });
    }
    if cleaned.is_empty() {
        return Vec::new();
    }

    let mut windows = Vec::new();
    let mut i = 0usize;
    let n = cleaned.len();

    while i < n {
        let mut win: Vec<WindowSegment> = Vec::new();
        let win_start = cleaned[i].start;
        let mut char_count = 0usize;
        let mut j = i;

        while j < n {
            let seg = &cleaned[j];
            let line_len = seg.text.chars().count() + 18;
            if !win.is_empty()
                && ((seg.end - win_start) > max_window_secs || (char_count + line_len) > max_chars)
            {
                break;
            }
            win.push(seg.clone());
            char_count += line_len;
            j += 1;
        }

        // Look back only through the final quarter so a pause cannot stall progress.
        if j < n && win.len() >= 4 {
            let earliest = i + win.len() * 3 / 4;
            let boundary = (earliest..=j).rev().find(|&k| {
                cleaned[k].start - cleaned[k - 1].end >= 1.3
            }).or_else(|| (earliest..=j).rev().find(|&k| {
                cleaned[k - 1].text.trim_end().ends_with(['.', '!', '?', '।'])
            }));
            if let Some(k) = boundary {
                j = k;
                win.truncate(j - i);
            }
        }
        if !win.is_empty() {
            windows.push(win);
        }
        if j >= n {
            break;
        }

        let win_end = windows
            .last()
            .and_then(|w| w.last())
            .map(|s| s.end)
            .unwrap_or(win_start);
        let pause = cleaned[j].start - win_end;
        let overlap = if pause >= 5.0 {
            0.0
        } else if pause >= 1.3 {
            overlap_secs.min(20.0)
        } else {
            overlap_secs
        };
        // Bound repeated work even in dense sections that hit the text limit first.
        let earliest = i + (j - i).div_ceil(2);
        i = j;
        while i > earliest && cleaned[i - 1].end > win_end - overlap {
            i -= 1;
        }
    }

    windows
}

pub fn load_selection_rulebook() -> String {
    let res = get_resource_dir();
    let exe_parent = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(Path::to_path_buf));
    let rules_path =
        resolve_resource_file_with(&["workers", RULES_FILENAME], res.as_deref(), exe_parent.as_deref());
    if let Ok(content) = fs::read_to_string(&rules_path) {
        let trimmed = content.trim();
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
    }
    let embedded = EMBEDDED_RULEBOOK.trim();
    if !embedded.is_empty() {
        return embedded.to_string();
    }
    FALLBACK_RULEBOOK.to_string()
}

fn build_window_messages(
    window: &[WindowSegment],
    language_mode: &str,
    ignore_other_language: bool,
    exclude_ranges: &[(f64, f64)],
    rulebook: &str,
) -> Vec<Value> {
    let win_start = window.first().map(|s| s.start).unwrap_or(0.0);
    let win_end = window.last().map(|s| s.end).unwrap_or(win_start);
    let lang_label = match language_mode {
        "hinglish" => "Hinglish (Hindi written in Roman/Latin letters mixed with English)",
        "hi" => "Hindi (Devanagari or spoken Hindi)",
        _ => "English",
    };

    let other_lang_rule = if ignore_other_language {
        format!(
            "LANGUAGE FILTER IS ON: Set detected_lang accurately. If a moment is mainly in a different language than {}, mark category='wrong_language' and worth_sharing=false.",
            lang_label
        )
    } else {
        "Set detected_lang accurately as 'hinglish', 'hindi', 'english', or 'other'.".to_string()
    };

    let overlapping_excludes: Vec<String> = exclude_ranges
        .iter()
        .filter(|(r0, r1)| r1 > r0 && *r1 > win_start && *r0 < win_end)
        .map(|(r0, r1)| format!("[{}-{}s]", r0.round() as i64, r1.round() as i64))
        .collect();
    let exclude_note = if overlapping_excludes.is_empty() {
        String::new()
    } else {
        format!(
            "Already selected clip ranges (do NOT repeat these — pick ONLY NEW distinct moments): {}\n",
            overlapping_excludes.join(", ")
        )
    };

    let mut lines = Vec::with_capacity(window.len());
    for seg in window {
        let tag = if seg.is_streamer == Some(false) {
            "[G] "
        } else {
            ""
        };
        lines.push(format!(
            "[{:.3}-{:.3}s] {}{}",
            seg.start,
            seg.end,
            tag,
            seg.text
        ));
    }
    let transcript_block = lines.join("\n");

    let system_msg = format!(
        "Follow this editorial rulebook strictly when selecting clips from the livestream transcript ONLY. Do not invent context, actions, or timestamps that are not present in the lines.\n\n{}",
        rulebook
    );
    let user_msg = format!(
        "Target language: {}\n{}\n{}Window: {}s to {}s\nLines tagged [G] were detected as game/NPC audio rather than the creator.\n\nTranscript:\n{}\n\nApply the rulebook and return JSON {{\"clips\": [...]}} (up to 5 distinct clips, never fill a quota; return {{\"clips\": []}} if nothing meets the bar).",
        lang_label,
        other_lang_rule,
        exclude_note,
        win_start.round() as i64,
        win_end.round() as i64,
        transcript_block
    );

    vec![
        json!({ "role": "system", "content": system_msg }),
        json!({ "role": "user", "content": user_msg }),
    ]
}

fn select_clips_in_window(
    agent: &ureq::Agent,
    port: u16,
    window: &[WindowSegment],
    language_mode: &str,
    ignore_other_language: bool,
    exclude_ranges: &[(f64, f64)],
    rulebook: &str,
) -> Result<Vec<Value>, String> {
    let messages = build_window_messages(
        window,
        language_mode,
        ignore_other_language,
        exclude_ranges,
        rulebook,
    );
    let body = json!({
        "messages": messages,
        "temperature": 0.1,
        "top_p": 0.9,
        "max_tokens": 1400,
        "stream": false,
        "response_format": {
            "type": "json_schema",
            "json_schema": {
                "name": "clip_selection",
                "strict": true,
                "schema": clip_selection_schema()
            }
        },
        "chat_template_kwargs": { "enable_thinking": false }
    });
    let url = format!("http://127.0.0.1:{}/v1/chat/completions", port);
    let resp: Value = agent
        .post(&url)
        .set("Content-Type", "application/json")
        .send_json(body)
        .map_err(|e| format!("llama-server chat completion error: {}", e))?
        .into_json()
        .map_err(|e| format!("Failed to parse llama-server response JSON: {}", e))?;

    let content = resp
        .get("choices")
        .and_then(Value::as_array)
        .and_then(|arr| arr.first())
        .and_then(|c| c.get("message"))
        .and_then(|m| m.get("content"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let picks = parse_clips_payload(content);
    if picks.is_empty() {
        let response: Value = serde_json::from_str(&strip_thinking_and_fences(content))
            .map_err(|_| "Incomplete highlight response")?;
        if response["clips"].as_array().is_none_or(|items| !items.is_empty()) {
            return Err("Invalid highlight selection".into());
        }
    }
    Ok(picks)
}

fn join_segment_text(segments: &[Segment], start_sec: f64, end_sec: f64, sep: &str) -> String {
    let mut parts = Vec::new();
    for s in segments {
        if s.end > start_sec && s.start < end_sec {
            let cleaned = s.text.replace('\u{FFFD}', "").trim().to_string();
            if !cleaned.is_empty() {
                parts.push(cleaned);
            }
        }
    }
    parts.join(sep)
}

fn build_llm_clip(
    pick: &Value,
    window: &[WindowSegment],
    all_segments: &[Segment],
    total_duration: f64,
    language_mode: &str,
    ignore_other_language: bool,
    pick_index: usize,
    model_short_tag: &str,
) -> Option<ClipCandidate> {
    if pick.get("is_stream_tech_or_meta").and_then(Value::as_bool) != Some(false) {
        return None;
    }
    if pick.get("is_minor_or_mundane").and_then(Value::as_bool) != Some(false) {
        return None;
    }
    if pick.get("makes_sense_alone").and_then(Value::as_bool) != Some(true) {
        return None;
    }
    let category = pick
        .get("category")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    if category != "shareable_highlight" {
        return None;
    }
    if pick.get("worth_sharing").and_then(Value::as_bool) != Some(true) {
        return None;
    }

    if ignore_other_language {
        let detected = pick
            .get("detected_lang")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        if !detected.is_empty() && !allowed_languages(language_mode).contains(&detected) {
            return None;
        }
    }

    let raw_start = parse_timestamp_sec(pick.get("start_sec").or_else(|| pick.get("start"))?)?;
    let raw_end = parse_timestamp_sec(pick.get("end_sec").or_else(|| pick.get("end"))?)?;
    if raw_end <= raw_start {
        return None;
    }

    let win_start = window.first()?.start;
    let win_end = window.last()?.end;
    if raw_end < win_start - 5.0 || raw_start > win_end + 5.0 {
        return None;
    }

    // Resolve rounded model output to the nearest true line edge before finding overlaps.
    let nearest = |time: f64, edge: fn(&WindowSegment) -> f64| {
        window.iter().map(edge)
            .min_by(|a, b| (a - time).abs().total_cmp(&(b - time).abs()))
            .filter(|value| (value - time).abs() <= 0.5)
            .unwrap_or(time)
    };
    let mut start_sec = nearest(raw_start, |s| s.start).max(win_start);
    let mut end_sec = nearest(raw_end, |s| s.end).min(win_end);
    if total_duration > 0.0 {
        end_sec = end_sec.min(total_duration);
    }

    // Snap cleanly to the actual transcript lines the LLM picked — NO artificial duration padding.
    let overlapping: Vec<&WindowSegment> = window
        .iter()
        .filter(|s| s.end > start_sec && s.start < end_sec)
        .collect();
    if let (Some(first), Some(last)) = (overlapping.first(), overlapping.last()) {
        start_sec = first.start;
        end_sec = last.end;
        if total_duration > 0.0 {
            end_sec = end_sec.min(total_duration);
        }
    }

    let mut dur = end_sec - start_sec;
    if dur <= 0.5 {
        return None;
    }
    if dur > MAX_MERGED_SECS {
        end_sec = overlapping.iter().rev().find(|seg| seg.end <= start_sec + MAX_MERGED_SECS)?.end;
        dur = end_sec - start_sec;
    }

    let joined_text = join_segment_text(all_segments, start_sec, end_sec, " ");
    if joined_text.is_empty() {
        return None;
    }

    let preview_text = take_chars(&joined_text, 180).trim().to_string();
    let mut raw_title = pick
        .get("title")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .trim_matches(|c| c == '"' || c == '\'')
        .to_string();
    let title_len = raw_title.chars().count();
    if !(2..=90).contains(&title_len) {
        let words: Vec<&str> = joined_text.split_whitespace().take(6).collect();
        raw_title = if words.is_empty() {
            format!("Clip {}", format_mmss(start_sec))
        } else {
            words.join(" ")
        };
    }

    let words_per_sec = round_n(
        joined_text.split_whitespace().count() as f64 / dur.max(1.0),
        2,
    ) as f32;

    let start_ms = (start_sec * 1000.0).round() as i64;
    let end_ms = (end_sec * 1000.0).round() as i64;

    Some(ClipCandidate {
        id: format!("llm-{}-{}-{}", start_ms, end_ms, pick_index),
        title: raw_title,
        peak_energy: 0.0,
        words_per_sec,
        start_sec: round_n(start_sec, 3),
        end_sec: round_n(end_sec, 3),
        duration_sec: round_n(dur, 3),
        preview_text,
        hook_tags: vec![model_short_tag.to_string()],
        ai_score: None,
        ai_reason: None,
    })
}

fn overlap_ratio(s1: f64, e1: f64, s2: f64, e2: f64) -> f64 {
    let d1 = (e1 - s1).max(1e-3);
    let d2 = (e2 - s2).max(1e-3);
    let overlap = (e1.min(e2) - s1.max(s2)).max(0.0);
    overlap / d1.min(d2)
}

fn overlaps_any_exclude_range(start_sec: f64, end_sec: f64, exclude_ranges: &[(f64, f64)]) -> bool {
    exclude_ranges
        .iter()
        .any(|&(r0, r1)| r1 > r0 && overlap_ratio(start_sec, end_sec, r0, r1) > MAX_EXCLUDE_OVERLAP_RATIO)
}

fn merge_and_dedupe_clips(
    candidates: Vec<ClipCandidate>,
    all_segments: &[Segment],
    merge_gap_secs: f64,
    max_merged_secs: f64,
    max_overlap_ratio: f64,
) -> Vec<ClipCandidate> {
    // 1. Deduplicate overlapping picks (keep longer clip, tie-break by earlier start).
    let mut ranked = candidates;
    ranked.sort_by(|a, b| {
        b.duration_sec
            .total_cmp(&a.duration_sec)
            .then_with(|| a.start_sec.total_cmp(&b.start_sec))
    });

    let mut unique: Vec<ClipCandidate> = Vec::new();
    for cand in ranked {
        let is_dup = unique.iter().any(|ex| {
            overlap_ratio(cand.start_sec, cand.end_sec, ex.start_sec, ex.end_sec) > max_overlap_ratio
        });
        if !is_dup {
            unique.push(cand);
        }
    }

    unique.sort_by(|a, b| {
        a.start_sec
            .total_cmp(&b.start_sec)
            .then_with(|| a.end_sec.total_cmp(&b.end_sec))
    });

    // 2. Merge back-to-back clips (continuation of the same moment <= merge_gap_secs apart).
    let mut merged: Vec<ClipCandidate> = Vec::new();
    for clip in unique {
        if let Some(prev) = merged.last_mut() {
            let gap = clip.start_sec - prev.end_sec;
            let combined_dur = clip.end_sec - prev.start_sec;
            if gap < merge_gap_secs && combined_dur <= max_merged_secs {
                let new_start = prev.start_sec;
                let new_end = prev.end_sec.max(clip.end_sec);
                let new_dur = new_end - new_start;
                let best = if prev.duration_sec >= clip.duration_sec {
                    prev.clone()
                } else {
                    clip.clone()
                };
                let joined = join_segment_text(all_segments, new_start, new_end, " ");
                let preview_text = if !joined.is_empty() {
                    take_chars(&joined, 180).trim().to_string()
                } else {
                    prev.preview_text.clone()
                };
                let words_per_sec = if !joined.is_empty() {
                    round_n(
                        joined.split_whitespace().count() as f64 / new_dur.max(1.0),
                        2,
                    ) as f32
                } else {
                    prev.words_per_sec
                };
                *prev = ClipCandidate {
                    id: format!(
                        "llm-{}-{}",
                        (new_start * 1000.0).round() as i64,
                        (new_end * 1000.0).round() as i64
                    ),
                    start_sec: round_n(new_start, 3),
                    end_sec: round_n(new_end, 3),
                    duration_sec: round_n(new_dur, 3),
                    preview_text,
                    words_per_sec,
                    ..best
                };
                continue;
            }
        }
        merged.push(clip);
    }

    merged
}

fn review_selected_clip(
    agent: &ureq::Agent,
    port: u16,
    clip: &ClipCandidate,
    all_segments: &[Segment],
    rulebook: &str,
    model_short_tag: &str,
) -> Result<Option<ClipCandidate>, String> {
    let full_text = join_segment_text(all_segments, clip.start_sec, clip.end_sec, "\n");
    if full_text.is_empty() {
        return Ok(None);
    }

    let messages = vec![
        json!({
            "role": "system",
            "content": format!(
                "You are a ruthless final editor doing a second-pass audit of ONE proposed YouTube Short / Instagram Reel transcript. Reject generously — it is better to return fewer great clips than waste the creator's time on weak clips. Follow the rulebook strictly:\n\n{}",
                rulebook
            )
        }),
        json!({
            "role": "user",
            "content": format!(
                "Proposed title: {}\nTranscript:\n\"\"\"{}\"\"\"\n\nAnswer honestly strictly from the words above:\n1. what_literally_happens: 1 plain sentence summarizing only what is actually written.\n2. is_just_reaction_without_cause: true if it is just swearing, shock, or emotion without explaining what caused it.\n3. is_ordinary_shopping_or_menu_talk: true if it is mainly naming/shouting an item or browsing a store/menu/options.\n4. is_stream_or_tech_talk: true if it is about streaming setup, software, hardware, quality, settings, or wrong stream.\n5. stranger_would_share_it: true ONLY if a stranger scrolling Reels would genuinely laugh, gasp, or share this with a friend.",
                clip.title, full_text
            )
        }),
    ];

    let body = json!({
        "messages": messages,
        "temperature": 0.0,
        "max_tokens": 220,
        "stream": false,
        "response_format": {
            "type": "json_schema",
            "json_schema": {
                "name": "clip_review",
                "strict": true,
                "schema": review_schema()
            }
        },
        "chat_template_kwargs": { "enable_thinking": false }
    });
    let url = format!("http://127.0.0.1:{}/v1/chat/completions", port);
    let resp: Value = agent
        .post(&url)
        .set("Content-Type", "application/json")
        .send_json(body)
        .map_err(|e| format!("Final review request failed: {e}"))?
        .into_json()
        .map_err(|e| format!("Invalid final review response: {e}"))?;
    let raw = resp
        .get("choices")
        .and_then(Value::as_array)
        .and_then(|arr| arr.first())
        .and_then(|c| c.get("message"))
        .and_then(|m| m.get("content"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let verdict = parse_review_verdict(raw).ok_or("Incomplete final review")?;
    for key in ["is_just_reaction_without_cause", "is_ordinary_shopping_or_menu_talk",
                "is_stream_or_tech_talk", "stranger_would_share_it"] {
        if !verdict[key].is_boolean() {
            return Err(format!("Missing review field: {key}"));
        }
    }

    if verdict.get("is_just_reaction_without_cause").and_then(Value::as_bool) != Some(false) {
        return Ok(None);
    }
    if verdict.get("is_ordinary_shopping_or_menu_talk").and_then(Value::as_bool) != Some(false) {
        return Ok(None);
    }
    if verdict.get("is_stream_or_tech_talk").and_then(Value::as_bool) != Some(false) {
        return Ok(None);
    }
    if verdict.get("stranger_would_share_it").and_then(Value::as_bool) != Some(true) {
        return Ok(None);
    }

    let mut updated = clip.clone();
    updated.ai_score = None;
    updated.ai_reason = None;
    updated.hook_tags = vec![model_short_tag.to_string()];
    Ok(Some(updated))
}

fn retry_inference<T>(
    cancel_token: Option<&Arc<CancellationToken>>,
    request: impl Fn() -> Result<T, String>,
) -> Result<T, String> {
    request().or_else(|error| {
        if is_cancelled(cancel_token) {
            return Err("Cancelled by user".into());
        }
        AppLogger::warn(format!("Retrying local inference once: {error}"));
        request()
    })
}

/// Runs the two-pass transcript-only Gemma 4 clip selector directly in pure Rust using an
/// ephemeral loopback `llama-server` CUDA process.
#[allow(clippy::too_many_arguments)]
pub fn run_clip_selector<F>(
    segments: &[Segment],
    total_duration: f64,
    language_mode: &str,
    ignore_other_language: bool,
    local_only: bool,
    relook: bool,
    _min_score: u8,
    exclude_ranges: &[(f64, f64)],
    cancel_token: Option<&Arc<CancellationToken>>,
    mut on_status: F,
) -> Result<ClipEvaluatorOutcome, String>
where
    F: FnMut(f32, String),
{
    let t0 = Instant::now();
    if is_cancelled(cancel_token) {
        return Err("Cancelled by user".to_string());
    }

    let lang_mode = {
        let m = language_mode.trim().to_ascii_lowercase();
        if m.is_empty() {
            "en".to_string()
        } else {
            m
        }
    };
    let clean_excludes: Vec<(f64, f64)> = exclude_ranges
        .iter()
        .copied()
        .filter(|(a, b)| a.is_finite() && b.is_finite() && b > a)
        .collect();

    // Reserve prompt and reply space, including for dense Hindi text.
    let free_bytes = get_free_vram_bytes();
    let mut windows = build_transcript_windows(segments, MAX_WINDOW_SECS, MAX_WINDOW_CHARS, OVERLAP_SECS);
    if windows.is_empty() {
        return Ok(ClipEvaluatorOutcome {
            clips: Vec::new(),
            provider: "none".to_string(),
            window_count: 0,
            elapsed_secs: round_n(t0.elapsed().as_secs_f64(), 1),
            skipped: true,
            reason: Some("no_transcript_windows".to_string()),
        });
    }

    let free_gb = free_bytes as f64 / (1024.0 * 1024.0 * 1024.0);
    if free_bytes < COMPACT_MIN_FREE_VRAM_BYTES {
        return Ok(ClipEvaluatorOutcome {
            clips: Vec::new(),
            provider: "none".to_string(),
            window_count: windows.len(),
            elapsed_secs: round_n(t0.elapsed().as_secs_f64(), 1),
            skipped: true,
            reason: Some(format!(
                "insufficient_vram: {:.2} GB free (< 3.75 GiB required; GPU-only policy enabled)",
                free_gb
            )),
        });
    }

    let server_exe = ensure_llama_server(local_only, cancel_token, &mut on_status)?;

    let primary = ModelCandidate {
        repo_id: PRIMARY_REPO_ID,
        filename: PRIMARY_FILENAME,
        label: "Gemma 4 E4B Q4_K_M",
        short_tag: "Gemma 4 E4B",
    };
    let compact = ModelCandidate {
        repo_id: COMPACT_REPO_ID,
        filename: COMPACT_FILENAME,
        label: "Gemma 4 E2B Q4_K_M",
        short_tag: "Gemma 4 E2B",
    };
    let candidates: Vec<ModelCandidate> = if free_bytes >= PRIMARY_MIN_FREE_VRAM_BYTES {
        vec![primary, compact]
    } else {
        vec![compact]
    };

    let mut active_guard: Option<LlamaServerGuard<'_>> = None;
    let mut active_model: Option<ModelCandidate> = None;
    let mut used_gb = 0.0_f64;
    let mut errors = Vec::new();

    'models: for cand in candidates {
        if is_cancelled(cancel_token) {
            return Err("Cancelled by user".to_string());
        }
        let model_path = match ensure_gguf_model(
            cand.repo_id,
            cand.filename,
            local_only,
            cancel_token,
            &mut on_status,
        ) {
            Ok(p) => p,
            Err(e) => {
                if e == "Cancelled by user" {
                    return Err(e);
                }
                errors.push(format!("{}: {}", cand.label, e));
                continue;
            }
        };

        let port = match pick_free_port() {
            Ok(p) => p,
            Err(e) => {
                errors.push(format!("{}: {}", cand.label, e));
                continue;
            }
        };

        let is_primary = cand.repo_id == PRIMARY_REPO_ID;
        let minimum = if is_primary { PRIMARY_MIN_FREE_VRAM_BYTES } else { COMPACT_MIN_FREE_VRAM_BYTES };
        for context in context_options(get_free_vram_bytes(), is_primary) {
            if is_cancelled(cancel_token) {
                return Err("Cancelled by user".to_string());
            }
            let before_free = get_free_vram_bytes();
            if before_free < minimum || !context_options(before_free, is_primary).any(|c| c == context) {
                continue;
            }
            let message = format!("Starting {} with {context} tokens on CUDA...", cand.label);
            on_status(8.0, message.clone());
            AppLogger::info(message);
            let mut guard = match LlamaServerGuard::start(&server_exe, &model_path, port, context, cancel_token) {
                Ok(guard) => guard,
                Err(e) => {
                    errors.push(format!("{}: {}", cand.label, e));
                    break;
                }
            };
            match guard.wait_for_health(90, before_free) {
                Ok(peak) => {
                    used_gb = peak as f64 / (1024.0 * 1024.0 * 1024.0);
                    let char_limit = transcript_char_limit(context);
                    if char_limit != MAX_WINDOW_CHARS {
                        windows = build_transcript_windows(segments, MAX_WINDOW_SECS, char_limit, OVERLAP_SECS);
                    }
                    AppLogger::info(format!("Gemma CUDA context: {context} tokens, peak startup VRAM {used_gb:.2} GiB"));
                    active_guard = Some(guard);
                    active_model = Some(cand);
                    break 'models;
                }
                Err(e) => {
                    guard.stop();
                    if e == "Cancelled by user" {
                        return Err(e);
                    }
                    AppLogger::warn(format!("{} at {context} tokens: {e}", cand.label));
                    errors.push(format!("{} at {context} tokens: {e}", cand.label));
                }
            }
        }
    }

    let (mut guard, model) = match (active_guard, active_model) {
        (Some(g), Some(m)) => (g, m),
        _ => {
            return Ok(ClipEvaluatorOutcome {
                clips: Vec::new(),
                provider: "none".to_string(),
                window_count: windows.len(),
                elapsed_secs: round_n(t0.elapsed().as_secs_f64(), 1),
                skipped: true,
                reason: Some(if errors.is_empty() {
                    "failed_to_start_llama_server".to_string()
                } else {
                    errors.join("; ")
                }),
            });
        }
    };

    let port = guard.port;
    let provider_label = format!("CUDA llama.cpp {} ({:.1} GiB at startup)", model.label, used_gb);
    let total_win = windows.len();
    on_status(
        10.0,
        format!(
            "Ready on {}. Scanning {} transcript window(s)...",
            provider_label, total_win
        ),
    );
    AppLogger::info(format!(
        "Clip selector ready on {} ({} window(s))",
        provider_label, total_win
    ));

    let mut rulebook = load_selection_rulebook();
    if relook {
        rulebook.push_str("\nRevisit overlooked sarcasm, callbacks, banter and sudden reversals. Read the setup before judging a reaction. Keep the same quality bar.");
    }
    let pass1_agent = build_http_agent(180);
    let mut raw_picks: Vec<ClipCandidate> = Vec::new();
    let mut pick_counter = 0usize;

    for (idx, win) in windows.iter().enumerate() {
        if is_cancelled(cancel_token) {
            guard.stop();
            return Err("Cancelled by user".to_string());
        }
        let pct = 10.0 + ((idx + 1) as f32 / total_win.max(1) as f32) * 86.0;
        let w_start = format_mmss(win.first().map(|s| s.start).unwrap_or(0.0));
        let w_end = format_mmss(win.last().map(|s| s.end).unwrap_or(0.0));
        on_status(
            (pct * 10.0).round() / 10.0,
            format!(
                "Scanning transcript window {}/{} ({} - {})...",
                idx + 1,
                total_win,
                w_start,
                w_end
            ),
        );

        // Fully covered windows cannot contain a new, non-overlapping selection.
        if clean_excludes.iter().any(|&(start, end)| {
            start <= win[0].start && end >= win[win.len() - 1].end
        }) {
            continue;
        }
        let select = || select_clips_in_window(
            &pass1_agent, port, win, &lang_mode, ignore_other_language, &clean_excludes, &rulebook,
        );
        let picks = retry_inference(cancel_token, select)
            .map_err(|e| format!("Highlight scan failed at {w_start}: {e}"))?;

        for pick in picks.iter().take(5) {
            if let Some(built) = build_llm_clip(
                pick,
                win,
                segments,
                total_duration,
                &lang_mode,
                ignore_other_language,
                pick_counter,
                model.short_tag,
            ) {
                if !overlaps_any_exclude_range(built.start_sec, built.end_sec, &clean_excludes) {
                    raw_picks.push(built);
                    pick_counter += 1;
                }
            }
        }
    }

    let merged_clips = merge_and_dedupe_clips(
        raw_picks,
        segments,
        MERGE_GAP_SECS,
        MAX_MERGED_SECS,
        MAX_DEDUPE_OVERLAP_RATIO,
    );

    let mut final_clips = Vec::new();
    if !merged_clips.is_empty() {
        let pass2_agent = build_http_agent(120);
        let merged_len = merged_clips.len();
        for (r_idx, cand) in merged_clips.iter().enumerate() {
            if is_cancelled(cancel_token) {
                guard.stop();
                return Err("Cancelled by user".to_string());
            }
            let pct = 96.0 + ((r_idx + 1) as f32 / merged_len as f32) * 3.5;
            on_status(
                (pct * 10.0).round() / 10.0,
                format!("Final editor review {}/{}...", r_idx + 1, merged_len),
            );
            let review = || review_selected_clip(
                &pass2_agent,
                port,
                cand,
                segments,
                &rulebook,
                model.short_tag,
            );
            if let Some(approved) = retry_inference(cancel_token, review)? {
                final_clips.push(approved);
            }
        }
    }

    guard.stop();
    let elapsed_secs = round_n(t0.elapsed().as_secs_f64(), 1);
    Ok(ClipEvaluatorOutcome {
        clips: final_clips,
        provider: provider_label,
        window_count: total_win,
        elapsed_secs,
        skipped: false,
        reason: None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mk_seg(id: usize, start: f64, end: f64, text: &str, is_streamer: Option<bool>) -> Segment {
        Segment {
            id,
            start,
            end,
            start_formatted: format_mmss(start),
            end_formatted: format_mmss(end),
            text: text.to_string(),
            words: Vec::new(),
            is_streamer,
            streamer_score: None,
        }
    }

    #[test]
    fn test_format_mmss() {
        assert_eq!(format_mmss(0.0), "00:00");
        assert_eq!(format_mmss(-4.2), "00:00");
        assert_eq!(format_mmss(65.4), "01:05");
        assert_eq!(format_mmss(3661.0), "01:01:01");
    }

    #[test]
    fn test_parse_timestamp_sec() {
        assert_eq!(parse_timestamp_sec(&json!(null)), None);
        assert_eq!(parse_timestamp_sec(&json!(true)), None);
        assert_eq!(parse_timestamp_sec(&json!(-5)), None);
        assert_eq!(parse_timestamp_sec(&json!(42)), Some(42.0));
        assert_eq!(parse_timestamp_sec(&json!(12.5)), Some(12.5));
        assert_eq!(parse_timestamp_sec(&json!("[02:30]")), Some(150.0));
        assert_eq!(parse_timestamp_sec(&json!("(01:02:03)")), Some(3723.0));
        assert_eq!(parse_timestamp_sec(&json!("around 95.25s")), Some(95.25));
        assert_eq!(parse_timestamp_sec(&json!("   ")), None);
        assert_eq!(parse_timestamp_sec(&json!("1:2:3:4")), None);
    }

    #[test]
    fn test_parse_clips_payload_strips_thinking_and_fences() {
        let raw = "<|channel>thought\nLet me evaluate.\n<channel|>\n```json\n{\"clips\": [{\"start_sec\": 10, \"end_sec\": 25}]}\n```";
        let clips = parse_clips_payload(raw);
        assert_eq!(clips.len(), 1);
        assert_eq!(clips[0]["start_sec"], 10);

        let raw_think = "<think>draft reasoning</think>{\"clips\": [{\"start_sec\": 5, \"end_sec\": 9}]}";
        assert_eq!(parse_clips_payload(raw_think).len(), 1);

        let raw_prose = "Here is the output: {\"clips\": [{\"start_sec\": 1, \"end_sec\": 4}]} Thanks!";
        assert_eq!(parse_clips_payload(raw_prose).len(), 1);

        let raw_array = "[{\"start_sec\": 2, \"end_sec\": 6}]";
        assert_eq!(parse_clips_payload(raw_array).len(), 1);

        let raw_unclosed = "<think>never finished {\"clips\": [{\"start_sec\": 1, \"end_sec\": 2}]}";
        assert!(parse_clips_payload(raw_unclosed).is_empty());

        assert!(parse_clips_payload("not json at all").is_empty());
    }

    #[test]
    fn test_build_transcript_windows_time_char_and_overlap() {
        assert!(build_transcript_windows(&[], 420.0, 3600, 60.0).is_empty());

        let segs = vec![
            mk_seg(1, 0.0, 100.0, "first line\u{FFFD}", Some(true)),
            mk_seg(2, 100.0, 200.0, "second line", Some(true)),
            mk_seg(3, 250.0, 210.0, "   ", Some(true)), // empty dropped
            mk_seg(4, 210.0, 300.0, "third line", Some(true)),
            mk_seg(5, 300.0, 460.0, "fourth line", Some(true)),
        ];
        let windows = build_transcript_windows(&segs, 420.0, 3600, 60.0);
        assert_eq!(windows.len(), 2);
        assert_eq!(windows[0].len(), 3);
        assert_eq!(windows[0][0].text, "first line");
        // Overlap target = 300 - 60 = 240 => seg 4 (start 210 <= 240) included in next window.
        assert_eq!(windows[1][0].text, "third line");
        assert_eq!(windows[1][1].text, "fourth line");

        // Char cap split
        let big = "a".repeat(200);
        let char_segs: Vec<Segment> = (0..5)
            .map(|i| mk_seg(i, (i * 10) as f64, ((i + 1) * 10) as f64, &big, Some(true)))
            .collect();
        let char_wins = build_transcript_windows(&char_segs, 420.0, 500, 0.0);
        assert!(char_wins.len() >= 2);
        for w in &char_wins {
            assert!(w.len() <= 2);
        }

        // Clamps end < start cleanly
        let clamped = build_transcript_windows(&[mk_seg(1, 50.0, 40.0, "ok", None)], 420.0, 3600, 60.0);
        assert_eq!(clamped[0][0].start, 50.0);
        assert_eq!(clamped[0][0].end, 50.0);
    }

    #[test]
    fn test_build_llm_clip_gates_and_exact_snapping() {
        let segs = vec![
            mk_seg(1, 10.0, 14.0, "Setup joke line here", Some(true)),
            mk_seg(2, 14.0, 18.0, "Punchline lands cleanly right now", Some(true)),
            mk_seg(3, 18.0, 22.0, "Unrelated later line", Some(true)),
        ];
        let win: Vec<WindowSegment> = segs
            .iter()
            .map(|s| WindowSegment {
                start: s.start,
                end: s.end,
                text: s.text.clone(),
                is_streamer: s.is_streamer,
            })
            .collect();

        let valid_pick = json!({
            "start_sec": 11.0,
            "end_sec": 17.0,
            "topic_summary": "A joke with setup and punchline",
            "is_stream_tech_or_meta": false,
            "is_minor_or_mundane": false,
            "makes_sense_alone": true,
            "category": "shareable_highlight",
            "detected_lang": "english",
            "worth_sharing": true,
            "title": "Clean Joke Punchline"
        });

        let clip = build_llm_clip(&valid_pick, &win, &segs, 60.0, "en", true, 3, "Gemma 4 E4B")
            .expect("valid pick should produce a clip");
        // Snaps exactly to overlapping lines [10, 18], zero artificial padding.
        assert_eq!(clip.start_sec, 10.0);
        assert_eq!(clip.end_sec, 18.0);
        assert_eq!(clip.duration_sec, 8.0);
        assert_eq!(clip.ai_score, None);
        assert_eq!(clip.ai_reason, None);
        assert_eq!(clip.id, "llm-10000-18000-3");
        assert_eq!(clip.peak_energy, 0.0);
        assert_eq!(clip.hook_tags, vec!["Gemma 4 E4B"]);

        // Gate rejections
        for (field, bad_val) in [
            ("is_stream_tech_or_meta", json!(true)),
            ("is_minor_or_mundane", json!(true)),
            ("makes_sense_alone", json!(false)),
            ("category", json!("stream_tech_or_settings")),
            ("worth_sharing", json!(false)),
            ("detected_lang", json!("hindi")),
        ] {
            let mut mutated = valid_pick.clone();
            mutated[field] = bad_val;
            assert!(
                build_llm_clip(&mutated, &win, &segs, 60.0, "en", true, 0, "Gemma 4 E4B")
                    .is_none(),
                "expected rejection for {} override",
                field
            );
        }

        // Language filter OFF accepts other language
        let mut other_lang = valid_pick.clone();
        other_lang["detected_lang"] = json!("hindi");
        assert!(
            build_llm_clip(&other_lang, &win, &segs, 60.0, "en", false, 0, "Gemma 4 E4B")
                .is_some()
        );

        // Fallback title when title too short
        let mut short_title = valid_pick;
        short_title["title"] = json!("x");
        let c2 = build_llm_clip(&short_title, &win, &segs, 60.0, "en", true, 0, "Gemma 4 E4B")
            .unwrap();
        assert_eq!(c2.title, "Setup joke line here Punchline lands");
    }

    #[test]
    fn test_merge_and_dedupe_clips() {
        let segs = vec![
            mk_seg(1, 10.0, 20.0, "first part of funny moment", Some(true)),
            mk_seg(2, 24.0, 34.0, "continuation of funny moment", Some(true)),
            mk_seg(3, 100.0, 115.0, "separate later highlight", Some(true)),
        ];
        let mk_cand = |id: &str, s: f64, e: f64, title: &str| ClipCandidate {
            id: id.to_string(),
            title: title.to_string(),
            peak_energy: 0.0,
            words_per_sec: 1.0,
            start_sec: s,
            end_sec: e,
            duration_sec: e - s,
            preview_text: title.to_string(),
            hook_tags: vec!["Gemma 4 E4B".to_string()],
            ai_score: None,
            ai_reason: None,
        };

        let cands = vec![
            mk_cand("a", 12.0, 20.0, "Shorter overlap"),
            mk_cand("b", 10.0, 20.0, "Longer overlap"),
            mk_cand("c", 24.0, 34.0, "Continuation"), // gap 4s <= 8s
            mk_cand("d", 100.0, 115.0, "Separate"),   // gap 66s > 8s
        ];

        let merged = merge_and_dedupe_clips(cands, &segs, 8.0, 120.0, 0.4);
        assert_eq!(merged.len(), 2);
        assert_eq!(merged[0].start_sec, 10.0);
        assert_eq!(merged[0].end_sec, 34.0);
        assert_eq!(merged[0].title, "Longer overlap");
        assert_eq!(merged[0].ai_score, None);
        assert_eq!(merged[0].id, "llm-10000-34000");
        assert_eq!(merged[1].start_sec, 100.0);
    }

    #[test]
    fn test_exclude_ranges_prompt_and_overlap_filter() {
        let win = vec![WindowSegment {
            start: 100.0,
            end: 200.0,
            text: "sample transcript line".to_string(),
            is_streamer: Some(false),
        }];
        let excludes = vec![(10.0, 30.0), (120.0, 150.0)];
        let msgs = build_window_messages(&win, "hinglish", true, &excludes, "RULEBOOK");
        let user = msgs[1]["content"].as_str().unwrap();
        assert!(user.contains("[120-150s]"));
        assert!(!user.contains("[10-30s]"));
        assert!(user.contains("[G] sample transcript line"));
        assert!(user.contains("LANGUAGE FILTER IS ON"));

        assert!(overlaps_any_exclude_range(120.0, 140.0, &excludes)); // 20/20 = 1.00 > 0.35
        assert!(overlaps_any_exclude_range(135.0, 165.0, &excludes)); // 15/30 = 0.50 > 0.35
        assert!(!overlaps_any_exclude_range(140.0, 170.0, &excludes)); // 10/30 = 0.33 <= 0.35
        assert!(!overlaps_any_exclude_range(145.0, 180.0, &excludes));
        assert!(!overlaps_any_exclude_range(60.0, 90.0, &excludes));
    }

    #[test]
    fn test_load_selection_rulebook_non_empty() {
        let rules = load_selection_rulebook();
        assert!(!rules.trim().is_empty());
        assert!(rules.contains("Stranger Test"));
        assert!(rules.contains("shareable_highlight"));
    }

    #[test]
    fn test_llama_asset_matcher_and_nvidia_parser() {
        assert!(is_llama_cuda_asset_name("llama-b5432-bin-win-cuda-12.4-x64.zip"));
        assert!(!is_llama_cuda_asset_name("llama-b-bin-win-cuda-12.4-x64.zip"));
        assert!(!is_llama_cuda_asset_name("llama-b5432-bin-win-vulkan-x64.zip"));
        assert_eq!(parse_nvidia_free_vram_mib("6144\n"), Some(6144 * 1024 * 1024));
        assert_eq!(parse_nvidia_free_vram_mib("not-a-number"), None);
    }

    #[test]
    fn test_find_hf_cached_gguf_and_extract_flat_zip() {
        let tmp = std::env::temp_dir().join(format!("ytt_clip_eval_test_{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);

        // HF hub cache discovery
        let hub = tmp.join("hub");
        let snap_dir = hub
            .join("models--unsloth--gemma-4-E4B-it-GGUF")
            .join("snapshots")
            .join("abc123");
        fs::create_dir_all(&snap_dir).unwrap();
        let gguf = snap_dir.join(PRIMARY_FILENAME);
        fs::write(&gguf, b"gguf-bytes").unwrap();
        let refs_dir = hub.join("models--unsloth--gemma-4-E4B-it-GGUF").join("refs");
        fs::create_dir_all(&refs_dir).unwrap();
        fs::write(refs_dir.join("main"), b"abc123\n").unwrap();

        assert_eq!(
            find_hf_cached_gguf_in(&hub, PRIMARY_REPO_ID, PRIMARY_FILENAME),
            Some(gguf)
        );
        assert_eq!(
            find_hf_cached_gguf_in(&hub, COMPACT_REPO_ID, COMPACT_FILENAME),
            None
        );

        // Flat zip extraction
        let zip_path = tmp.join("sample.zip");
        {
            let file = File::create(&zip_path).unwrap();
            let mut zw = zip::ZipWriter::new(file);
            let opts = zip::write::SimpleFileOptions::default();
            zw.add_directory("nested/", opts).unwrap();
            zw.start_file("nested/sub/llama-server.exe", opts).unwrap();
            zw.write_all(b"bin").unwrap();
            zw.finish().unwrap();
        }
        let out_dir = tmp.join("extracted");
        extract_flat_zip(&zip_path, &out_dir).unwrap();
        assert!(out_dir.join("llama-server.exe").is_file());

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn test_context_options_respect_memory_and_model() {
        assert_eq!(context_options(6800 * MIB, true).next(), Some(90112));
        assert_eq!(context_options(6700 * MIB, true).next(), Some(81920));
        assert_eq!(context_options(6400 * MIB, true).next(), Some(65536));
        assert_eq!(context_options(5632 * MIB, true).next(), Some(8192));
        assert_eq!(context_options(7000 * MIB, false).next(), Some(16384));
        assert!(transcript_char_limit(90112) > transcript_char_limit(16384));
    }

    #[test]
    fn test_window_coverage_and_pause_boundary() {
        let segments: Vec<_> = (0..24).map(|i| {
            let start = i as f64 + if i >= 9 { 6.0 } else { 0.0 };
            mk_seg(i, start, start + 1.0, "line", None)
        }).collect();
        let windows = build_transcript_windows(&segments, 100.0, 220, 60.0);
        assert_eq!(windows[0].len(), 9);
        assert_eq!(windows[1][0].start, 15.0);
        for seg in segments {
            assert!(windows.iter().flatten().any(|item| item.start == seg.start));
        }
    }

    #[test]
    fn test_schema_required_fields_parity() {
        let sel = clip_selection_schema();
        let req = sel["properties"]["clips"]["items"]["required"]
            .as_array()
            .unwrap();
        assert_eq!(req.len(), 10);

        let rev = review_schema();
        let rev_req = rev["required"].as_array().unwrap();
        assert_eq!(rev_req.len(), 5);
    }

    #[test]
    #[ignore]
    fn live_smoke_test_from_env() {
        let path = match std::env::var("CLIPDIVE_TEST_TRANSCRIPT_JSON") {
            Ok(p) if !p.is_empty() => p,
            _ => return,
        };
        let raw = std::fs::read_to_string(&path).expect("read transcript json");
        let parsed: Value = serde_json::from_str(&raw).expect("parse transcript json");
        let segs: Vec<Segment> =
            serde_json::from_value(parsed["segments"].clone()).expect("parse segments");
        let total = parsed["total_duration"].as_f64().unwrap_or(0.0);
        let outcome = run_clip_selector(
            &segs,
            total,
            "hinglish",
            true,
            true,
            false,
            7,
            &[],
            None,
            |pct, msg| eprintln!("[{:5.1}%] {}", pct, msg),
        )
        .expect("run_clip_selector");
        eprintln!(
            "OUTCOME: skipped={} provider={} windows={} elapsed={:.1}s reason={:?}",
            outcome.skipped, outcome.provider, outcome.window_count, outcome.elapsed_secs, outcome.reason
        );
        for c in &outcome.clips {
            eprintln!(
                "  CLIP: [{:.1}-{:.1}s] title={}",
                c.start_sec, c.end_sec, c.title
            );
        }
        assert!(
            !outcome.skipped,
            "Expected cached Gemma 4 E4B run to succeed, got {:?}",
            outcome.reason
        );
    }
}
