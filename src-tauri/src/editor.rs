//! 外部编辑器会话：把远程文件下载到本地临时副本，用本机程序打开，
//! 并在用户编辑保存后自动回写远程。
//!
//! 前端 CSP 只允许 ipc:，无法读取本地文件、指定外部程序或监听文件变化，
//! 因此下载、进程启动、保存检测与回写全部在后端完成。
//!
//! 同步触发采用双机制：
//! 1. 轮询本地文件签名（size + mtime），连续两轮一致才回写，避免读到写了一半的文件；
//! 2. 编辑器进程退出时做一次最终同步，覆盖「保存后立即关闭」的场景。
//! 回写前比对远程签名，若被他人改动则暂停自动回写并发冲突事件，等用户决策。

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::{Child, Command};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::Serialize;
use tauri::Emitter;
use tokio::sync::Mutex as AsyncMutex;

use crate::session::{RemoteStat, SshSession, sanitize_remote_name};

/// 轮询间隔：兼顾「保存即回写」的响应速度与文件 I/O 开销。
const POLL_INTERVAL: Duration = Duration::from_millis(800);
/// 稳定确认所需的连续相同签名轮数：防止 Notepad++ 写入过程中读到半截内容。
const STABLE_ROUNDS: u8 = 2;

/// 本地文件签名：修改时间（纳秒）+ 大小。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct LocalSig {
    mtime_nanos: u128,
    size: u64,
}

/// 一次外部编辑会话的共享状态。由 AppState 的 HashMap 以 edit_id 为键持有。
pub struct EditorSession {
    pub id: String,
    pub session_id: String,
    pub remote_path: String,
    pub local_path: PathBuf,
    /// 打开时记录的远程签名，用于冲突检测
    baseline: AsyncMutex<RemoteStat>,
    /// 已成功回写到本地的签名：只有本地签名变化才触发新的回写
    last_uploaded: AsyncMutex<Option<LocalSig>>,
    /// 冲突时暂停自动回写，等待用户决策（overwrite / discard）
    paused: AtomicBool,
    /// 会话是否已请求结束（用户关闭 / 应用退出 / 连接断开）
    closed: AtomicBool,
}

/// 前端展示用的会话摘要。
#[derive(Debug, Clone, Serialize)]
pub struct EditorInfo {
    pub id: String,
    pub session_id: String,
    pub remote_path: String,
    pub local_path: String,
    /// 是否因冲突暂停
    pub paused: bool,
}

impl EditorSession {
    fn info(&self) -> EditorInfo {
        EditorInfo {
            id: self.id.clone(),
            session_id: self.session_id.clone(),
            remote_path: self.remote_path.clone(),
            local_path: self.local_path.to_string_lossy().into_owned(),
            paused: self.paused.load(Ordering::Acquire),
        }
    }
}

/// 全局编辑会话表。与 AppState 的 SSH 会话表分离，避免互相持锁。
/// 内部用 Arc 包裹，便于后台任务 clone 出 'static 句柄做清理。
#[derive(Clone)]
pub struct EditorRegistry {
    sessions: Arc<AsyncMutex<HashMap<String, Arc<EditorSession>>>>,
}

impl EditorRegistry {
    pub fn new() -> Self {
        Self {
            sessions: Arc::new(AsyncMutex::new(HashMap::new())),
        }
    }

    /// 取出会话句柄，锁仅覆盖查找与 clone。
    pub async fn get(&self, id: &str) -> Option<Arc<EditorSession>> {
        let sessions = self.sessions.lock().await;
        sessions.get(id).cloned()
    }

    pub async fn insert(&self, session: Arc<EditorSession>) {
        let mut sessions = self.sessions.lock().await;
        sessions.insert(session.id.clone(), session);
    }

    /// 摘除会话（不在这里做清理，清理由调用方在锁外完成）。
    pub async fn remove(&self, id: &str) -> Option<Arc<EditorSession>> {
        let mut sessions = self.sessions.lock().await;
        sessions.remove(id)
    }

    pub async fn list(&self) -> Vec<EditorInfo> {
        let sessions = self.sessions.lock().await;
        sessions.values().map(|s| s.info()).collect()
    }

    /// 应用退出 / 连接断开时批量结束所有会话。
    /// 进程退出主路径由 lib.rs 的同步清理兜底，此方法保留供后续按需调用。
    #[allow(dead_code)]
    pub async fn close_all(&self) {
        let sessions: Vec<_> = {
            let map = self.sessions.lock().await;
            map.values().cloned().collect()
        };
        for s in sessions {
            s.closed.store(true, Ordering::Release);
            let _ = tokio::fs::remove_file(&s.local_path).await;
        }
        self.sessions.lock().await.clear();
    }

    /// 关闭指定会话：发事件、清理临时文件、从表中摘除。
    pub async fn close_one(&self, id: &str, app: &tauri::AppHandle) -> Result<(), String> {
        let session = self
            .remove(id)
            .await
            .ok_or_else(|| format!("编辑会话不存在: {id}"))?;
        session.closed.store(true, Ordering::Release);
        let _ = tokio::fs::remove_file(&session.local_path).await;
        let _ = app.emit(
            "editor://closed",
            serde_json::json!({ "id": id, "sessionId": session.session_id }),
        );
        Ok(())
    }
}

/// 取安全文件名，并把 Windows 保留字符替换为下划线。
/// 净化规则复用 session::sanitize_remote_name（单一来源），此处只做本地文件名适配。
fn safe_local_name(raw: &str) -> Result<String, String> {
    let name = sanitize_remote_name(raw)?;
    Ok(name
        .chars()
        .map(|c| match c {
            '<' | '>' | ':' | '"' | '|' | '?' | '*' => '_',
            _ => c,
        })
        .collect())
}

/// 为一次打开操作生成隔离的本地路径：{程序目录}/tmp/{session}/{ts}/{name}
/// 用会话 id 与毫秒时间戳建独立子目录，避免不同服务器同名文件互相覆盖。
/// 根目录固定在 exe 同级的 tmp 文件夹，便于集中管理，不散落在系统临时目录。
/// 注意：文件名必须与 sftp_download 的落盘名严格一致（都用 sanitize_remote_name），
/// 否则下载完成后按带前缀的名字校验会失败。
fn temp_file_path(session_id: &str, remote_path: &str) -> Result<PathBuf, String> {
    let name = sanitize_remote_name(remote_path)?;
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|e| format!("获取系统时间失败: {e}"))?
        .as_millis();
    let safe_session = safe_local_name(session_id).unwrap_or_else(|_| "s".to_string());
    let exe_dir = std::env::current_exe()
        .map_err(|e| format!("获取程序目录失败: {e}"))?
        .parent()
        .ok_or_else(|| "无法确定程序目录".to_string())?
        .to_path_buf();
    Ok(exe_dir
        .join("tmp")
        .join(safe_session)
        .join(ts.to_string())
        .join(name))
}

/// 生成随机的 edit_id（时间戳 + 进程内自增计数），避免并发打开时 id 冲突。
fn new_edit_id(session_id: &str) -> String {
    use std::sync::atomic::AtomicU64;
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let seq = COUNTER.fetch_add(1, Ordering::Relaxed);
    format!("edit-{ts}-{seq}-{session_id}")
}

/// 打开远程文件：下载到临时目录 → 启动编辑器 → 派生后台同步任务。
/// 返回会话信息供前端展示。
pub async fn open_file(
    sess: Arc<SshSession>,
    registry: EditorRegistry,
    app: tauri::AppHandle,
    session_id: &str,
    remote_path: &str,
    editor_path: &str,
) -> Result<EditorInfo, String> {
    let local = temp_file_path(session_id, remote_path)?;
    let dir = local.parent().ok_or_else(|| "无法确定临时目录".to_string())?;
    tokio::fs::create_dir_all(dir)
        .await
        .map_err(|e| format!("创建临时目录失败: {e}"))?;

    // 复用现有单文件下载：is_dir=false，进度回调忽略
    let results = sess
        .sftp_download(remote_path, &dir.to_string_lossy(), false, |_, _, _| {})
        .await?;
    let result = results.first().ok_or_else(|| "下载未返回结果".to_string())?;
    if !result.ok {
        return Err(result.error.clone().unwrap_or_else(|| "下载文件失败".into()));
    }
    if !local.exists() {
        return Err(format!("下载完成但本地文件不存在: {}", local.display()));
    }

    // 打开时记录远程签名，作为后续冲突检测的基线
    let baseline = sess
        .sftp_stat(remote_path)
        .await
        .map_err(|e| format!("读取远程文件信息失败: {e}"))?;
    let local_sig = local_sig(&local).ok();

    let mut cmd = build_launch_cmd(editor_path, &local)?;
    let child = cmd
        .spawn()
        .map_err(|e| format!("启动打开程序失败: {e}"))?;

    let edit_id = new_edit_id(session_id);
    let editor = Arc::new(EditorSession {
        id: edit_id.clone(),
        session_id: session_id.to_string(),
        remote_path: remote_path.to_string(),
        local_path: local.clone(),
        baseline: AsyncMutex::new(baseline),
        last_uploaded: AsyncMutex::new(local_sig),
        paused: AtomicBool::new(false),
        closed: AtomicBool::new(false),
    });
    registry.insert(editor.clone()).await;

    let info = editor.info();
    // 后台任务：轮询同步 + 进程退出最终同步
    let registry_for_task = registry.clone();
    let app_for_task = app.clone();
    let local_for_task = local.clone();
    let edit_id_for_task = edit_id.clone();
    let session_id_for_task = session_id.to_string();
    tokio::spawn(async move {
        let result = sync_loop(sess, editor, app_for_task.clone(), child).await;
        if let Err(e) = result {
            let _ = app_for_task.emit(
                "editor://error",
                serde_json::json!({ "id": edit_id_for_task, "error": e }),
            );
        }
        // 任务结束即清理临时文件并从表中摘除
        let _ = tokio::fs::remove_file(&local_for_task).await;
        let _ = registry_for_task.remove(&edit_id_for_task).await;
        let _ = app_for_task.emit(
            "editor://closed",
            serde_json::json!({
                "id": edit_id_for_task,
                "sessionId": session_id_for_task,
            }),
        );
    });

    Ok(info)
}

/// 构造启动命令：非空路径直接 spawn；空路径用系统默认文本查看器。
/// 针对常见编辑器追加「等待/独立实例」参数，让进程生命周期与编辑会话绑定：
/// - Notepad++：-multiInst -nosession 开独立实例，避免单实例模式导致的进程立即退出；
/// - VS Code：--wait 让启动进程阻塞到文件关闭。
/// 其它编辑器不追加参数，回写仍由轮询驱动。
fn build_launch_cmd(editor_path: &str, local: &Path) -> Result<Command, String> {
    let mut cmd = if editor_path.trim().is_empty() {
        system_notepad_cmd()
    } else {
        let path = Path::new(editor_path.trim());
        if !path.exists() {
            return Err(format!("配置的打开程序不存在: {editor_path}"));
        }
        let mut c = Command::new(path);
        let exe_name = path
            .file_name()
            .map(|s| s.to_string_lossy().to_lowercase())
            .unwrap_or_default();
        if exe_name.contains("notepad++") {
            c.arg("-multiInst").arg("-nosession");
        } else if exe_name == "code" || exe_name == "code.exe" {
            c.arg("--wait");
        }
        c
    };
    cmd.arg(local);
    Ok(cmd)
}

/// 系统记事本命令：Windows 用 notepad，macOS 用 open -a TextEdit，
/// Linux 用 xdg-open（未安装时报错由上层提示）。
fn system_notepad_cmd() -> Command {
    #[cfg(target_os = "windows")]
    {
        Command::new("notepad")
    }
    #[cfg(target_os = "macos")]
    {
        let mut c = Command::new("open");
        c.arg("-a").arg("TextEdit");
        c
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        Command::new("xdg-open")
    }
}

/// 读取本地文件签名。
fn local_sig(path: &Path) -> Result<LocalSig, String> {
    let meta = std::fs::metadata(path).map_err(|e| format!("读取本地文件信息失败: {e}"))?;
    let mtime_nanos = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    Ok(LocalSig {
        mtime_nanos,
        size: meta.len(),
    })
}

/// 进程在启动后极短时间内退出，视为单实例编辑器（如 Windows 记事本）把文件
/// 转交给已有窗口后的正常退出，不应据此结束同步任务。
const SINGLE_INSTANCE_GRACE: Duration = Duration::from_secs(3);

/// 后台同步主循环：轮询文件签名 + 等待进程退出，两条路径都触发回写检查。
async fn sync_loop(
    sess: Arc<SshSession>,
    editor: Arc<EditorSession>,
    app: tauri::AppHandle,
    child: Child,
) -> Result<(), String> {
    // 用独立线程等待子进程退出（tokio 未启用 process feature）。
    // 用 watch 而非 Notify：退出信号可能在 select 注册监听前就到达，
    // watch 保留最后一次状态，避免信号丢失导致任务永不结束。
    let (exit_tx, mut exit_rx) = tokio::sync::watch::channel(false);
    std::thread::spawn(move || {
        let mut child = child;
        let _ = child.wait();
        let _ = exit_tx.send(true);
    });

    let started = std::time::Instant::now();
    let mut pending: Option<LocalSig> = None;
    let mut stable_count: u8 = 0;
    let mut exit_notified = false;
    let mut waiting_exit = true;

    loop {
        if editor.closed.load(Ordering::Acquire) {
            return Ok(());
        }

        let should_sync = tokio::select! {
            _ = tokio::time::sleep(POLL_INTERVAL) => {
                // 轮询路径：检查签名是否稳定变化
                poll_local(&editor, &mut pending, &mut stable_count).await?
            }
            changed = exit_rx.changed(), if waiting_exit => {
                let _ = changed;
                waiting_exit = false;
                if *exit_rx.borrow() && started.elapsed() < SINGLE_INSTANCE_GRACE {
                    // 单实例转移：忽略退出信号，继续轮询直到用户显式关闭
                    continue;
                }
                if *exit_rx.borrow() {
                    // 真实退出：强制做一次最终同步
                    exit_notified = true;
                    true
                } else {
                    false
                }
            }
        };

        if should_sync {
            try_upload(&sess, &editor, &app).await?;
            pending = None;
            stable_count = 0;
        }
        // 进程真实退出且已完成最终同步：任务结束，由调用方清理临时文件与会话
        if exit_notified {
            return Ok(());
        }
    }
}

/// 轮询一次本地文件签名。返回是否应触发回写。
async fn poll_local(
    editor: &EditorSession,
    pending: &mut Option<LocalSig>,
    stable_count: &mut u8,
) -> Result<bool, String> {
    let sig = match local_sig(&editor.local_path) {
        Ok(s) => s,
        Err(_) => return Ok(false), // 文件暂时不可读（编辑器原子保存的瞬间），下一轮再试
    };
    let last = *editor.last_uploaded.lock().await;
    match last {
        Some(last_sig) if last_sig == sig => {
            // 已回写过，无新变化
            *pending = None;
            *stable_count = 0;
            Ok(false)
        }
        _ => {
            // 签名与上次回写不同：要求连续 STABLE_ROUNDS 轮一致才动手
            if *pending == Some(sig) {
                *stable_count += 1;
            } else {
                *pending = Some(sig);
                *stable_count = 1;
            }
            Ok(*stable_count >= STABLE_ROUNDS)
        }
    }
}

/// 执行一次回写检查：冲突检测 → SFTP 写回 → 更新基线 → 发事件。
async fn try_upload(
    sess: &SshSession,
    editor: &EditorSession,
    app: &tauri::AppHandle,
) -> Result<(), String> {
    // 会话已关闭（用户放弃 / 连接断开）或冲突暂停期间，不自动回写
    if editor.closed.load(Ordering::Acquire) || editor.paused.load(Ordering::Acquire) {
        return Ok(());
    }

    let sig = local_sig(&editor.local_path)?;
    if editor.last_uploaded.lock().await.as_ref() == Some(&sig) {
        return Ok(()); // 已被其它路径回写过
    }

    // 冲突检测：远程文件在打开期间是否被他人改动
    let current_remote = match sess.sftp_stat(&editor.remote_path).await {
        Ok(s) => Some(s),
        Err(_) => None, // 远程被删除：视为无冲突，照常写回（用户要的就是把文件放回去）
    };
    if let Some(current) = current_remote {
        let baseline = *editor.baseline.lock().await;
        if current != baseline {
            editor.paused.store(true, Ordering::Release);
            let _ = app.emit(
                "editor://conflict",
                serde_json::json!({
                    "id": editor.id,
                    "sessionId": editor.session_id,
                    "remotePath": editor.remote_path,
                    "localPath": editor.local_path.to_string_lossy(),
                }),
            );
            return Ok(());
        }
    }

    // 无冲突：写回远程
    sess.sftp_write_file(&editor.local_path, &editor.remote_path)
        .await?;

    // 回写成功后刷新基线（远程签名已变化）与已回写签名
    if let Some(current) = sess.sftp_stat(&editor.remote_path).await.ok() {
        *editor.baseline.lock().await = current;
    }
    *editor.last_uploaded.lock().await = Some(sig);

    let _ = app.emit(
        "editor://saved",
        serde_json::json!({
            "id": editor.id,
            "sessionId": editor.session_id,
            "remotePath": editor.remote_path,
        }),
    );
    Ok(())
}

/// 用户决策冲突：overwrite 用本地覆盖远程；discard 放弃本地改动。
/// 由 AppState 调用，返回是否需要关闭会话。
pub async fn resolve_conflict(
    sess: &SshSession,
    editor: &EditorSession,
    app: &tauri::AppHandle,
    overwrite: bool,
) -> Result<(), String> {
    if overwrite {
        // 把基线刷新为当前远程状态，解除暂停，下一轮轮询会重新回写
        if let Ok(current) = sess.sftp_stat(&editor.remote_path).await {
            *editor.baseline.lock().await = current;
        }
        *editor.last_uploaded.lock().await = None;
        editor.paused.store(false, Ordering::Release);
        let _ = app.emit(
            "editor://resolved",
            serde_json::json!({ "id": editor.id, "action": "overwrite" }),
        );
    } else {
        // 放弃本地改动：标记关闭，由后台任务或注册表清理
        editor.paused.store(false, Ordering::Release);
        editor.closed.store(true, Ordering::Release);
        let _ = app.emit(
            "editor://resolved",
            serde_json::json!({ "id": editor.id, "action": "discard" }),
        );
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn safe_local_name_strips_path_and_keeps_name() {
        assert_eq!(safe_local_name("/var/log/app.log").unwrap(), "app.log");
        assert_eq!(safe_local_name("C:\\data\\report.txt").unwrap(), "report.txt");
        // 路径穿越取末段后是合法文件名，与 session 净化规则一致
        assert_eq!(safe_local_name("../../etc/passwd").unwrap(), "passwd");
    }

    #[test]
    fn safe_local_name_rejects_dot_and_drive() {
        assert!(safe_local_name("..").is_err());
        assert!(safe_local_name("C:foo").is_err());
    }

    #[test]
    fn safe_local_name_replaces_windows_reserved_chars() {
        // 保留字符位于非盘符位置时才做替换；"x?y*z.txt" 首字节后非冒号，不触发盘符校验
        assert_eq!(safe_local_name("x?y*z.txt").unwrap(), "x_y_z.txt");
        assert_eq!(safe_local_name("report<final>.txt").unwrap(), "report_final_.txt");
    }

    #[test]
    fn temp_file_path_name_matches_sftp_download() {
        // 回归测试：sftp_download 按 sanitize_remote_name(remote) 落盘，
        // temp_file_path 必须返回完全相同的路径，否则下载后会误报「本地文件不存在」。
        for remote in ["/etc/nginx/ip.txt", "C:\\data\\report.txt", "x?y*z.txt"] {
            let local = temp_file_path("sess-123", remote).unwrap();
            let dir = local.parent().unwrap();
            let downloaded = dir.join(sanitize_remote_name(remote).unwrap());
            assert_eq!(local, downloaded, "remote={remote}");
        }
    }

    #[test]
    fn temp_file_path_under_exe_dir_tmp() {
        // 回归测试：临时文件必须集中在 exe 同级的 tmp 下，不散落系统临时目录。
        let local = temp_file_path("sess-123", "ip.txt").unwrap();
        let exe_dir = std::env::current_exe()
            .unwrap()
            .parent()
            .unwrap()
            .to_path_buf();
        assert!(local.starts_with(exe_dir.join("tmp")));
    }
}
