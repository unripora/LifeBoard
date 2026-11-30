//! Windows Job Object：父进程退出时回收 Kotlin 核心，避免孤儿进程。
#![allow(dead_code)]

#[cfg(windows)]
mod imp {
    use std::ffi::c_void;
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::{CloseHandle, BOOL, HANDLE};
    use windows::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, TerminateJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };
    use windows::Win32::System::Threading::{OpenProcess, PROCESS_SET_QUOTA, PROCESS_TERMINATE};

    fn io_err(error: windows::core::Error) -> std::io::Error {
        std::io::Error::other(error.to_string())
    }

    /// 绑定到子进程的 Job：句柄关闭（进程退出/结构体析构）即杀掉 Job 内所有进程。
    pub struct KillOnCloseJob {
        handle: HANDLE,
    }

    // HANDLE 是内核对象句柄，跨线程使用由 Windows 保证安全
    unsafe impl Send for KillOnCloseJob {}
    unsafe impl Sync for KillOnCloseJob {}

    impl KillOnCloseJob {
        pub fn assign(pid: u32) -> std::io::Result<Self> {
            unsafe {
                let job = CreateJobObjectW(None, PCWSTR::null()).map_err(io_err)?;
                let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
                info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                if let Err(error) = SetInformationJobObject(
                    job,
                    JobObjectExtendedLimitInformation,
                    &info as *const _ as *const c_void,
                    std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                ) {
                    let _ = CloseHandle(job);
                    return Err(io_err(error));
                }

                let process = OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, BOOL(0), pid)
                    .map_err(io_err)?;
                let assigned = AssignProcessToJobObject(job, process);
                let _ = CloseHandle(process);
                if let Err(error) = assigned {
                    let _ = CloseHandle(job);
                    return Err(io_err(error));
                }
                Ok(Self { handle: job })
            }
        }

        /// 立即终止 Job 内所有进程（有序退出超时后的兜底）
        pub fn terminate(&self) {
            unsafe {
                let _ = TerminateJobObject(self.handle, 1);
            }
        }
    }

    impl Drop for KillOnCloseJob {
        fn drop(&mut self) {
            unsafe {
                let _ = CloseHandle(self.handle);
            }
        }
    }
}

#[cfg(windows)]
pub use imp::KillOnCloseJob;

/// 非 Windows 平台的占位（本阶段只交付 Windows x64）
#[cfg(not(windows))]
pub struct KillOnCloseJob;

#[cfg(not(windows))]
impl KillOnCloseJob {
    pub fn assign(_pid: u32) -> std::io::Result<Self> {
        Ok(Self)
    }

    pub fn terminate(&self) {}
}
