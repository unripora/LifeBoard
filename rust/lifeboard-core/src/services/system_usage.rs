//! 自身资源占用采样与清理（`system.usage` / `system.trim`）。
//!
//! 只服务于「资源占用」卡片：返回当前进程与 WebView 子进程的内存，
//! 并提供一次工作集回收。数字口径见 `documents/custom-css-guide.md` 的性能章节。
//!
//! - Windows：用 ToolHelp 枚举后代进程，按 `msedgewebview2.exe` 归入渲染/GPU 合计；
//!   清理调用 `EmptyWorkingSet`，只降低工作集，不承诺释放系统内存。
//! - Linux / Android：读 `/proc/self/status` 的 VmRSS；清理不支持（Android 由 Kotlin 侧处理）。
//!
//! 不引入 sysinfo：Windows 侧只用 windows-sys，避免额外的大依赖与交叉编译风险。

use crate::bridge::Dispatcher;
use serde_json::{json, Value};
use std::time::{SystemTime, UNIX_EPOCH};

/// 注册资源方法与清理方法。
pub fn register(dispatcher: &mut Dispatcher) {
    dispatcher.register("system.usage", |_| Ok(usage()));
    dispatcher.register("system.trim", |_| Ok(trim()));
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[cfg(windows)]
fn usage() -> Value {
    let app_pid = std::process::id();
    let app_mb = process_mb(app_pid).unwrap_or(0);
    let mut processes = vec![json!({
        "label": "主进程",
        "pid": app_pid,
        "mb": app_mb,
        "kind": "app",
    })];
    let mut render_mb = 0u64;
    for (index, pid) in webview_pids(app_pid).into_iter().enumerate() {
        let Some(mb) = process_mb(pid) else { continue };
        render_mb += mb;
        processes.push(json!({
            "label": format!("WebView 进程 #{}", index + 1),
            "pid": pid,
            "mb": mb,
            "kind": "render",
        }));
    }
    let total = app_mb + render_mb;
    json!({
        "platform": "desktop",
        "totalMb": total,
        "appMb": app_mb,
        "renderMb": render_mb,
        "gpuMb": 0,
        "cpuPercent": Value::Null,
        "heapUsedMb": Value::Null,
        "heapMaxMb": Value::Null,
        "threads": Value::Null,
        "uptimeSec": 0,
        "sampledAt": now_ms(),
        "processes": processes,
    })
}

#[cfg(not(windows))]
fn usage() -> Value {
    let app_mb = proc_rss_mb().unwrap_or(0);
    let threads = proc_threads();
    json!({
        "platform": if cfg!(target_os = "android") { "android" } else { "desktop" },
        "totalMb": app_mb,
        "appMb": app_mb,
        "renderMb": 0,
        "gpuMb": 0,
        "cpuPercent": Value::Null,
        "heapUsedMb": Value::Null,
        "heapMaxMb": Value::Null,
        "threads": threads,
        "uptimeSec": 0,
        "sampledAt": now_ms(),
        "processes": [{
            "label": "主进程",
            "pid": std::process::id(),
            "mb": app_mb,
            "kind": "app",
        }],
    })
}

#[cfg(windows)]
fn trim() -> Value {
    let app_pid = std::process::id();
    let before = usage_total_mb(app_pid);
    unsafe {
        use windows_sys::Win32::System::ProcessStatus::EmptyWorkingSet;
        use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcess, PROCESS_QUERY_INFORMATION, PROCESS_SET_QUOTA};
        EmptyWorkingSet(GetCurrentProcess());
        for pid in webview_pids(app_pid) {
            let handle = OpenProcess(PROCESS_QUERY_INFORMATION | PROCESS_SET_QUOTA, 0, pid);
            if !handle.is_null() {
                EmptyWorkingSet(handle);
                windows_sys::Win32::Foundation::CloseHandle(handle);
            }
        }
    }
    let after = usage_total_mb(app_pid);
    json!({
        "supported": true,
        "beforeMb": before,
        "afterMb": after,
        "freedMb": before.saturating_sub(after),
        "actions": ["emptyWorkingSet"],
        "note": "已回收工作集，系统总内存不变，随后可能回升",
    })
}

#[cfg(not(windows))]
fn trim() -> Value {
    let total = proc_rss_mb().unwrap_or(0);
    json!({
        "supported": false,
        "beforeMb": total,
        "afterMb": total,
        "freedMb": 0,
        "actions": [],
        "note": "当前平台不支持工作集回收",
    })
}

#[cfg(windows)]
fn usage_total_mb(app_pid: u32) -> u64 {
    let mut total = process_mb(app_pid).unwrap_or(0);
    for pid in webview_pids(app_pid) {
        total += process_mb(pid).unwrap_or(0);
    }
    total
}

#[cfg(windows)]
fn process_mb(pid: u32) -> Option<u64> {
    use windows_sys::Win32::System::ProcessStatus::{
        K32GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS, PROCESS_MEMORY_COUNTERS_EX2,
    };
    use windows_sys::Win32::System::Threading::{
        GetCurrentProcess, OpenProcess, PROCESS_QUERY_INFORMATION, PROCESS_VM_READ,
    };
    unsafe {
        let handle = if pid == std::process::id() {
            GetCurrentProcess()
        } else {
            OpenProcess(PROCESS_QUERY_INFORMATION | PROCESS_VM_READ, 0, pid)
        };
        if handle.is_null() {
            return None;
        }
        // 口径对齐任务管理器「内存」列：私有工作集（PrivateWorkingSetSize），
        // 不含 Chromium 的共享页。WorkingSetSize 含共享页会偏高，
        // PrivateUsage 是提交量（commit），同样会偏高，都不能用。
        let mut counters: PROCESS_MEMORY_COUNTERS_EX2 = std::mem::zeroed();
        counters.cb = std::mem::size_of::<PROCESS_MEMORY_COUNTERS_EX2>() as u32;
        let ok = K32GetProcessMemoryInfo(
            handle,
            &mut counters as *mut PROCESS_MEMORY_COUNTERS_EX2 as *mut PROCESS_MEMORY_COUNTERS,
            std::mem::size_of::<PROCESS_MEMORY_COUNTERS_EX2>() as u32,
        );
        if pid != std::process::id() {
            windows_sys::Win32::Foundation::CloseHandle(handle);
        }
        if ok == 0 {
            None
        } else {
            Some(counters.PrivateWorkingSetSize as u64 / 1024 / 1024)
        }
    }
}

/// 当前进程的所有后代里、可执行名为 WebView2 的进程。
#[cfg(windows)]
fn webview_pids(root: u32) -> Vec<u32> {
    use windows_sys::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
        TH32CS_SNAPPROCESS,
    };

    let mut entries: Vec<(u32, u32, String)> = Vec::new();
    unsafe {
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snapshot == INVALID_HANDLE_VALUE {
            return Vec::new();
        }
        let mut entry: PROCESSENTRY32W = std::mem::zeroed();
        entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
        if Process32FirstW(snapshot, &mut entry) != 0 {
            loop {
                let name = String::from_utf16_lossy(
                    &entry.szExeFile[..entry
                        .szExeFile
                        .iter()
                        .position(|c| *c == 0)
                        .unwrap_or(entry.szExeFile.len())],
                );
                entries.push((entry.th32ProcessID, entry.th32ParentProcessID, name));
                if Process32NextW(snapshot, &mut entry) == 0 {
                    break;
                }
            }
        }
        CloseHandle(snapshot);
    }

    // 先建「父 → 子」索引，再广度优先收集后代，避免 2 秒轮询时反复全表扫描
    let mut children: std::collections::HashMap<u32, Vec<(u32, String)>> =
        std::collections::HashMap::new();
    for (pid, ppid, name) in entries {
        children.entry(ppid).or_default().push((pid, name));
    }
    let mut result = Vec::new();
    let mut frontier = vec![root];
    while let Some(parent) = frontier.pop() {
        let Some(list) = children.get(&parent) else {
            continue;
        };
        for (pid, name) in list {
            if *pid == root {
                continue;
            }
            if name.eq_ignore_ascii_case("msedgewebview2.exe") {
                result.push(*pid);
            }
            frontier.push(*pid);
        }
    }
    result
}

#[cfg(not(windows))]
fn proc_rss_mb() -> Option<u64> {
    let status = std::fs::read_to_string("/proc/self/status").ok()?;
    let line = status.lines().find(|line| line.starts_with("VmRSS:"))?;
    let kb: u64 = line.split_whitespace().nth(1)?.parse().ok()?;
    Some(kb / 1024)
}

#[cfg(not(windows))]
fn proc_threads() -> Value {
    let Ok(status) = std::fs::read_to_string("/proc/self/status") else {
        return Value::Null;
    };
    let Some(line) = status.lines().find(|line| line.starts_with("Threads:")) else {
        return Value::Null;
    };
    line.split_whitespace()
        .nth(1)
        .and_then(|value| value.parse::<u64>().ok())
        .map(Value::from)
        .unwrap_or(Value::Null)
}
