//! Account for the entire NVIDIA device, including desktop and other apps.
use crate::logger::AppLogger;
use crate::models::apply_low_priority_no_window;
use std::process::{Child, Command};
use std::sync::{Arc, atomic::{AtomicBool, Ordering}, mpsc};
use std::thread;
use std::time::Duration;

const LIMIT: u64 = 7_500_000_000;
const STOP_AT: u64 = LIMIT - 100_000_000;
const RESERVE: u64 = 160_000_000;

#[derive(Clone, Copy)]
pub struct Memory {
    pub used: u64,
    pub free: u64,
}

impl Memory {
    pub fn available(self) -> u64 {
        self.free.min(LIMIT.saturating_sub(self.used)).saturating_sub(RESERVE)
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
    struct Monitor {
        _library: Library,
        device: usize,
        query: Query,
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
                Some(Self { _library: lib, device, query })
            }
        }
    }
    pub fn read() -> Option<Memory> {
        static MONITOR: OnceLock<Option<Monitor>> = OnceLock::new();
        let monitor = MONITOR.get_or_init(Monitor::open).as_ref()?;
        let mut stats = Stats::default();
        // SAFETY: NVML is thread-safe and the initialized library is retained above.
        if unsafe { (monitor.query)(monitor.device, &mut stats) } != 0 { return None; }
        Some(Memory { free: stats.free, used: stats.used })
    }
}

pub fn memory() -> Option<Memory> {
    #[cfg(windows)]
    if let Some(stats) = nvml::read() { return Some(stats); }
    let mut cmd = Command::new("nvidia-smi");
    cmd.args(["--id=0", "--query-gpu=memory.used,memory.free", "--format=csv,noheader,nounits"]);
    apply_low_priority_no_window(&mut cmd);
    let out = cmd.output().ok()?;
    if !out.status.success() { return None; }
    let text = std::str::from_utf8(&out.stdout).ok()?;
    let (used, free) = text.trim().split_once(',')?;
    Some(Memory {
        used: used.trim().parse::<u64>().ok()? * 1048576,
        free: free.trim().parse::<u64>().ok()? * 1048576,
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
    pub fn start(child: &Child, label: &'static str) -> Option<Self> {
        use std::os::windows::io::{AsHandle, AsRawHandle};
        use windows_sys::Win32::System::Threading::TerminateProcess;
        let handle = child.as_handle().try_clone_to_owned().ok()?;
        let (finish, rx) = mpsc::channel();
        let stopped = Arc::new(AtomicBool::new(false));
        let flag = stopped.clone();
        let thread = thread::spawn(move || {
            let interval = Duration::from_millis(if nvml::read().is_some() { 100 } else { 1500 });
            let mut peak = 0;
            loop {
                if let Some(stats) = memory() {
                    peak = peak.max(stats.used);
                    if stats.used >= STOP_AT {
                        flag.store(true, Ordering::Release);
                        // SAFETY: we own a handle to this specific child until thread exit.
                        unsafe { TerminateProcess(handle.as_raw_handle(), 1); }
                        AppLogger::warn(format!("{label} stopped to protect the 7,500 MB GPU budget."));
                        break;
                    }
                }
                if !matches!(rx.recv_timeout(interval), Err(mpsc::RecvTimeoutError::Timeout)) {
                    break;
                }
            }
            #[cfg(test)]
            eprintln!("{label}: peak VRAM {:.3} GB", peak as f64 / 1e9);
            AppLogger::info(format!("{label}: peak total GPU memory {:.2} GB", peak as f64 / 1e9));
        });
        Some(Self { stopped, finish, thread: Some(thread) })
    }

    #[cfg(not(windows))]
    pub fn start(_: &Child, _: &'static str) -> Option<Self> { None }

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
        let mut stats = Memory { used: 1_000_000_000, free: 7_500_000_000 };
        assert_eq!(stats.available(), LIMIT - 1_000_000_000 - RESERVE);
        stats.used = LIMIT + 1;
        assert_eq!(stats.available(), 0);
    }
}
