//! Adaptive hardware profile detection (physical CPU cores, host RAM, GPU VRAM).
//!
//! Scales ClipDive automatically from older laptops (cool, low thread counts, smaller batches)
//! to stronger desktops with larger transcription batches without
//! pinning all logical cores or spilling VRAM/RAM on Windows.

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HardwareTier {
    Low,
    Balanced,
    HighEnd,
}

impl HardwareTier {
    pub fn as_str(self) -> &'static str {
        match self {
            HardwareTier::Low => "low",
            HardwareTier::Balanced => "balanced",
            HardwareTier::HighEnd => "high-end",
        }
    }
}

#[derive(Debug, Clone, Copy)]
pub struct HardwareProfile {
    pub tier: HardwareTier,
    pub physical_cores: usize,
    pub logical_cores: usize,
    pub total_ram_bytes: u64,
    pub avail_ram_bytes: u64,
    pub avail_vram_bytes: u64,
    pub whisper_cpu_threads: usize,
}

const LOW_RAM_THRESHOLD_BYTES: u64 = 11_000_000_000; // ~8 GB RAM class systems
pub const RAM_RESERVE: u64 = 2 << 30;
const BALANCED_MIN_VRAM_BYTES: u64 = 4_500_000_000;

impl HardwareProfile {
    pub fn compute(
        physical_cores: usize,
        logical_cores: usize,
        total_ram_bytes: u64,
        avail_ram_bytes: u64,
        avail_vram_bytes: u64,
    ) -> Self {
        let logical = logical_cores.max(1);
        let phys = physical_cores.clamp(1, logical);

        let ram_pressure = (total_ram_bytes != 0 && total_ram_bytes < LOW_RAM_THRESHOLD_BYTES)
            || (avail_ram_bytes != 0 && avail_ram_bytes < 5_000_000_000);
        let tier = if ram_pressure || avail_vram_bytes < BALANCED_MIN_VRAM_BYTES {
            HardwareTier::Low
        } else if avail_vram_bytes >= 6_500_000_000 {
            HardwareTier::HighEnd
        } else {
            HardwareTier::Balanced
        };

        // GPU inference needs helper threads, not a worker per logical CPU.
        // Leave room for the UI, audio decoding and desktop workloads.
        let whisper_cpu_threads = match phys {
            6..=8 if !ram_pressure => 3,
            _ => phys.div_ceil(3).clamp(1, 6),
        };

        Self {
            tier,
            physical_cores: phys,
            logical_cores: logical,
            total_ram_bytes,
            avail_ram_bytes,
            avail_vram_bytes,
            whisper_cpu_threads,
        }
    }

}

pub fn detect(avail_vram_bytes: u64) -> HardwareProfile {
    let logical = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4);
    let phys = detect_physical_cores().unwrap_or_else(|| (logical / 2).max(1));
    let (total_ram, avail_ram) = detect_ram_bytes().unwrap_or((0, 0));
    HardwareProfile::compute(phys, logical, total_ram, avail_ram, avail_vram_bytes)
}

#[cfg(windows)]
pub(super) fn detect_ram_bytes() -> Option<(u64, u64)> {
    #[repr(C)]
    #[derive(Default)]
    struct MemoryStatusEx {
        dw_length: u32,
        dw_memory_load: u32,
        ull_total_phys: u64,
        ull_avail_phys: u64,
        ull_total_page_file: u64,
        ull_avail_page_file: u64,
        ull_total_virtual: u64,
        ull_avail_virtual: u64,
        ull_avail_extended_virtual: u64,
    }

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GlobalMemoryStatusEx(lp_buffer: *mut MemoryStatusEx) -> i32;
    }

    let mut status = MemoryStatusEx {
        dw_length: std::mem::size_of::<MemoryStatusEx>() as u32,
        ..Default::default()
    };
    // SAFETY: `status` is properly initialized with its exact byte length.
    let ok = unsafe { GlobalMemoryStatusEx(&mut status) };
    if ok == 0 {
        return None;
    }
    Some((status.ull_total_phys, status.ull_avail_phys))
}

#[cfg(not(windows))]
pub(super) fn detect_ram_bytes() -> Option<(u64, u64)> {
    None
}

#[cfg(windows)]
fn detect_physical_cores() -> Option<usize> {
    const RELATION_PROCESSOR_CORE: u32 = 0;

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetLogicalProcessorInformationEx(
            relationship_type: u32,
            buffer: *mut u8,
            returned_length: *mut u32,
        ) -> i32;
    }

    let mut len: u32 = 0;
    // First probe returns required buffer size in `len`.
    unsafe {
        GetLogicalProcessorInformationEx(
            RELATION_PROCESSOR_CORE,
            std::ptr::null_mut(),
            &mut len,
        );
    }
    if len < 8 {
        return None;
    }

    let mut buf = vec![0u8; len as usize];
    // SAFETY: `buf` has at least `len` writable bytes.
    let ok = unsafe {
        GetLogicalProcessorInformationEx(RELATION_PROCESSOR_CORE, buf.as_mut_ptr(), &mut len)
    };
    if ok == 0 {
        return None;
    }

    let total = (len as usize).min(buf.len());
    let mut offset = 0usize;
    let mut count = 0usize;
    while offset + 8 <= total {
        let rel = u32::from_ne_bytes(buf[offset..offset + 4].try_into().ok()?);
        let size = u32::from_ne_bytes(buf[offset + 4..offset + 8].try_into().ok()?) as usize;
        if size < 8 || offset + size > total {
            break;
        }
        if rel == RELATION_PROCESSOR_CORE {
            count += 1;
        }
        offset += size;
    }
    (count > 0).then_some(count)
}

#[cfg(not(windows))]
fn detect_physical_cores() -> Option<usize> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    const GB: u64 = 1_000_000_000;

    #[test]
    fn picks_balanced_profile_for_6core_16gb_8gb_gpu() {
        let p = HardwareProfile::compute(6, 12, 17 * GB, 8 * GB, 6_000_000_000);
        assert_eq!(p.tier, HardwareTier::Balanced);
        assert_eq!(p.whisper_cpu_threads, 3);
    }

    #[test]
    fn picks_low_profile_for_old_8gb_laptop() {
        let p = HardwareProfile::compute(4, 8, 8 * GB, 3 * GB, 4_000_000_000);
        assert_eq!(p.tier, HardwareTier::Low);
        assert_eq!(p.whisper_cpu_threads, 2);
    }

    #[test]
    fn sizes_cpu_and_gpu_independently() {
        for (cores, whisper) in [(1, 1), (6, 3), (8, 3), (10, 4), (20, 6)] {
            let p = HardwareProfile::compute(cores, cores * 2, 16 * GB, 8 * GB, 13 * GB);
            assert_eq!(p.whisper_cpu_threads, whisper);
        }
        let busy = HardwareProfile::compute(20, 40, 64 * GB, 4 * GB, 6 * GB);
        assert_eq!(busy.tier, HardwareTier::Low);
    }

    #[test]
    fn unlocks_high_end_profile_on_workstation() {
        let p = HardwareProfile::compute(12, 24, 34 * GB, 24 * GB, 16_000_000_000);
        assert_eq!(p.tier, HardwareTier::HighEnd);
        assert_eq!(p.whisper_cpu_threads, 4);
    }
}
