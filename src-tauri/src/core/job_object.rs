//! Windows Job Object singleton for automatic orphan-process cleanup.
//!
//! Assigning spawned child processes (`ffmpeg`, `ffprobe`, `yt-dlp`, `python`,
//! `llama-server`) to a Job Object configured with
//! `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` ensures the Windows kernel terminates
//! every assigned process (and its descendants) when the parent app exits or is
//! killed — zero orphan helper processes.
//!
//! Note: On non-Windows targets, all public functions are no-op stubs returning
//! `true`.

use std::process::Child;

#[cfg(windows)]
mod platform {
    use std::ffi::c_void;
    use std::os::windows::io::AsRawHandle;
    use std::process::Child;
    use std::sync::OnceLock;

    type Handle = *mut c_void;
    type Bool = i32;
    type Dword = u32;

    const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS: i32 = 9;
    const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: Dword = 0x0000_2000;

    /// Matches Win32 `JOBOBJECT_BASIC_LIMIT_INFORMATION` (`winnt.h`).
    /// Layout on 64-bit Windows: 64 bytes, align 8 (implicit 4-byte padding
    /// after `limit_flags` and `active_process_limit`).
    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    #[allow(dead_code)]
    pub(super) struct JobObjectBasicLimitInformation {
        pub(super) per_process_user_time_limit: i64,
        pub(super) per_job_user_time_limit: i64,
        pub(super) limit_flags: Dword,
        pub(super) minimum_working_set_size: usize,
        pub(super) maximum_working_set_size: usize,
        pub(super) active_process_limit: Dword,
        pub(super) affinity: usize,
        pub(super) priority_class: Dword,
        pub(super) scheduling_class: Dword,
    }

    /// Matches Win32 `IO_COUNTERS` (`winnt.h`).
    /// Layout: 48 bytes, align 8.
    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    #[allow(dead_code)]
    pub(super) struct IoCounters {
        pub(super) read_operation_count: u64,
        pub(super) write_operation_count: u64,
        pub(super) other_operation_count: u64,
        pub(super) read_transfer_count: u64,
        pub(super) write_transfer_count: u64,
        pub(super) other_transfer_count: u64,
    }

    /// Matches Win32 `JOBOBJECT_EXTENDED_LIMIT_INFORMATION` (`winnt.h`).
    /// Layout on 64-bit Windows: 144 bytes, align 8.
    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    #[allow(dead_code)]
    pub(super) struct JobObjectExtendedLimitInformation {
        pub(super) basic_limit_information: JobObjectBasicLimitInformation,
        pub(super) io_info: IoCounters,
        pub(super) process_memory_limit: usize,
        pub(super) job_memory_limit: usize,
        pub(super) peak_process_memory_used: usize,
        pub(super) peak_job_memory_used: usize,
    }

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn CreateJobObjectW(lp_job_attributes: *const c_void, lp_name: *const u16) -> Handle;
        fn SetInformationJobObject(
            h_job: Handle,
            job_object_information_class: i32,
            lp_job_object_information: *const c_void,
            cb_job_object_information_length: Dword,
        ) -> Bool;
        fn AssignProcessToJobObject(h_job: Handle, h_process: Handle) -> Bool;
        fn CloseHandle(h_object: Handle) -> Bool;
    }

    /// Owns the process-wide Windows Job Object handle.
    ///
    /// The handle is intentionally kept open for the lifetime of the process so
    /// the kernel closes it on exit and enforces `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`.
    struct JobHandle(Handle);

    // SAFETY: Win32 kernel handles are process-global identifiers valid on any thread.
    unsafe impl Send for JobHandle {}
    // SAFETY: `AssignProcessToJobObject` is safe to call concurrently on a job handle.
    unsafe impl Sync for JobHandle {}

    static APP_JOB: OnceLock<Option<JobHandle>> = OnceLock::new();

    pub(super) fn app_job() -> Option<Handle> {
        APP_JOB
            .get_or_init(|| {
                // SAFETY: Null security attributes and null name create an unnamed job object
                // with the default security descriptor.
                let job = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
                if job.is_null() {
                    return None;
                }

                let mut info = JobObjectExtendedLimitInformation::default();
                info.basic_limit_information.limit_flags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;

                // SAFETY: `job` is a valid non-null job object handle and `info` matches the
                // exact Win32 `JOBOBJECT_EXTENDED_LIMIT_INFORMATION` layout and size.
                let ok = unsafe {
                    SetInformationJobObject(
                        job,
                        JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS,
                        std::ptr::addr_of!(info).cast::<c_void>(),
                        std::mem::size_of::<JobObjectExtendedLimitInformation>() as Dword,
                    )
                };

                if ok == 0 {
                    // SAFETY: `job` was created above and has not been shared yet.
                    unsafe {
                        CloseHandle(job);
                    }
                    return None;
                }

                Some(JobHandle(job))
            })
            .as_ref()
            .map(|h| h.0)
    }

    fn assign_process_handle(process: Handle) -> bool {
        if process.is_null() {
            return false;
        }
        let Some(job) = app_job() else {
            return false;
        };
        // SAFETY: `job` is the live singleton job handle and `process` is a valid non-null
        // process handle.
        unsafe { AssignProcessToJobObject(job, process) != 0 }
    }

    pub(super) fn init_app_job_object() {
        let _ = app_job();
    }

    pub(super) fn assign_child_to_app_job(child: &Child) -> bool {
        assign_process_handle(child.as_raw_handle())
    }
}

#[cfg(not(windows))]
mod platform {
    use std::process::Child;

    pub(super) fn init_app_job_object() {}

    pub(super) fn assign_child_to_app_job(_child: &Child) -> bool {
        true
    }
}

/// Initializes the global Windows Job Object with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`.
///
/// Safe to call multiple times; subsequent calls are no-ops. No-op on non-Windows targets.
pub fn init_app_job_object() {
    platform::init_app_job_object();
}

/// Assigns a spawned `std::process::Child` directly via its OS handle (avoiding PID reuse races).
///
/// Returns `true` on success (or unconditionally on non-Windows targets).
pub fn assign_child_to_app_job(child: &Child) -> bool {
    platform::assign_child_to_app_job(child)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(all(windows, target_pointer_width = "64"))]
    #[test]
    fn test_win32_job_object_struct_layouts_64bit() {
        use platform::{
            IoCounters, JobObjectBasicLimitInformation, JobObjectExtendedLimitInformation,
        };
        use std::mem::{align_of, offset_of, size_of};

        assert_eq!(size_of::<JobObjectBasicLimitInformation>(), 64);
        assert_eq!(align_of::<JobObjectBasicLimitInformation>(), 8);
        assert_eq!(offset_of!(JobObjectBasicLimitInformation, per_process_user_time_limit), 0);
        assert_eq!(offset_of!(JobObjectBasicLimitInformation, per_job_user_time_limit), 8);
        assert_eq!(offset_of!(JobObjectBasicLimitInformation, limit_flags), 16);
        assert_eq!(offset_of!(JobObjectBasicLimitInformation, minimum_working_set_size), 24);
        assert_eq!(offset_of!(JobObjectBasicLimitInformation, maximum_working_set_size), 32);
        assert_eq!(offset_of!(JobObjectBasicLimitInformation, active_process_limit), 40);
        assert_eq!(offset_of!(JobObjectBasicLimitInformation, affinity), 48);
        assert_eq!(offset_of!(JobObjectBasicLimitInformation, priority_class), 56);
        assert_eq!(offset_of!(JobObjectBasicLimitInformation, scheduling_class), 60);

        assert_eq!(size_of::<IoCounters>(), 48);
        assert_eq!(align_of::<IoCounters>(), 8);

        assert_eq!(size_of::<JobObjectExtendedLimitInformation>(), 144);
        assert_eq!(align_of::<JobObjectExtendedLimitInformation>(), 8);
        assert_eq!(offset_of!(JobObjectExtendedLimitInformation, basic_limit_information), 0);
        assert_eq!(offset_of!(JobObjectExtendedLimitInformation, io_info), 64);
        assert_eq!(offset_of!(JobObjectExtendedLimitInformation, process_memory_limit), 112);
        assert_eq!(offset_of!(JobObjectExtendedLimitInformation, job_memory_limit), 120);
        assert_eq!(offset_of!(JobObjectExtendedLimitInformation, peak_process_memory_used), 128);
        assert_eq!(offset_of!(JobObjectExtendedLimitInformation, peak_job_memory_used), 136);
    }

    #[test]
    fn test_init_app_job_object_idempotent() {
        init_app_job_object();
        init_app_job_object();
        #[cfg(windows)]
        {
            assert!(platform::app_job().is_some());
        }
    }
}
