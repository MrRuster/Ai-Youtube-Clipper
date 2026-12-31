//! Account for the entire NVIDIA device, including desktop and other apps.
use crate::logger::AppLogger;
use crate::models::apply_low_priority_no_window;
use std::process::{Child, Command};
use std::sync::{Arc, atomic::{AtomicBool, Ordering}, mpsc};
use std::thread;
use std::time::Duration;

#[cfg(test)]
const EIGHT_GIB: u64 = 8 << 30;
const DEVICE_LIMIT: u64 = 7_500_000_000;
// Extra room for browser video surfaces and desktop allocations between
// sizing a batch and launching it. Keep smaller GPUs on their existing budget.
const RESERVE: u64 = 160_000_000;

#[derive(Clone, Copy)]
pub struct Memory {
    pub total: u64,
    pub used: u64,
    pub free: u64,
}

impl Memory {
    // Total device usage includes Windows and other applications.
    pub fn limit(self) -> u64 {
        (self.total - self.total / 10).min(DEVICE_LIMIT)
    }

    pub fn available(self) -> u64 {
        let reserve = if self.total >= 7_900_000_000 { 2 * RESERVE } else { RESERVE };
        self.free.min(self.limit().saturating_sub(self.used)).saturating_sub(reserve)
    }
}

#[cfg(windows)]
mod nvml {
    use super::Memory;
    use libloading::os::windows::Library;
    use std::sync::OnceLock;
    use windows_sys::Win32::System::LibraryLoader::LOAD_LIBRARY_SEARCH_SYSTEM32;

    #[repr(C)]
    #[derive(Default)]
    struct Stats {
        total: u64,
        free: u64,
        used: u64,
    }
    type Query = unsafe extern "C" fn(usize, *mut Stats) -> i32;
    #[repr(C)]
    #[derive(Default)]
    struct Utilization { gpu: u32, memory: u32 }
    type QueryUtil = unsafe extern "C" fn(usize, *mut Utilization) -> i32;
    struct Monitor {
        _library: Library,
        device: usize,
        query: Query,
        utilization: Option<QueryUtil>,
    }
    impl Monitor {
        fn open() -> Option<Self> {
            // NVML's opaque device handle and function pointers live until process exit.
            unsafe {
                let lib = Library::load_with_flags("nvml.dll", LOAD_LIBRARY_SEARCH_SYSTEM32).ok()?;
                let init = lib.get::<unsafe extern "C" fn() -> i32>(b"nvmlInit_v2").ok()?;
                let get = lib.get::<unsafe extern "C" fn(u32, *mut usize) -> i32>(
                    b"nvmlDeviceGetHandleByIndex_v2",
                ).ok()?;
                let query = *lib.get::<Query>(b"nvmlDeviceGetMemoryInfo").ok()?;
                let mut device = 0;
                if init() != 0 || get(0, &mut device) != 0 { return None; }
                let utilization = lib.get::<QueryUtil>(b"nvmlDeviceGetUtilizationRates").ok().map(|f| *f);
                Some(Self { _library: lib, device, query, utilization })
            }
        }
    }
    static MONITOR: OnceLock<Option<Monitor>> = OnceLock::new();
    pub fn busy_percent() -> Option<u32> {
        let monitor = MONITOR.get()?.as_ref()?;
        let query = monitor.utilization?;
        let mut rates = Utilization::default();
        // SAFETY: same retained library and device as the memory query.
        (unsafe { query(monitor.device, &mut rates) } == 0 && rates.gpu <= 100).then_some(rates.gpu)
    }
    pub fn read() -> Option<Memory> {
        let monitor = MONITOR.get_or_init(Monitor::open).as_ref()?;
        let mut stats = Stats::default();
        // SAFETY: NVML is thread-safe and the initialized library is retained above.
        if unsafe { (monitor.query)(monitor.device, &mut stats) } != 0 { return None; }
        Some(Memory { total: stats.total, free: stats.free, used: stats.used })
    }
}

pub fn memory() -> Option<Memory> {
    #[cfg(windows)]
    if let Some(stats) = nvml::read() { return Some(stats); }
    let mut cmd = Command::new("nvidia-smi");
    cmd.args(["--id=0", "--query-gpu=memory.total,memory.used,memory.free", "--format=csv,noheader,nounits"]);
    apply_low_priority_no_window(&mut cmd);
    let out = cmd.output().ok()?;
    if !out.status.success() { return None; }
    let text = std::str::from_utf8(&out.stdout).ok()?;
    let mut fields = text.trim().split(',');
    let mut bytes = || fields.next()?.trim().parse::<u64>().ok()?.checked_mul(1 << 20);
    Some(Memory {
        total: bytes()?,
        used: bytes()?,
        free: bytes()?,
    })
}

// Keep a duplicated process handle so PID reuse can never target another application.
pub struct Watch {
    stopped: Arc<AtomicBool>,
    finish: mpsc::Sender<()>,
    thread: Option<thread::JoinHandle<()>>,
}

impl Watch {
    #[cfg(windows)]
    pub fn start(child: &Child, label: &'static str, monitor_gpu: bool) -> Option<Self> {
        use std::os::windows::io::{AsHandle, AsRawHandle};
        use windows_sys::Win32::System::Threading::TerminateProcess;
        let handle = child.as_handle().try_clone_to_owned().ok()?;
        let (finish, rx) = mpsc::channel();
        let stopped = Arc::new(AtomicBool::new(false));
        let flag = stopped.clone();
        let thread = thread::spawn(move || {
            let interval = Duration::from_millis(if !monitor_gpu || nvml::read().is_some() { 50 } else { 500 });
            let mut peak = 0;
            let (mut samples, mut busy, mut max_busy) = (0u64, 0u64, 0u32);
            let mut next_sample = std::time::Instant::now();
            loop {
                if monitor_gpu && label == "Whisper" && std::time::Instant::now() >= next_sample {
                    next_sample = std::time::Instant::now() + Duration::from_secs(1);
                    if let Some(percent) = nvml::busy_percent() {
                        samples += 1;
                        busy += u64::from(percent);
                        max_busy = max_busy.max(percent);
                    }
                }
                if super::hw_profile::detect_ram_bytes().is_none_or(|(_, free)|
                    free <= super::hw_profile::RAM_RESERVE + (256 << 20)) {
                    flag.store(true, Ordering::Release);
                    // SAFETY: duplicated handle belongs to this worker only.
                    unsafe { TerminateProcess(handle.as_raw_handle(), 1); }
                    AppLogger::warn(format!("{label} stopped to preserve 2 GiB of free system RAM."));
                    break;
                }
                if monitor_gpu {
                    let sample = memory();
                    if let Some(stats) = sample { peak = peak.max(stats.used); }
                    if sample.is_none_or(|stats| stats.used >= stats.limit().saturating_sub(250_000_000)) {
                        flag.store(true, Ordering::Release);
                        // SAFETY: we own a handle to this specific child until thread exit.
                        unsafe { TerminateProcess(handle.as_raw_handle(), 1); }
                        AppLogger::warn(format!("{label} stopped because VRAM was near its limit or unavailable to monitor."));
                        break;
                    }
                }
                if !matches!(rx.recv_timeout(interval), Err(mpsc::RecvTimeoutError::Timeout)) {
                    break;
                }
            }
            #[cfg(test)]
            eprintln!("{label}: peak VRAM {:.3} GB", peak as f64 / 1e9);
            if samples > 0 {
                AppLogger::info(format!("During Whisper: whole GPU busy {}% average, {max_busy}% peak ({samples} samples)", busy / samples));
            }
            if monitor_gpu {
                AppLogger::info(format!("{label}: peak total GPU memory {:.2} GB", peak as f64 / 1e9));
            }
        });
        Some(Self { stopped, finish, thread: Some(thread) })
    }

    #[cfg(not(windows))]
    pub fn start(_: &Child, _: &'static str, _: bool) -> Option<Self> { None }

    pub fn exceeded(&self) -> bool { self.stopped.load(Ordering::Acquire) }
}

impl Drop for Watch {
    fn drop(&mut self) {
        let _ = self.finish.send(());
        if let Some(handle) = self.thread.take() { let _ = handle.join(); }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn subtracts_existing_allocations_and_reserves_headroom() {
        let mut stats = Memory { total: EIGHT_GIB, used: 1_000_000_000, free: 7_500_000_000 };
        assert_eq!(stats.available(), DEVICE_LIMIT - 1_000_000_000 - 2 * RESERVE);
        stats.used = DEVICE_LIMIT + 1;
        assert_eq!(stats.available(), 0);
        let large = Memory { total: 16 << 30, used: 2 << 30, free: 14 << 30 };
        assert_eq!(large.available(), DEVICE_LIMIT - large.used - 2 * RESERVE);
        assert!(large.limit() < large.total);
        let busy = Memory { used: 15 << 30, free: 1 << 30, ..large };
        assert_eq!(busy.available(), 0);
    }
}
