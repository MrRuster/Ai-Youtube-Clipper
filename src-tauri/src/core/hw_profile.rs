//! Adaptive hardware profile detection (physical CPU cores, host RAM, GPU VRAM).
//!
//! Scales ClipDive automatically from older laptops (cool, low thread counts, smaller models)
//! to stronger desktops (bigger batches, faster KV cache, GPU-resident embeddings) without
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
    pub llama_threads: usize,
    pub llama_batch_size: usize,
    pub llama_ubatch_size: usize,
    pub llama_cache_ram_mib: usize,
    pub llama_offload_embd: bool,
    pub llama_kv_type: &'static str,
    pub prefer_compact_llm: bool,
    pub whisper_cpu_threads: usize,
}

const LOW_RAM_THRESHOLD_BYTES: u64 = 11_000_000_000; // ~8 GB RAM class systems
const HIGH_RAM_THRESHOLD_BYTES: u64 = 28_000_000_000; // ~32 GB RAM class systems
const MIN_AVAIL_RAM_FOR_E4B_BYTES: u64 = 3_500_000_000; // keep headroom for 2.73 GB lookup tables
const BALANCED_MIN_VRAM_BYTES: u64 = 4_500_000_000;
const F16_KV_MIN_VRAM_BYTES: u64 = 5_100_000_000;
const OFFLOAD_EMBD_MIN_VRAM_BYTES: u64 = 10_000_000_000; // 12 GB+ GPUs only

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

        // If total RAM is unknown (0), do not falsely force E2B.
        let low_ram = total_ram_bytes > 0 && total_ram_bytes < LOW_RAM_THRESHOLD_BYTES;
        let tight_avail_ram = avail_ram_bytes > 0 && avail_ram_bytes < MIN_AVAIL_RAM_FOR_E4B_BYTES;
        let prefer_compact_llm = low_ram || tight_avail_ram;

        let tier = if phys >= 8
            && total_ram_bytes >= HIGH_RAM_THRESHOLD_BYTES
            && avail_vram_bytes >= OFFLOAD_EMBD_MIN_VRAM_BYTES
        {
            HardwareTier::HighEnd
        } else if phys >= 6
            && (total_ram_bytes == 0 || total_ram_bytes >= LOW_RAM_THRESHOLD_BYTES)
            && avail_vram_bytes >= BALANCED_MIN_VRAM_BYTES
        {
            HardwareTier::Balanced
        } else {
            HardwareTier::Low
        };

        let (
            llama_threads,
            llama_batch_size,
            llama_ubatch_size,
            llama_cache_ram_mib,
            llama_offload_embd,
            llama_kv_type,
            whisper_cpu_threads,
        ) = match tier {
            HardwareTier::HighEnd => (
                phys.saturating_sub(2).clamp(2, 6),
                2048,
                512,
                512,
                true,
                "f16",
                4,
            ),
            HardwareTier::Balanced => (
                phys.saturating_sub(1).clamp(2, 4),
                1024,
                512,
                0,
                false,
                if avail_vram_bytes >= F16_KV_MIN_VRAM_BYTES {
                    "f16"
                } else {
                    "q8_0"
                },
                2,
            ),
            HardwareTier::Low => (2, 512, 256, 0, false, "q8_0", 2),
        };

        Self {
            tier,
            physical_cores: phys,
            logical_cores: logical,
            total_ram_bytes,
            avail_ram_bytes,
            avail_vram_bytes,
            llama_threads,
            llama_batch_size,
            llama_ubatch_size,
            llama_cache_ram_mib,
            llama_offload_embd,
            llama_kv_type,
            prefer_compact_llm,
            whisper_cpu_threads,
        }
    }

    pub fn summary(&self) -> String {
        let total_gb = self.total_ram_bytes as f64 / (1024.0 * 1024.0 * 1024.0);
        let avail_ram_gb = self.avail_ram_bytes as f64 / (1024.0 * 1024.0 * 1024.0);
        let avail_vram_gb = self.avail_vram_bytes as f64 / (1024.0 * 1024.0 * 1024.0);
        format!(
            "tier={}, cores={} phys/{} logical, ram={:.1}/{:.1} GiB free, vram_budget={:.2} GiB, llama(t={}, b={}/{}, kv={}, embd_gpu={}, cram={} MiB), whisper_t={}",
            self.tier.as_str(),
            self.physical_cores,
            self.logical_cores,
            avail_ram_gb,
            total_gb,
            avail_vram_gb,
            self.llama_threads,
            self.llama_batch_size,
            self.llama_ubatch_size,
            self.llama_kv_type,
            self.llama_offload_embd,
            self.llama_cache_ram_mib,
            self.whisper_cpu_threads,
        )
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
fn detect_ram_bytes() -> Option<(u64, u64)> {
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
fn detect_ram_bytes() -> Option<(u64, u64)> {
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
        assert_eq!(p.llama_threads, 4);
        assert_eq!(p.llama_batch_size, 1024);
        assert_eq!(p.llama_ubatch_size, 512);
        assert_eq!(p.llama_cache_ram_mib, 0);
        assert!(!p.llama_offload_embd);
        assert_eq!(p.llama_kv_type, "f16");
        assert!(!p.prefer_compact_llm);
        assert_eq!(p.whisper_cpu_threads, 2);
    }

    #[test]
    fn picks_low_profile_and_compact_model_for_old_8gb_laptop() {
        let p = HardwareProfile::compute(4, 8, 8 * GB, 3 * GB, 4_000_000_000);
        assert_eq!(p.tier, HardwareTier::Low);
        assert_eq!(p.llama_threads, 2);
        assert_eq!(p.llama_batch_size, 512);
        assert_eq!(p.llama_ubatch_size, 256);
        assert!(!p.llama_offload_embd);
        assert_eq!(p.llama_kv_type, "q8_0");
        assert!(p.prefer_compact_llm);
        assert_eq!(p.whisper_cpu_threads, 2);
    }

    #[test]
    fn unlocks_high_end_profile_on_workstation() {
        let p = HardwareProfile::compute(12, 24, 34 * GB, 24 * GB, 16_000_000_000);
        assert_eq!(p.tier, HardwareTier::HighEnd);
        assert_eq!(p.llama_threads, 6);
        assert_eq!(p.llama_batch_size, 2048);
        assert_eq!(p.llama_ubatch_size, 512);
        assert_eq!(p.llama_cache_ram_mib, 512);
        assert!(p.llama_offload_embd);
        assert_eq!(p.llama_kv_type, "f16");
        assert!(!p.prefer_compact_llm);
        assert_eq!(p.whisper_cpu_threads, 4);
    }
}
