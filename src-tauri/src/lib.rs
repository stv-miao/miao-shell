mod ai;
mod crypto;
mod editor;
mod known_hosts;
mod logger;
mod session;

use std::collections::HashMap;
use std::time::Instant;
use std::sync::Arc;

use tauri::{Emitter, Manager, State};
use tokio::sync::Mutex as AsyncMutex;

use editor::{EditorInfo, EditorRegistry};
use known_hosts::{KnownHosts, host_key};
use session::SshSession;

/// 全局应用状态：以会话 id 为键保存所有活跃的 SSH 会话。
///
/// 值为 `Arc<SshSession>`：command 只在临界区内 clone 出句柄便立即释放锁，
/// 随后在锁外等待网络 I/O。避免某个会话的慢操作（如大文件上传）长时间
/// 阻塞其他会话的按键输入与文件浏览。
pub struct AppState {
    sessions: AsyncMutex<HashMap<String, Arc<SshSession>>>,
    /// 外部编辑器会话表，与 SSH 会话表独立，避免互相持锁。
    editors: EditorRegistry,
}

impl AppState {
    /// 取出会话的共享句柄。锁仅覆盖查找与 clone，不覆盖后续网络操作。
    async fn get_session(&self, id: &str) -> Result<Arc<SshSession>, String> {
        let sessions = self.sessions.lock().await;
        sessions
            .get(id)
            .cloned()
            .ok_or_else(|| format!("会话不存在: {id}"))
    }
}

/// 建立 SSH 连接。成功后开启一个交互式 shell，
/// 远端输出通过 `ssh://output` 事件推送，关闭通过 `ssh://closed` 事件推送。
#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn ssh_connect(
    state: State<'_, AppState>,
    app: tauri::AppHandle,
    id: String,
    host: String,
    port: u16,
    username: String,
    password: String,
    cols: u32,
    rows: u32,
) -> Result<(), String> {
    let id_for_output = id.clone();
    let app_for_output = app.clone();
    let id_for_close = id.clone();
    let app_for_close = app.clone();
    let log_close_id = id.clone();

    logger::log(
        "INFO",
        "ssh_connect",
        &format!("begin id={id} {username}@{host}:{port} cols={cols} rows={rows}"),
    );
    let started = Instant::now();

    //  Strict 校验：已信任主机的指纹作为期望值传给握手层。
    //  未信任时为 None，握手层会拒绝并返回 HOST_KEY_UNKNOWN 让前端确认。
    let kh_path = KnownHosts::file_path(
        &app.path().app_data_dir().map_err(|e| format!("获取应用数据目录失败: {e}"))?,
    );
    let kh = KnownHosts::load(&kh_path).await;
    let expected = kh.get(&host_key(&host, port)).map(str::to_string);
    logger::log(
        "INFO",
        "ssh_connect",
        &format!("host_key expected={:?} id={id}", expected.as_deref()),
    );

    let sess = Arc::new(
        match session::connect(
            &host,
            port,
            &username,
            &password,
            cols,
            rows,
            expected.as_deref(),
            move |bytes| {
                logger::log(
                    "DEBUG",
                    "ssh_output",
                    &format!(
                        "id={id_for_output} len={} preview={}",
                        bytes.len(),
                        logger::preview_bytes(&bytes, 160)
                    ),
                );
                let _ = app_for_output.emit(
                    "ssh://output",
                    serde_json::json!({ "id": id_for_output, "data": bytes }),
                );
            },
            move || {
                logger::log("WARN", "ssh_closed", &format!("id={log_close_id} remote closed"));
                let _ = app_for_close.emit(
                    "ssh://closed",
                    serde_json::json!({ "id": id_for_close }),
                );
            },
        )
        .await
        {
            Ok(s) => s,
            Err(e) => {
                logger::log(
                    "ERROR",
                    "ssh_connect",
                    &format!("failed id={id} elapsed={:?} err={e}", started.elapsed()),
                );
                return Err(e);
            }
        },
    );
    logger::log(
        "INFO",
        "ssh_connect",
        &format!("shell ready id={id} elapsed={:?}", started.elapsed()),
    );

    // 一次加锁完成替换，拿到被替换的旧会话；关闭操作放到锁外，避免阻塞其他会话
    let old = {
        let mut sessions = state.sessions.lock().await;
        sessions.insert(id.clone(), sess)
    };
    if let Some(old) = old {
        logger::log("INFO", "ssh_connect", &format!("closing replaced session id={id}"));
        old.close().await;
    }
    Ok(())
}

/// 测试连接：仅完成 TCP 连接、主机密钥校验与密码认证，不开启 shell、不进入会话表。
#[tauri::command]
async fn ssh_test(
    app: tauri::AppHandle,
    host: String,
    port: u16,
    username: String,
    password: String,
) -> Result<(), String> {
    let kh_path = KnownHosts::file_path(
        &app.path().app_data_dir().map_err(|e| format!("获取应用数据目录失败: {e}"))?,
    );
    let kh = KnownHosts::load(&kh_path).await;
    let expected = kh.get(&host_key(&host, port)).map(str::to_string);
    session::test_connection(&host, port, &username, &password, expected.as_deref()).await
}

/// 查询某主机已信任的指纹（无记录返回 None）。前端据此决定是否走首次确认流程。
#[tauri::command]
async fn ssh_host_key_get(
    app: tauri::AppHandle,
    host: String,
    port: u16,
) -> Result<Option<String>, String> {
    let kh_path = KnownHosts::file_path(
        &app.path().app_data_dir().map_err(|e| format!("获取应用数据目录失败: {e}"))?,
    );
    let kh = KnownHosts::load(&kh_path).await;
    Ok(kh.get(&host_key(&host, port)).map(str::to_string))
}

/// 探测服务器公钥指纹，供首次连接前展示给用户确认。
#[tauri::command]
async fn ssh_host_key_probe(host: String, port: u16) -> Result<session::HostKeyInfo, String> {
    session::probe_host_key(&host, port).await
}

/// 信任某个主机的公钥指纹（写入 known_hosts）。
#[tauri::command]
async fn ssh_host_key_trust(
    app: tauri::AppHandle,
    host: String,
    port: u16,
    algorithm: String,
    fingerprint: String,
) -> Result<(), String> {
    let kh_path = KnownHosts::file_path(
        &app.path().app_data_dir().map_err(|e| format!("获取应用数据目录失败: {e}"))?,
    );
    let mut kh = KnownHosts::load(&kh_path).await;
    let _ = algorithm; // 指纹已含算法前缀（SHA256:...），algorithm 仅用于前端展示
    kh.trust(&kh_path, host_key(&host, port), fingerprint).await
}

/// 取消对某个主机的信任（从 known_hosts 移除）。
#[tauri::command]
async fn ssh_host_key_remove(
    app: tauri::AppHandle,
    host: String,
    port: u16,
) -> Result<(), String> {
    let kh_path = KnownHosts::file_path(
        &app.path().app_data_dir().map_err(|e| format!("获取应用数据目录失败: {e}"))?,
    );
    let mut kh = KnownHosts::load(&kh_path).await;
    kh.remove(&kh_path, &host_key(&host, port)).await?;
    Ok(())
}

/// 向指定会话写入用户输入（终端按键字节）
#[tauri::command]
async fn ssh_write(state: State<'_, AppState>, id: String, data: Vec<u8>) -> Result<(), String> {
    let sess = match state.get_session(&id).await {
        Ok(s) => s,
        Err(e) => {
            logger::log("ERROR", "ssh_write", &format!("id={id} err={e}"));
            return Err(e);
        }
    };
    let res = sess.write(data.clone()).await;
    if let Err(ref e) = res {
        logger::log(
            "ERROR",
            "ssh_write",
            &format!("id={id} len={} preview={} err={e}", data.len(), logger::preview_bytes(&data, 80)),
        );
    }
    res
}

/// 通知指定会话终端窗口尺寸变化
#[tauri::command]
async fn ssh_resize(
    state: State<'_, AppState>,
    id: String,
    cols: u32,
    rows: u32,
) -> Result<(), String> {
    let sess = state.get_session(&id).await?;
    sess.resize(cols, rows).await
}

/// 通过独立 exec 通道探测交互 shell 当前目录（不碰终端 PTY，无回显/无闪烁）。
#[tauri::command]
async fn ssh_probe_cwd(state: State<'_, AppState>, id: String) -> Result<Option<String>, String> {
    let sess = state.get_session(&id).await?;
    sess.probe_cwd().await
}

/// 只读探测目标机系统环境（OS / shell / 可用工具），供 AI 助手生成命令时作上下文
#[tauri::command]
async fn ssh_probe_env(state: State<'_, AppState>, id: String) -> Result<session::RemoteEnv, String> {
    let sess = state.get_session(&id).await?;
    Ok(sess.probe_env().await)
}

/// 列出远程目录内容
#[tauri::command]
async fn sftp_list(
    state: State<'_, AppState>,
    id: String,
    path: String,
) -> Result<Vec<session::SftpEntry>, String> {
    let sess = state.get_session(&id).await?;
    sess.sftp_list(&path).await
}

/// 获取远程起始目录
#[tauri::command]
async fn sftp_home(state: State<'_, AppState>, id: String) -> Result<String, String> {
    let sess = state.get_session(&id).await?;
    sess.sftp_home().await
}

/// 批量上传本地文件到指定远程目录
#[tauri::command]
async fn sftp_upload(
    state: State<'_, AppState>,
    id: String,
    paths: Vec<String>,
    remote_dir: String,
) -> Result<Vec<session::UploadResult>, String> {
    let sess = state.get_session(&id).await?;
    sess.sftp_upload(paths, &remote_dir).await
}

/// 加密明文密码（MAC 作盐 + AES-GCM），输出 `v1.<base64>` 密文
#[tauri::command]
fn crypto_encrypt(plaintext: String) -> Result<String, String> {
    crypto::encrypt(&plaintext)
}

/// 解密 `v1.<base64>` 密文；非密文格式原样返回（兼容历史明文）
#[tauri::command]
fn crypto_decrypt(payload: String) -> Result<String, String> {
    crypto::decrypt(&payload)
}

/// AI 助手：把自然语言转换成一条 shell 命令。
/// 同步函数由 Tauri 放到阻塞线程池执行，不占用异步运行时。
#[tauri::command]
fn ai_generate_command(
    base_url: String,
    api_key: String,
    model: String,
    prompt: String,
    cwd: String,
    env: String,
) -> Result<String, String> {
    ai::generate_command(&base_url, &api_key, &model, &prompt, &cwd, &env)
}

/// 外部编辑器：下载远程文件到临时目录并用本机程序打开。
/// editor_path 为空时使用系统记事本。后台自动监听保存并回写远程。
#[tauri::command]
async fn editor_open_file(
    state: State<'_, AppState>,
    app: tauri::AppHandle,
    id: String,
    remote_path: String,
    editor_path: String,
) -> Result<EditorInfo, String> {
    let sess = state.get_session(&id).await?;
    editor::open_file(sess, state.editors.clone(), app, &id, &remote_path, &editor_path).await
}

/// 列出当前所有外部编辑器会话，供前端展示「编辑中」状态。
#[tauri::command]
async fn editor_list(state: State<'_, AppState>) -> Result<Vec<EditorInfo>, String> {
    Ok(state.editors.list().await)
}

/// 主动关闭一个外部编辑器会话（放弃回写并清理临时文件）。
#[tauri::command]
async fn editor_close(
    state: State<'_, AppState>,
    app: tauri::AppHandle,
    edit_id: String,
) -> Result<(), String> {
    state.editors.close_one(&edit_id, &app).await
}

/// 冲突决策：overwrite=true 用本地覆盖远程，false 放弃本地改动。
#[tauri::command]
async fn editor_resolve_conflict(
    state: State<'_, AppState>,
    app: tauri::AppHandle,
    edit_id: String,
    overwrite: bool,
) -> Result<(), String> {
    let sess_info = state
        .editors
        .get(&edit_id)
        .await
        .ok_or_else(|| format!("编辑会话不存在: {edit_id}"))?;
    let sess = state.get_session(&sess_info.session_id).await?;
    editor::resolve_conflict(&sess, &sess_info, &app, overwrite).await
}

/// 重命名远程文件或目录
#[tauri::command]
async fn sftp_rename(
    state: State<'_, AppState>,
    id: String,
    old_path: String,
    new_path: String,
) -> Result<(), String> {
    let sess = state.get_session(&id).await?;
    sess.sftp_rename(&old_path, &new_path).await
}

/// 删除远程文件或空目录
#[tauri::command]
async fn sftp_remove(
    state: State<'_, AppState>,
    id: String,
    path: String,
    is_dir: bool,
) -> Result<(), String> {
    let sess = state.get_session(&id).await?;
    sess.sftp_remove(&path, is_dir).await
}

/// 修改远程文件或目录的 Unix 权限，可按范围递归作用于子项
#[tauri::command]
async fn sftp_set_permissions(
    state: State<'_, AppState>,
    id: String,
    path: String,
    mode: u32,
    recursive: bool,
    scope: String,
) -> Result<session::PermResult, String> {
    let sess = state.get_session(&id).await?;
    sess.sftp_set_permissions(&path, mode, recursive, &scope).await
}

/// 下载远程文件或目录到本地目录
#[tauri::command]
async fn sftp_download(
    state: State<'_, AppState>,
    app: tauri::AppHandle,
    id: String,
    task_id: String,
    remote_path: String,
    local_dir: String,
    is_dir: bool,
) -> Result<Vec<session::DownloadResult>, String> {
    let sess = state.get_session(&id).await?;
    let app_for_progress = app.clone();
    let task_id_for_progress = task_id.clone();
    sess.sftp_download(&remote_path, &local_dir, is_dir, move |name, transferred, total| {
        let _ = app_for_progress.emit(
            "sftp://download-progress",
            serde_json::json!({
                "id": task_id_for_progress.clone(),
                "name": name,
                "transferred": transferred,
                "total": total,
            }),
        );
    })
    .await
}

/// 主动断开指定会话
#[tauri::command]
async fn ssh_disconnect(
    state: State<'_, AppState>,
    app: tauri::AppHandle,
    id: String,
) -> Result<(), String> {
    // 先从表中摘除并释放锁，再在锁外关闭连接
    let sess = {
        let mut sessions = state.sessions.lock().await;
        sessions.remove(&id)
    };
    logger::log("INFO", "ssh_disconnect", &format!("id={id} found={}", sess.is_some()));
    // 该连接上的外部编辑器会话一并结束，避免后台任务持有已断开的会话句柄
    let editors = state.editors.list().await;
    for e in editors.into_iter().filter(|e| e.session_id == id) {
        state.editors.close_one(&e.id, &app).await.ok();
    }
    if let Some(sess) = sess {
        sess.close().await;
    }
    Ok(())
}

/// 应用退出时同步清理程序目录下的临时文件。
fn cleanup_editor_tmp() {
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            let _ = std::fs::remove_dir_all(dir.join("tmp"));
        }
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .manage(AppState {
            sessions: AsyncMutex::new(HashMap::new()),
            editors: EditorRegistry::new(),
        })
        .invoke_handler(tauri::generate_handler![
            ssh_connect,
            ssh_test,
            ssh_host_key_get,
            ssh_host_key_probe,
            ssh_host_key_trust,
            ssh_host_key_remove,
            ssh_write,
            ssh_resize,
            ssh_probe_cwd,
            ssh_probe_env,
            ssh_disconnect,
            sftp_list,
            sftp_home,
            sftp_upload,
            sftp_rename,
            sftp_remove,
            sftp_set_permissions,
            sftp_download,
            editor_open_file,
            editor_list,
            editor_close,
            editor_resolve_conflict,
            crypto_encrypt,
            crypto_decrypt,
            ai_generate_command,
            logger::log_event
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application");

    logger::log("INFO", "app", "started");

    app.run(|_app, event| {
        if matches!(event, tauri::RunEvent::Exit) {
            cleanup_editor_tmp();
        }
    });
}
