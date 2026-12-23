//! 项目根目录 `logs/` 下的文件日志。
//!
//! 用于排查 SSH 连接、cwd 探测、读写通道与前端异常；按天分文件追加写入，
//! 单文件超过 5MB 时轮转为 `*-prev.log`。日志不记录密码等凭据。

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::PathBuf;
use std::sync::Mutex;
#[cfg(not(windows))]
use std::time::{SystemTime, UNIX_EPOCH};

static LOG_LOCK: Mutex<()> = Mutex::new(());
const MAX_LOG_BYTES: u64 = 5 * 1024 * 1024;

struct DateTime {
    year: i32,
    month: u32,
    day: u32,
    hour: u32,
    minute: u32,
    second: u32,
    millis: u32,
}

/// 把字节流转成可读预览：可打印 ASCII 原样保留，其余输出 `\xNN`，
/// 避免 ANSI 控制序列 / 二进制字节污染日志文件，也避免中文编码歧义。
pub fn preview_bytes(data: &[u8], limit: usize) -> String {
    let mut out = String::new();
    for &b in data.iter().take(limit) {
        if (0x20..=0x7e).contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("\\x{b:02x}"));
        }
    }
    if data.len() > limit {
        out.push_str(&format!("...(+{} bytes)", data.len() - limit));
    }
    out
}

#[cfg(windows)]
fn now_local() -> DateTime {
    #[repr(C)]
    #[derive(Default)]
    struct WinSystemTime {
        w_year: u16,
        w_month: u16,
        w_day_of_week: u16,
        w_day: u16,
        w_hour: u16,
        w_minute: u16,
        w_second: u16,
        w_milliseconds: u16,
    }
    unsafe extern "system" {
        fn GetLocalTime(lp_system_time: *mut WinSystemTime);
    }
    let mut st = WinSystemTime::default();
    unsafe { GetLocalTime(&mut st) };
    DateTime {
        year: st.w_year as i32,
        month: st.w_month as u32,
        day: st.w_day as u32,
        hour: st.w_hour as u32,
        minute: st.w_minute as u32,
        second: st.w_second as u32,
        millis: st.w_milliseconds as u32,
    }
}

#[cfg(not(windows))]
fn now_local() -> DateTime {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    let secs = now.as_secs() as i64;
    let millis = now.subsec_millis();
    // Howard Hinnant 的 civil_from_days 算法，Unix epoch 1970-01-01 = day 0
    let days = secs.div_euclid(86400);
    let rem = secs.rem_euclid(86400);
    let z = days + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = (z - era * 146097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    DateTime {
        year: (y + if m <= 2 { 1 } else { 0 }) as i32,
        month: m as u32,
        day: d as u32,
        hour: (rem / 3600) as u32,
        minute: (rem % 3600 / 60) as u32,
        second: (rem % 60) as u32,
        millis,
    }
}

/// 定位项目根目录：从 exe 所在目录、当前工作目录向上找 `package.json` 或 `src-tauri/Cargo.toml`。
/// 这样即使从 `build-release/portable/miao-shell.exe` 启动，日志也会落到项目根的 `logs/`。
fn log_dir() -> PathBuf {
    let mut bases = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            bases.push(dir.to_path_buf());
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        bases.push(cwd);
    }
    for base in bases {
        let mut cur = Some(base);
        while let Some(dir) = cur {
            if dir.join("package.json").exists() || dir.join("src-tauri/Cargo.toml").exists() {
                return dir.join("logs");
            }
            cur = dir.parent().map(|p| p.to_path_buf());
        }
    }
    std::env::current_exe()
        .ok()
        .and_then(|e| e.parent().map(|p| p.join("logs")))
        .unwrap_or_else(|| PathBuf::from("logs"))
}

/// 追加一行日志。任何写盘失败都静默忽略，绝不影响 SSH 主流程。
pub fn log(level: &str, tag: &str, message: &str) {
    let dt = now_local();
    let line = format!(
        "{:04}-{:02}-{:02} {:02}:{:02}:{:02}.{:03} [{level}] [{tag}] {message}\n",
        dt.year, dt.month, dt.day, dt.hour, dt.minute, dt.second, dt.millis
    );
    let Ok(_guard) = LOG_LOCK.lock() else {
        return;
    };
    let dir = log_dir();
    if fs::create_dir_all(&dir).is_err() {
        return;
    }
    let name = format!("miao-shell-{:04}-{:02}-{:02}.log", dt.year, dt.month, dt.day);
    let path = dir.join(name);
    if let Ok(meta) = fs::metadata(&path) {
        if meta.len() > MAX_LOG_BYTES {
            let mut prev = path.clone();
            prev.set_file_name(format!(
                "miao-shell-{:04}-{:02}-{:02}-prev.log",
                dt.year, dt.month, dt.day
            ));
            let _ = fs::rename(&path, prev);
        }
    }
    if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(&path) {
        let _ = file.write_all(line.as_bytes());
        let _ = file.flush();
    }
}

/// 前端通过 Tauri IPC 写日志。
#[tauri::command]
pub fn log_event(level: String, tag: String, message: String) {
    log(&level, &tag, &message);
}
