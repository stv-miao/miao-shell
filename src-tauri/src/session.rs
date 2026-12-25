//! SSH 会话封装：连接、认证、开启交互式 shell，并将读写两端分离以便并发使用。
//!
//! russh 的 channel 读端需要独占可变访问（`wait(&mut self)`），写端的方法则只需 `&self`。
//! 因此连接建立后将 channel 拆分为：
//! - 读半端：移入独立 tokio 任务，循环读取远端输出并通过回调推送给前端；
//! - 写半端：保存在会话结构中，供写入 / 调整窗口 / 关闭命令调用。

use std::future::Future;
use std::path::Path;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use russh::client::{self, Config, Handle, Msg};
use russh::keys::{HashAlg, PublicKeyOrCertificate};
use russh::{ChannelMsg, ChannelWriteHalf};
use russh_sftp::client::SftpSession;
use russh_sftp::protocol::{FileAttributes, FileType};
use serde::Serialize;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::oneshot;

/// 一个 SFTP 文件条目，供前端渲染文件列表。
#[derive(Debug, Clone, Serialize)]
pub struct SftpEntry {
    pub name: String,
    /// dir / file / symlink / other
    pub kind: String,
    /// 字节数（目录通常为 0）
    pub size: u64,
    /// 权限字符串，如 drwxr-xr-x
    pub permissions: String,
    /// Unix 时间戳（秒），前端格式化为本地时间
    pub modified: i64,
}

/// 远程文件签名，用于外部编辑器回写前的冲突检测。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RemoteStat {
    pub size: u64,
    /// Unix 时间戳（秒）
    pub modified: i64,
}

/// 单个文件上传结果，供前端汇总展示。
#[derive(Debug, Clone, Serialize)]
pub struct UploadResult {
    pub name: String,
    pub ok: bool,
    /// 失败原因（成功时为 None）
    pub error: Option<String>,
}

/// 单个下载结果，供前端汇总展示。
#[derive(Debug, Clone, Serialize)]
pub struct DownloadResult {
    pub name: String,
    pub ok: bool,
    /// 失败原因（成功时为 None）
    pub error: Option<String>,
}

/// 权限修改结果：递归过程中允许部分失败，前端据此区分全部成功与部分成功。
#[derive(Debug, Clone, Serialize)]
pub struct PermResult {
    /// 成功修改的条目数
    pub changed: u32,
    /// 失败的条目数
    pub failed: u32,
    /// 首个失败原因（全部成功时为 None）
    pub error: Option<String>,
}

/// 递归修改权限时作用的对象范围。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PermScope {
    /// 文件与目录
    All,
    /// 仅普通文件
    Files,
    /// 仅目录
    Dirs,
}

/// 探测服务器公钥得到的指纹信息，回传给前端做首次信任确认。
#[derive(Debug, Clone, Serialize)]
pub struct HostKeyInfo {
    /// 算法名，如 ssh-ed25519 / rsa-sha2-256
    pub algorithm: String,
    /// OpenSSH 风格指纹，如 SHA256:AbC...
    pub fingerprint: String,
}

/// Strict 模式下密钥校验的判定结果。
#[derive(Debug, Clone)]
pub enum HostKeyVerdict {
    /// 指纹与 known_hosts 记录一致（或首次信任后已写入）
    Ok,
    /// 主机未信任：返回指纹供前端确认
    Unknown(HostKeyInfo),
    /// 主机已信任但指纹不匹配——疑似中间人攻击
    Mismatch {
        expected: String,
        actual: HostKeyInfo,
    },
}

/// 主机密钥校验策略。
pub enum HostKeyPolicy {
    /// 严格校验：expected 为该 host:port 已信任的指纹（None 表示未信任）。
    /// 校验结果写入 verdict 供调用方读取（russh 的 bool 返回值无法携带原因）。
    Strict {
        expected: Option<String>,
        verdict: Arc<Mutex<Option<HostKeyVerdict>>>,
    },
    /// 探测模式：接受任意密钥以完成握手、捕获指纹，不认证不建 shell。
    /// 捕获结果写入 captured。
    Probe {
        captured: Arc<Mutex<Option<HostKeyInfo>>>,
    },
}

/// russh 客户端事件处理器，在握手期执行主机密钥校验。
pub struct ClientHandler {
    policy: HostKeyPolicy,
}

impl ClientHandler {
    pub fn new(policy: HostKeyPolicy) -> Self {
        Self { policy }
    }
}

impl client::Handler for ClientHandler {
    type Error = russh::Error;

    async fn check_server_key(
        &mut self,
        server_public_key: &PublicKeyOrCertificate,
    ) -> Result<bool, Self::Error> {
        let public = server_public_key.public_key();
        let info = HostKeyInfo {
            algorithm: public.algorithm().as_str().to_string(),
            fingerprint: public.fingerprint(HashAlg::Sha256).to_string(),
        };
        match &self.policy {
            HostKeyPolicy::Probe { captured } => {
                *captured.lock().unwrap() = Some(info);
                Ok(true)
            }
            HostKeyPolicy::Strict { expected, verdict } => {
                let decision = match expected {
                    Some(exp) if exp == &info.fingerprint => HostKeyVerdict::Ok,
                    Some(exp) => HostKeyVerdict::Mismatch {
                        expected: exp.clone(),
                        actual: info,
                    },
                    None => HostKeyVerdict::Unknown(info),
                };
                let accept = matches!(decision, HostKeyVerdict::Ok);
                *verdict.lock().unwrap() = Some(decision);
                Ok(accept)
            }
        }
    }
}

/// 空闲保活间隔：连接静默 30 秒即发送 SSH keepalive 探测。
/// 防止 NAT/防火墙因空闲回收连接——这正是"窗口放一段时间后按键无响应"的根因：
/// 链路已被中间设备断开，但本端未察觉，按键写进了一个死通道。
/// 连续 3 次无响应（约 90 秒）后 russh 判定连接死亡并关闭，触发 ssh://closed，
/// 前端据此把状态置为已断开，用户可重试而非对着假连接继续按键。
const KEEPALIVE_INTERVAL: Duration = Duration::from_secs(30);

/// 统一的客户端配置，连接与测试连接共用，避免两处行为漂移。
fn client_config() -> Arc<Config> {
    Arc::new(Config {
        // None = 禁用空闲超时。注意 Some(0) 会被内部实现当作 sleep(0)，
        // 导致握手未完成就触发 InactivityTimeout（连接失败的真实原因）。
        inactivity_timeout: None,
        // 启用 keepalive：空闲 30 秒探测，最多 3 次无应答即断开。
        // keepalive_max 默认即为 3，这里显式写出以免将来默认值变化。
        keepalive_interval: Some(KEEPALIVE_INTERVAL),
        keepalive_max: 3,
        // 其余算法保持 russh 默认集合（含完整 SAFE_KEX_ORDER）。
        // 不要手动精简 kex 列表：ext-info-c 是扩展标记而非交换算法，
        // 且只留单一算法会显著降低与不同 SSH 服务器的兼容性。
        ..<_>::default()
    })
}

/// 从 verdict 中取回主机密钥校验失败的具体原因，包装成前端可识别的错误码。
/// 前端据此弹出「首次信任 / 指纹变更」确认框，而不是显示笼统的 UnknownKey。
fn host_key_error(verdict: &Mutex<Option<HostKeyVerdict>>, fallback: String) -> String {
    match verdict.lock().ok().and_then(|g| g.clone()) {
        Some(HostKeyVerdict::Unknown(info)) => format!(
            "HOST_KEY_UNKNOWN|{}|{}",
            info.algorithm, info.fingerprint
        ),
        Some(HostKeyVerdict::Mismatch { expected, actual }) => format!(
            "HOST_KEY_MISMATCH|{}|{}|{}",
            actual.algorithm, actual.fingerprint, expected
        ),
        _ => fallback,
    }
}

/// 探测服务器公钥指纹：只完成 KEX 握手（接受任意密钥），不认证、不建 shell。
/// 供前端在首次连接前展示指纹让用户确认。10 秒超时保护。
pub async fn probe_host_key(host: &str, port: u16) -> Result<HostKeyInfo, String> {
    let captured = Arc::new(Mutex::new(None));
    let addr = format!("{host}:{port}");
    let attempt = async {
        let handle = client::connect(
            client_config(),
            addr.as_str(),
            ClientHandler::new(HostKeyPolicy::Probe {
                captured: captured.clone(),
            }),
        )
        .await
        .map_err(|e| format!("连接失败: {e}"))?;
        let _ = handle
            .disconnect(russh::Disconnect::ByApplication, "", "en")
            .await;
        Ok::<(), String>(())
    };
    match tokio::time::timeout(Duration::from_secs(10), attempt).await {
        Ok(result) => result?,
        Err(_) => return Err("探测超时（10 秒），请检查地址与端口".to_string()),
    }
    captured
        .lock()
        .ok()
        .and_then(|g| g.clone())
        .ok_or_else(|| "未能获取主机公钥（握手未完成）".to_string())
}

/// 仅做 TCP 连接 + 主机密钥校验 + 密码认证，用于"测试连接"，不开启 shell、不进入会话表。
/// 10 秒超时保护，避免目标不可达时界面长时间无响应。
pub async fn test_connection(
    host: &str,
    port: u16,
    username: &str,
    password: &str,
    expected_fingerprint: Option<&str>,
) -> Result<(), String> {
    let addr = format!("{host}:{port}");
    let verdict = Arc::new(Mutex::new(None));
    let attempt = async {
        let mut handle = match client::connect(
            client_config(),
            addr.as_str(),
            ClientHandler::new(HostKeyPolicy::Strict {
                expected: expected_fingerprint.map(str::to_string),
                verdict: verdict.clone(),
            }),
        )
        .await
        {
            Ok(h) => h,
            Err(e) => return Err(host_key_error(&verdict, format!("连接失败: {e}"))),
        };
        let auth = handle
            .authenticate_password(username, password)
            .await
            .map_err(|e| format!("认证失败: {e}"))?;
        if !auth.success() {
            return Err("认证失败：用户名或密码错误".to_string());
        }
        let _ = handle
            .disconnect(russh::Disconnect::ByApplication, "", "en")
            .await;
        Ok::<(), String>(())
    };

    match tokio::time::timeout(Duration::from_secs(10), attempt).await {
        Ok(result) => result,
        Err(_) => Err("连接超时（10 秒），请检查地址与端口".to_string()),
    }
}

/// 一个已建立 shell 的 SSH 会话。
pub struct SshSession {
    /// 写半端：其方法仅需 `&self`，可安全地从多个 command 调用
    writer: ChannelWriteHalf<Msg>,
    /// 会话句柄，用于主动断开连接
    handle: Handle<ClientHandler>,
    /// 关闭信号发送端，通知读任务退出。
    /// 用 Mutex 提供内部可变性，使 close() 只需 &self，会话可被 Arc 共享。
    close_tx: Mutex<Option<oneshot::Sender<()>>>,
}

/// 通过同一 SSH 连接的独立 exec 通道探测交互 shell 的当前工作目录。
///
/// 原理（对齐 FinalShell / 开源 finallyshell 的 /proc 方案）：
/// exec 通道与交互 shell 同属一个 sshd 会话进程的子孙。本脚本从自身 PID 沿
/// PPID 向上找到 sshd（含 OpenSSH 9.8+ 的 sshd-session）或 dropbear 祖先，
/// 再在该祖先的子进程里找「带控制终端」的那一个（exec 通道没有 TTY，
/// 所以它就是交互 shell），最后读它的前台进程组（或 shell 自身）的 cwd。
///
/// 只读 /proc，POSIX sh 语法（兼容 BusyBox），不向交互 PTY 写入任何字节，
/// 因此无命令回显、无需 clear、不会闪烁。非 Linux 或 /proc 不可读时静默返回
/// Ok(None)，不影响终端使用。
const CWD_PROBE_SCRIPT: &str = r#"export LC_ALL=C
p=$$
while :; do
  read -r comm 2>/dev/null </proc/$p/comm || exit 0
  case $comm in sshd*|dropbear*) break ;; esac
  read -r s 2>/dev/null </proc/$p/stat || exit 0
  s=${s##*) }
  set -- $s
  [ "$2" -gt 1 ] 2>/dev/null || exit 0
  p=$2
done
kids=$(cat /proc/$p/task/*/children 2>/dev/null)
if [ -z "$kids" ]; then
  for f in /proc/[0-9]*/stat; do
    read -r s 2>/dev/null <$f || continue
    s=${s##*) }
    set -- $s
    [ "$2" = "$p" ] || continue
    c=${f#/proc/}
    kids="$kids ${c%/stat}"
  done
fi
shell=
fg=
for c in $kids; do
  read -r s 2>/dev/null </proc/$c/stat || continue
  s=${s##*) }
  set -- $s
  [ "$5" = 0 ] && continue
  shell=$c
  fg=$6
  break
done
[ -n "$shell" ] || exit 0
d=$(readlink /proc/$fg/cwd 2>/dev/null)
[ -n "$d" ] || d=$(readlink /proc/$shell/cwd 2>/dev/null)
[ -n "$d" ] || exit 0
printf 'MSHELL_CWD:%s\n' "$d"
"#;

/// 目标机系统环境：供 AI 助手生成命令时了解远端 OS / shell / 已装工具，
/// 避免生成 macOS/BSD 或 Ubuntu 专属写法，以及目标机未安装的命令。
#[derive(Debug, Clone, Default, Serialize)]
pub struct RemoteEnv {
    pub kernel: String,
    pub arch: String,
    pub release: String,
    pub os: String,
    pub os_id: String,
    pub shell: String,
    pub tools: Vec<String>,
    /// 压缩成适合放进 LLM prompt 的一行环境描述（空串表示未探测到）
    pub summary: String,
}

impl RemoteEnv {
    /// 压缩成适合放进 LLM prompt 的一行环境描述；完全探测不到时返回空串。
    pub fn to_prompt_text(&self) -> String {
        let mut parts = Vec::new();
        if !self.kernel.is_empty() {
            let mut k = self.kernel.clone();
            if !self.release.is_empty() {
                k.push(' ');
                k.push_str(&self.release);
            }
            if !self.arch.is_empty() {
                k.push_str(", ");
                k.push_str(&self.arch);
            }
            parts.push(k);
        }
        if !self.os.is_empty() {
            parts.push(self.os.clone());
        } else if !self.os_id.is_empty() {
            parts.push(format!("ID={}", self.os_id));
        }
        if !self.shell.is_empty() {
            parts.push(format!("shell={}", self.shell));
        }
        if parts.is_empty() {
            return String::new();
        }
        let mut s = format!("目标机系统：{}", parts.join(" / "));
        if !self.tools.is_empty() {
            s.push_str("；已确认可用工具：");
            s.push_str(&self.tools.join(", "));
        }
        s
    }
}

/// 只读探测目标机系统环境。POSIX sh 语法，输出统一以 `MSHELL_ENV:key=value` 标记，
/// 不向交互 PTY 写任何字节。非 Linux / /proc 不可读时仍会尽量返回 uname 与工具清单。
const ENV_PROBE_SCRIPT: &str = r#"export LC_ALL=C
printf 'MSHELL_ENV:kernel=%s\n' "$(uname -s 2>/dev/null)"
printf 'MSHELL_ENV:arch=%s\n' "$(uname -m 2>/dev/null)"
printf 'MSHELL_ENV:release=%s\n' "$(uname -r 2>/dev/null)"
if [ -r /etc/os-release ]; then
  while IFS= read -r line; do
    case $line in
      PRETTY_NAME=*|ID=*|VERSION_ID=*) printf 'MSHELL_ENV:%s\n' "$line" ;;
    esac
  done < /etc/os-release
fi
p=$$
while :; do
  read -r comm 2>/dev/null </proc/$p/comm || break
  case $comm in sshd*|dropbear*) break ;; esac
  read -r s 2>/dev/null </proc/$p/stat || break
  s=${s##*) }
  set -- $s
  [ "$2" -gt 1 ] 2>/dev/null || break
  p=$2
done
kids=$(cat /proc/$p/task/*/children 2>/dev/null)
if [ -z "$kids" ]; then
  for f in /proc/[0-9]*/stat; do
    read -r s 2>/dev/null <$f || continue
    s=${s##*) }
    set -- $s
    [ "$2" = "$p" ] || continue
    c=${f#/proc/}
    kids="$kids ${c%/stat}"
  done
fi
for c in $kids; do
  read -r s 2>/dev/null </proc/$c/stat || continue
  s=${s##*) }
  set -- $s
  [ "$5" = 0 ] && continue
  sh=$(readlink /proc/$c/exe 2>/dev/null)
  printf 'MSHELL_ENV:shell=%s\n' "${sh##*/}"
  break
done
for c in bash zsh sh git docker podman systemctl journalctl nginx java javac python3 python node npm curl wget jq rg grep sed awk find tar rsync zip unzip lsof ss netstat ps top htop vim mysql redis-cli; do
  command -v "$c" >/dev/null 2>&1 && printf 'MSHELL_ENV:tool=%s\n' "$c"
done
exit 0
"#;

impl SshSession {
    /// 在独立 exec 通道执行只读探测脚本，5 秒超时保护。
    async fn exec_probe(&self, script: &str, tag: &str) -> Result<(Vec<u8>, Vec<u8>), String> {
        let result = tokio::time::timeout(Duration::from_secs(5), async {
            let mut channel = self
                .handle
                .channel_open_session()
                .await
                .map_err(|e| format!("打开 exec 通道失败: {e}"))?;
            channel
                .exec(true, script)
                .await
                .map_err(|e| format!("执行 {tag} 探测失败: {e}"))?;
            let mut out = Vec::new();
            let mut err = Vec::new();
            while let Some(msg) = channel.wait().await {
                match msg {
                    ChannelMsg::Data { data } => out.extend_from_slice(&data),
                    ChannelMsg::ExtendedData { data, .. } => err.extend_from_slice(&data),
                    ChannelMsg::Eof | ChannelMsg::Close => break,
                    _ => {}
                }
            }
            let _ = channel.close().await;
            Ok::<(Vec<u8>, Vec<u8>), String>((out, err))
        })
        .await;

        match result {
            Ok(Ok(pair)) => Ok(pair),
            Ok(Err(e)) => {
                crate::logger::log("WARN", tag, &format!("failed err={e}"));
                Err(e)
            }
            Err(_) => {
                crate::logger::log("WARN", tag, "timeout 5s");
                Err(format!("{tag} 探测超时"))
            }
        }
    }

    /// 从独立 exec 通道读取交互 shell 的当前工作目录。
    /// 5 秒超时保护；探测不到时返回 Ok(None)（非 Linux / hidepid / 自定义 sshd 等场景）。
    pub async fn probe_cwd(&self) -> Result<Option<String>, String> {
        let started = std::time::Instant::now();
        let (out, err) = self.exec_probe(CWD_PROBE_SCRIPT, "cwd_probe").await?;
        let text = String::from_utf8_lossy(&out);
        let dir = text
            .lines()
            .find_map(|line| line.strip_prefix("MSHELL_CWD:"))
            .map(str::trim)
            .filter(|d| {
                d.starts_with('/')
                    && !d.ends_with(" (deleted)")
                    && !d.contains('\n')
                    && !d.contains('\r')
            })
            .map(str::to_string);
        crate::logger::log(
            "DEBUG",
            "cwd_probe",
            &format!(
                "elapsed={:?} out={} err={} dir={:?}",
                started.elapsed(),
                out.len(),
                err.len(),
                dir
            ),
        );
        Ok(dir)
    }

    /// 通过独立 exec 通道只读探测目标机系统环境（内核/发行版/shell/可用工具）。
    /// 探测失败不抛错给前端，返回空结构即可，AI 仍可正常生成命令。
    pub async fn probe_env(&self) -> RemoteEnv {
        let started = std::time::Instant::now();
        let (out, err) = match self.exec_probe(ENV_PROBE_SCRIPT, "env_probe").await {
            Ok(pair) => pair,
            Err(_) => return RemoteEnv::default(),
        };
        let text = String::from_utf8_lossy(&out);
        let mut env = RemoteEnv::default();
        for line in text.lines() {
            let Some(kv) = line.strip_prefix("MSHELL_ENV:") else {
                continue;
            };
            let Some((k, v)) = kv.split_once('=') else {
                continue;
            };
            let v = v.trim().trim_matches('"').trim_matches('\'');
            if v.is_empty() {
                continue;
            }
            match k {
                "kernel" => env.kernel = v.to_string(),
                "arch" => env.arch = v.to_string(),
                "release" => env.release = v.to_string(),
                "os" | "PRETTY_NAME" => env.os = v.to_string(),
                "ID" => env.os_id = v.to_string(),
                "shell" => env.shell = v.to_string(),
                "tool" => {
                    if !env.tools.iter().any(|t| t == v) {
                        env.tools.push(v.to_string());
                    }
                }
                _ => {}
            }
        }
        env.summary = env.to_prompt_text();
        crate::logger::log(
            "DEBUG",
            "env_probe",
            &format!(
                "elapsed={:?} out={} err={} summary={}",
                started.elapsed(),
                out.len(),
                err.len(),
                env.summary
            ),
        );
        env
    }

    /// 在已有 SSH 连接上开一个独立的 SFTP 子系统会话。
    /// 每次操作独立开通道、用完即关，避免与 shell 读任务长期竞争资源。
    async fn open_sftp(&self) -> Result<SftpSession, String> {
        let channel = self
            .handle
            .channel_open_session()
            .await
            .map_err(|e| format!("打开 SFTP 通道失败: {e}"))?;
        channel
            .request_subsystem(true, "sftp")
            .await
            .map_err(|e| format!("启动 SFTP 子系统失败: {e}"))?;
        SftpSession::new(channel.into_stream())
            .await
            .map_err(|e| format!("初始化 SFTP 会话失败: {e}"))
    }

    /// 向远端 shell 写入用户输入
    pub async fn write(&self, data: Vec<u8>) -> Result<(), String> {
        self.writer
            .data_bytes(data)
            .await
            .map_err(|e| format!("写入失败: {e}"))
    }

    /// 通知远端终端窗口尺寸变化（列、行）
    pub async fn resize(&self, cols: u32, rows: u32) -> Result<(), String> {
        self.writer
            .window_change(cols, rows, 0, 0)
            .await
            .map_err(|e| format!("调整窗口失败: {e}"))
    }

    /// 主动关闭会话与连接（幂等，&self 可被多个调用方共享）
    pub async fn close(&self) {
        crate::logger::log("INFO", "session", "close begin");
        let tx = self.close_tx.lock().ok().and_then(|mut g| g.take());
        if let Some(tx) = tx {
            let _ = tx.send(());
        }
        let _ = self.writer.eof().await;
        let _ = self.writer.close().await;
        let _ = self
            .handle
            .disconnect(russh::Disconnect::ByApplication, "", "en")
            .await;
        crate::logger::log("INFO", "session", "close done");
    }

    /// 列出远程目录内容。
    ///
    /// 每次调用在已有 SSH 连接上开一个独立的 sftp subsystem 通道，读取后即关闭。
    /// 目录浏览频次低，无需长期持有 SftpSession；这样也避免与 shell 通道的
    /// 读任务产生资源竞争。
    pub async fn sftp_list(&self, path: &str) -> Result<Vec<SftpEntry>, String> {
        let sftp = self.open_sftp().await?;

        // 解析目标路径的规范形式，供前端展示与后续导航
        let _canonical = sftp.canonicalize(path).await.ok();

        let mut entries = Vec::new();
        let dir = sftp
            .read_dir(path)
            .await
            .map_err(|e| format!("读取目录失败: {e}"))?;
        for item in dir {
            let name = item.file_name();
            if name == "." || name == ".." {
                continue;
            }
            let ft = item.file_type();
            let kind = match ft {
                FileType::Dir => "dir",
                FileType::File => "file",
                FileType::Symlink => "symlink",
                FileType::Other => "other",
            };
            let meta = item.metadata();
            let prefix = if ft.is_dir() { 'd' } else { '-' };
            let permissions = format!("{}{}", prefix, meta.permissions());
            let modified = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_secs() as i64)
                .unwrap_or(0);
            entries.push(SftpEntry {
                name,
                kind: kind.to_string(),
                size: meta.len(),
                permissions,
                modified,
            });
        }

        // 目录在前，同类按名称排序
        entries.sort_by(|a, b| {
            let a_dir = a.kind == "dir";
            let b_dir = b.kind == "dir";
            b_dir.cmp(&a_dir).then_with(|| a.name.cmp(&b.name))
        });

        let _ = sftp.close().await;
        Ok(entries)
    }

    /// 获取远程起始目录（canonicalize(".")）。
    pub async fn sftp_home(&self) -> Result<String, String> {
        let sftp = self.open_sftp().await?;
        let home = sftp
            .canonicalize(".")
            .await
            .map_err(|e| format!("获取起始目录失败: {e}"))?;
        let _ = sftp.close().await;
        Ok(home)
    }

    /// 将本地文件批量上传到指定远程目录。
    ///
    /// `local_paths` 为本地绝对路径；`remote_dir` 为目标目录（前端已判定为目录）。
    /// 逐文件分块读写，避免一次性把大文件载入内存；单个文件失败不影响其他文件，
    /// 结果通过 UploadResult 列表返回给前端逐一展示。
    pub async fn sftp_upload(
        &self,
        local_paths: Vec<String>,
        remote_dir: &str,
    ) -> Result<Vec<UploadResult>, String> {
        let sftp = self.open_sftp().await?;

        let mut results = Vec::with_capacity(local_paths.len());
        for local in local_paths {
            let file_name = Path::new(&local)
                .file_name()
                .map(|s| s.to_string_lossy().into_owned())
                .ok_or_else(|| format!("无法解析文件名: {local}"))?;

            let remote_path = join_remote(remote_dir, &file_name);

            let result = match upload_entry(&sftp, Path::new(&local), &remote_path).await {
                Ok(()) => UploadResult {
                    name: file_name,
                    ok: true,
                    error: None,
                },
                Err(e) => UploadResult {
                    name: file_name,
                    ok: false,
                    error: Some(e),
                },
            };
            results.push(result);
        }

        let _ = sftp.close().await;
        Ok(results)
    }

    /// 读取远程单个文件的签名（大小 + 修改时间秒），用于外部编辑器回写前的冲突检测。
    /// 文件不存在时返回 Err，调用方据此区分「被删除」与「被改动」。
    pub async fn sftp_stat(&self, remote: &str) -> Result<RemoteStat, String> {
        let sftp = self.open_sftp().await?;
        let result = sftp
            .metadata(remote)
            .await
            .map(|meta| RemoteStat {
                size: meta.len(),
                modified: meta
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                    .map(|d| d.as_secs() as i64)
                    .unwrap_or(0),
            })
            .map_err(|e| format!("读取远程文件信息失败: {e}"));
        let _ = sftp.close().await;
        result
    }

    /// 把单个本地文件精确写回指定的远程路径（不经过目录拼接）。
    /// 供外部编辑器回写使用：远程路径打开时已确定，必须原样写回。
    /// 回写前记录远程权限，写完后恢复，避免 sftp.create 的默认权限
    /// 覆盖原文件的可执行位或权限收紧（如 0644 → 0600）。
    pub async fn sftp_write_file(&self, local: &Path, remote: &str) -> Result<(), String> {
        let sftp = self.open_sftp().await?;
        let original_perms = sftp.metadata(remote).await.ok().map(|m| m.permissions);
        let result = upload_one(&sftp, &local.to_string_lossy(), remote).await;
        if result.is_ok() {
            if let Some(Some(perms)) = original_perms {
                let mut attrs = russh_sftp::protocol::FileAttributes::empty();
                attrs.permissions = Some(perms);
                // 权限恢复失败不影响回写成功本身，仅记录失败
                let _ = sftp.set_metadata(remote, attrs).await;
            }
        }
        let _ = sftp.close().await;
        result
    }

    /// 重命名远程文件或目录。
    pub async fn sftp_rename(&self, old_path: &str, new_path: &str) -> Result<(), String> {
        let sftp = self.open_sftp().await?;
        let result = sftp
            .rename(old_path, new_path)
            .await
            .map_err(|e| format!("重命名失败: {e}"));
        let _ = sftp.close().await;
        result
    }

    /// 删除远程文件或目录（目录仅支持空目录）。
    pub async fn sftp_remove(&self, path: &str, is_dir: bool) -> Result<(), String> {
        let sftp = self.open_sftp().await?;
        let result = if is_dir {
            sftp.remove_dir(path).await.map_err(|e| format!("删除目录失败: {e}"))
        } else {
            sftp.remove_file(path).await.map_err(|e| format!("删除文件失败: {e}"))
        };
        let _ = sftp.close().await;
        result
    }

    /// 修改远程文件或目录的 Unix 权限（低 9 位 rwx）。
    ///
    /// `recursive=true` 时遍历目标目录的子树，按 `scope` 过滤要修改的条目；
    /// 符号链接在递归中跳过，避免跟随链接越出目标子树或形成环。
    /// 遍历采用自底向上的顺序（先子项后父目录），避免先收紧父目录执行位
    /// 导致后续无法进入子目录。目标自身始终按所选权限修改。
    pub async fn sftp_set_permissions(
        &self,
        path: &str,
        mode: u32,
        recursive: bool,
        scope: &str,
    ) -> Result<PermResult, String> {
        if mode > 0o777 {
            return Err("权限值超出范围".to_string());
        }
        let scope = match scope {
            "all" => PermScope::All,
            "files" => PermScope::Files,
            "dirs" => PermScope::Dirs,
            _ => return Err(format!("未知的递归范围: {scope}")),
        };
        let sftp = self.open_sftp().await?;
        let remote = path.to_string();
        let mut result = PermResult {
            changed: 0,
            failed: 0,
            error: None,
        };

        // 目标自身失败时直接返回，不继续递归
        apply_permissions(&sftp, &remote, mode).await?;
        result.changed += 1;

        if recursive {
            let meta = sftp
                .metadata(&remote)
                .await
                .map_err(|e| format!("读取目录信息失败: {e}"))?;
            if meta.file_type().is_dir() {
                change_tree_permissions(&sftp, &remote, mode, scope, &mut result).await;
            }
        }
        let _ = sftp.close().await;
        Ok(result)
    }

    /// 把远程文件或目录下载到本地目录。
    ///
    /// `remote_path` 为远程文件或目录绝对路径，`local_dir` 为本地保存目录；
    /// 目标名称取远程路径的最后一段。目录会递归下载整个子树。
    /// 分块读写避免大文件一次性载入内存。
    /// `on_progress(name, transferred, total)` 在每下载一块数据后调用，供前端展示进度。
    pub async fn sftp_download<F>(
        &self,
        remote_path: &str,
        local_dir: &str,
        is_dir: bool,
        on_progress: F,
    ) -> Result<Vec<DownloadResult>, String>
    where
        F: Fn(String, u64, u64) + Send + Sync,
    {
        let sftp = self.open_sftp().await?;
        // 远程路径不可信：取最后一段并净化，防止 `../` 或反斜杠越界写到本地目录外
        let name = sanitize_remote_name(remote_path)
            .map_err(|e| format!("非法的下载文件名: {e}"))?;

        let result = if is_dir {
            // 目录：递归收集并打包为 <name>.zip，避免在本地散落整个子树
            let zip_name = format!("{}.zip", name);
            let zip_path = Path::new(local_dir).join(&zip_name);
            download_dir_as_zip(&sftp, remote_path, &zip_path, &on_progress).await
        } else {
            // 单文件：直接分块下载
            let local_path = Path::new(local_dir).join(&name);
            download_one(&sftp, remote_path, &local_path, &on_progress).await
        };
        let _ = sftp.close().await;

        Ok(vec![DownloadResult {
            name: if is_dir { format!("{}.zip", name) } else { name },
            ok: result.is_ok(),
            error: result.err(),
        }])
    }
}

/// 修改单个远端条目的低 9 位权限，保留文件类型位及 setuid/setgid/sticky 特殊位。
async fn apply_permissions(sftp: &SftpSession, path: &str, mode: u32) -> Result<(), String> {
    let meta = sftp
        .metadata(path)
        .await
        .map_err(|e| format!("读取 {path} 权限失败: {e}"))?;
    let mut attrs = FileAttributes::empty();
    attrs.permissions = Some((meta.permissions.unwrap_or(0) & !0o777) | mode);
    sftp.set_metadata(path, attrs)
        .await
        .map_err(|e| format!("修改 {path} 权限失败: {e}"))
}

/// 自底向上遍历 `root` 子树并按 `scope` 修改权限；单项失败不中断，累计到 `result`。
async fn change_tree_permissions(
    sftp: &SftpSession,
    root: &str,
    mode: u32,
    scope: PermScope,
    result: &mut PermResult,
) {
    // 显式栈保存 (路径, 类型, 是否已展开)；目录先压入“处理自身”标记，
    // 再压入子项，从而保证子项先于父目录被处理。
    let mut stack = vec![(root.to_string(), FileType::Dir, false)];
    while let Some((path, ft, expanded)) = stack.pop() {
        if ft.is_dir() && !expanded {
            stack.push((path.clone(), ft, true));
            match sftp.read_dir(&path).await {
                Ok(entries) => {
                    for entry in entries {
                        let name = entry.file_name();
                        if name == "." || name == ".." {
                            continue;
                        }
                        let child_ft = entry.file_type();
                        // 不跟随符号链接，避免递归越界或成环
                        if child_ft.is_symlink() {
                            continue;
                        }
                        stack.push((entry.path(), child_ft, false));
                    }
                }
                Err(e) => {
                    result.failed += 1;
                    if result.error.is_none() {
                        result.error = Some(format!("读取目录 {path} 失败: {e}"));
                    }
                }
            }
            continue;
        }
        let matched = match scope {
            PermScope::All => true,
            PermScope::Files => ft.is_file(),
            PermScope::Dirs => ft.is_dir(),
        };
        if matched {
            match apply_permissions(sftp, &path, mode).await {
                Ok(()) => result.changed += 1,
                Err(e) => {
                    result.failed += 1;
                    if result.error.is_none() {
                        result.error = Some(e);
                    }
                }
            }
        }
    }
}

/// 从远程路径提取可安全用作本地文件名 / ZIP 条目名的最后一段。
///
/// 远程路径可能来自用户输入，也可能来自服务端返回的目录项，均不可信。
/// 同时按 Unix(`/`) 与 Windows(`\`) 分隔符取最后一段，并拒绝 `.`、`..`、
/// 空字节、盘符前缀，防止 `../` 越界写入与解压时的 Zip Slip。
pub(crate) fn sanitize_remote_name(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim_end_matches(['/', '\\']);
    let last = trimmed
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or("");
    // Windows 会忽略文件名尾部的点与空格，`.. ` 会被当成 `..`，先归一化再判定
    let normalized = last.trim_end_matches(['.', ' ']);
    if normalized.is_empty() || normalized == "." || normalized == ".." {
        return Err(format!("非法文件名: {raw:?}"));
    }
    if last.contains('\0') {
        return Err(format!("文件名含空字节: {raw:?}"));
    }
    // `C:foo` 这类盘符前缀会让 Path::join 产生绝对路径语义
    let bytes = last.as_bytes();
    if bytes.len() >= 2 && bytes[1] == b':' && bytes[0].is_ascii_alphabetic() {
        return Err(format!("文件名含盘符前缀: {raw:?}"));
    }
    Ok(last.to_string())
}

/// 把远程目录递归打包写入一个 ZIP 文件（流式，不把整个目录载入内存）。
///
/// ZIP 条目按相对路径命名（含子目录前缀）。ZipWriter 是同步写入，但每次只写
/// 64KB 块、阻塞时间极短，因此在 async 函数中直接写本地文件即可，无需 spawn_blocking
/// 与跨线程传递 Vec<u8>。进度口径：目录总大小未知，`total` 为 0，
/// `transferred` 为累计已写入字节。
async fn download_dir_as_zip(
    sftp: &SftpSession,
    remote: &str,
    zip_path: &Path,
    on_progress: &(dyn Fn(String, u64, u64) + Sync),
) -> Result<(), String> {
    let file = std::fs::File::create(zip_path)
        .map_err(|e| format!("创建 ZIP 文件失败: {e}"))?;
    let mut zip = zip::ZipWriter::new(file);
    let options = zip::write::SimpleFileOptions::default()
        .compression_method(zip::CompressionMethod::Deflated);

    let mut transferred = 0u64;
    let mut last_report = 0u64;
    zip_entries_recursive(
        sftp,
        remote,
        "",
        &mut zip,
        options,
        &mut transferred,
        &mut last_report,
        on_progress,
    )
    .await?;
    zip.finish().map_err(|e| format!("完成 ZIP 打包失败: {e}"))?;
    Ok(())
}

/// 递归把远程目录写入 ZipWriter：文件流式分块写入，空目录写入目录条目。
#[allow(clippy::too_many_arguments)]
fn zip_entries_recursive<'a>(
    sftp: &'a SftpSession,
    remote: &'a str,
    prefix: &'a str,
    zip: &'a mut zip::ZipWriter<std::fs::File>,
    options: zip::write::SimpleFileOptions,
    transferred: &'a mut u64,
    last_report: &'a mut u64,
    on_progress: &'a (dyn Fn(String, u64, u64) + Sync),
) -> Pin<Box<dyn Future<Output = Result<(), String>> + Send + 'a>> {
    Box::pin(async move {
        let dir = sftp
            .read_dir(remote)
            .await
            .map_err(|e| format!("读取远程目录失败: {e}"))?;
        for item in dir {
            let raw_name = item.file_name();
            if raw_name == "." || raw_name == ".." {
                continue;
            }
            // 服务端返回的文件名不可信：净化后同时用于远程读取与 ZIP 条目名，
            // 阻断 `../`、反斜杠、盘符等序列造成的越界写入与 Zip Slip
            let name = match sanitize_remote_name(&raw_name) {
                Ok(n) => n,
                Err(_) => continue,
            };
            let child_remote = join_remote(remote, &name);
            let entry_name = if prefix.is_empty() {
                name.clone()
            } else {
                format!("{prefix}/{name}")
            };
            if item.file_type().is_dir() {
                // 显式写入目录条目并带尾部斜杠，保留空目录
                zip.add_directory(format!("{entry_name}/"), options)
                    .map_err(|e| format!("写入 ZIP 目录失败: {e}"))?;
                zip_entries_recursive(
                    sftp,
                    &child_remote,
                    &entry_name,
                    zip,
                    options,
                    transferred,
                    last_report,
                    on_progress,
                )
                .await?;
            } else {
                let mut src = sftp
                    .open(&child_remote)
                    .await
                    .map_err(|e| format!("打开远程文件失败: {e}"))?;
                zip.start_file(&entry_name, options)
                    .map_err(|e| format!("写入 ZIP 条目失败: {e}"))?;
                let mut buf = vec![0u8; 64 * 1024];
                loop {
                    let n = src
                        .read(&mut buf)
                        .await
                        .map_err(|e| format!("读取远程文件失败: {e}"))?;
                    if n == 0 {
                        break;
                    }
                    std::io::Write::write_all(&mut *zip, &buf[..n])
                        .map_err(|e| format!("写入 ZIP 数据失败: {e}"))?;
                    *transferred += n as u64;
                    if *transferred - *last_report >= 256 * 1024 {
                        on_progress(child_remote.clone(), *transferred, 0);
                        *last_report = *transferred;
                    }
                }
                src.close()
                    .await
                    .map_err(|e| format!("关闭远程文件失败: {e}"))?;
                // 每个小文件结束也上报一次，保证进度最终刷新
                on_progress(child_remote, *transferred, 0);
            }
        }
        Ok(())
    })
}

/// 分块把单个远程文件写入本地路径。
async fn download_one(
    sftp: &SftpSession,
    remote: &str,
    local: &Path,
    on_progress: &(dyn Fn(String, u64, u64) + Sync),
) -> Result<(), String> {
    let mut src = sftp
        .open(remote)
        .await
        .map_err(|e| format!("打开远程文件失败: {e}"))?;
    let total = src
        .metadata()
        .await
        .map_err(|e| format!("获取远程文件信息失败: {e}"))?
        .len();
    let mut dst = tokio::fs::File::create(local)
        .await
        .map_err(|e| format!("创建本地文件失败: {e}"))?;

    let mut buf = vec![0u8; 64 * 1024];
    let mut transferred = 0u64;
    let mut last_report = 0u64;
    loop {
        let n = src
            .read(&mut buf)
            .await
            .map_err(|e| format!("读取远程文件失败: {e}"))?;
        if n == 0 {
            break;
        }
        dst.write_all(&buf[..n])
            .await
            .map_err(|e| format!("写入本地文件失败: {e}"))?;
        transferred += n as u64;
        // 每 256KB 上报一次，避免大文件产生过多事件
        if transferred - last_report >= 256 * 1024 {
            on_progress(remote.to_string(), transferred, total);
            last_report = transferred;
        }
    }
    // 结束时上报最终字节数：小文件不足 256KB 也能看到进度
    on_progress(remote.to_string(), transferred, total);
    dst.flush()
        .await
        .map_err(|e| format!("刷新本地文件失败: {e}"))?;
    src.close()
        .await
        .map_err(|e| format!("关闭远程文件失败: {e}"))?;
    Ok(())
}

/// 拼接远程路径（兼容根目录与尾部斜杠）。
fn join_remote(parent: &str, name: &str) -> String {
    if parent == "/" {
        format!("/{name}")
    } else {
        format!("{}/{}", parent.trim_end_matches('/'), name)
    }
}

/// 递归上传本地条目：文件直接写入，目录先建目录再逐项递归。
/// 用装箱 future 返回以支持 async 递归。
fn upload_entry<'a>(
    sftp: &'a SftpSession,
    local: &'a Path,
    remote: &'a str,
) -> Pin<Box<dyn Future<Output = Result<(), String>> + Send + 'a>> {
    Box::pin(async move {
        let meta = tokio::fs::metadata(local)
            .await
            .map_err(|e| format!("读取本地路径失败: {e}"))?;
        if meta.is_dir() {
            // 目录可能已存在，忽略创建失败，继续递归写入内容
            let _ = sftp.create_dir(remote).await;
            let mut rd = tokio::fs::read_dir(local)
                .await
                .map_err(|e| format!("读取本地目录失败: {e}"))?;
            while let Some(entry) = rd
                .next_entry()
                .await
                .map_err(|e| format!("遍历本地目录失败: {e}"))?
            {
                let name = entry.file_name().to_string_lossy().into_owned();
                let child_remote = join_remote(remote, &name);
                upload_entry(sftp, &entry.path(), &child_remote).await?;
            }
            Ok(())
        } else {
            upload_one(sftp, &local.to_string_lossy(), remote).await
        }
    })
}

/// 分块把单个本地文件写入远程路径。
async fn upload_one(sftp: &SftpSession, local: &str, remote: &str) -> Result<(), String> {
    let mut src = tokio::fs::File::open(local)
        .await
        .map_err(|e| format!("打开本地文件失败: {e}"))?;
    let mut dst = sftp
        .create(remote)
        .await
        .map_err(|e| format!("创建远程文件失败: {e}"))?;

    let mut buf = vec![0u8; 64 * 1024];
    loop {
        let n = src
            .read(&mut buf)
            .await
            .map_err(|e| format!("读取本地文件失败: {e}"))?;
        if n == 0 {
            break;
        }
        dst.write_all(&buf[..n])
            .await
            .map_err(|e| format!("写入远程文件失败: {e}"))?;
    }
    dst.close()
        .await
        .map_err(|e| format!("关闭远程文件失败: {e}"))?;
    Ok(())
}

/// 建立连接（含 TCP / KEX / 认证 / 开启 shell）的超时上限。
/// 与 probe/test 的 10 秒不同：完整连接还要认证并开 PTY，留 30 秒更宽容；
/// 超时后前端 catch 分支会重置 startedRef，用户可立即重试。
const CONNECT_TIMEOUT_SECS: u64 = 30;

/// 建立 SSH 连接、完成密码认证并开启交互式 PTY shell。
///
/// `on_data` 在收到远端输出时被调用，`on_close` 在远端关闭 shell 时被调用。
/// 两者由调用方绑定 Tauri 的 AppHandle，用于向前端 emit 事件。
#[allow(clippy::too_many_arguments)]
pub async fn connect<F, C>(
    host: &str,
    port: u16,
    username: &str,
    password: &str,
    cols: u32,
    rows: u32,
    expected_fingerprint: Option<&str>,
    on_data: F,
    on_close: C,
) -> Result<SshSession, String>
where
    F: Fn(Vec<u8>) + Send + Sync + 'static,
    C: Fn() + Send + Sync + 'static,
{
    // 只把「握手 + 认证 + 开 shell」这段纳入超时；成功 spawn 读任务后返回。
    // 超时时 attempt future 被 drop，handle 随之断开，前端 catch 分支重置状态可重试。
    let attempt = async {
        let config = client_config();
        let started = std::time::Instant::now();

        let addr = format!("{host}:{port}");
        let verdict = Arc::new(Mutex::new(None));
        let mut handle = match client::connect(
            config,
            addr.as_str(),
            ClientHandler::new(HostKeyPolicy::Strict {
                expected: expected_fingerprint.map(str::to_string),
                verdict: verdict.clone(),
            }),
        )
        .await
        {
            Ok(h) => {
                crate::logger::log(
                    "INFO",
                    "session",
                    &format!("kex done {addr} elapsed={:?}", started.elapsed()),
                );
                h
            }
            Err(e) => {
                let err = host_key_error(&verdict, format!("连接失败: {e}"));
                crate::logger::log("ERROR", "session", &format!("kex failed {addr} err={err}"));
                return Err(err);
            }
        };

        let auth = handle
            .authenticate_password(username, password)
            .await
            .map_err(|e| format!("认证失败: {e}"))?;
        if !auth.success() {
            crate::logger::log("ERROR", "session", &format!("auth failed {username}@{addr}"));
            return Err("认证失败：用户名或密码错误".to_string());
        }
        crate::logger::log(
            "INFO",
            "session",
            &format!("auth ok {username}@{addr} elapsed={:?}", started.elapsed()),
        );

        let channel = handle
            .channel_open_session()
            .await
            .map_err(|e| format!("打开会话通道失败: {e}"))?;

        channel
            .request_pty(true, "xterm-256color", cols, rows, 0, 0, &[])
            .await
            .map_err(|e| format!("请求 PTY 失败: {e}"))?;
        crate::logger::log(
            "INFO",
            "session",
            &format!("pty ready {addr} cols={cols} rows={rows} elapsed={:?}", started.elapsed()),
        );
        channel
            .request_shell(true)
            .await
            .map_err(|e| format!("启动 shell 失败: {e}"))?;
        crate::logger::log(
            "INFO",
            "session",
            &format!("shell requested {addr} elapsed={:?}", started.elapsed()),
        );

        let (mut reader, writer) = channel.split();
        let (close_tx, close_rx) = oneshot::channel::<()>();

        // 后台读任务：持续把远端输出推给前端，直到通道关闭或收到主动关闭信号
        tokio::spawn(async move {
            let reason = tokio::select! {
                _ = close_rx => "local close",
                _ = async {
                    while let Some(msg) = reader.wait().await {
                        match msg {
                            ChannelMsg::Data { data } => {
                                crate::logger::log(
                                    "DEBUG",
                                    "session_read",
                                    &format!("Data len={} preview={}", data.len(), crate::logger::preview_bytes(&data, 160)),
                                );
                                on_data(data.to_vec());
                            }
                            ChannelMsg::ExtendedData { data, .. } => {
                                crate::logger::log(
                                    "DEBUG",
                                    "session_read",
                                    &format!("ExtData len={} preview={}", data.len(), crate::logger::preview_bytes(&data, 160)),
                                );
                                on_data(data.to_vec());
                            }
                            ChannelMsg::Eof | ChannelMsg::Close => {
                                crate::logger::log("WARN", "session_read", "Eof/Close");
                                break;
                            }
                            other => {
                                crate::logger::log("DEBUG", "session_read", &format!("other={other:?}"));
                            }
                        }
                    }
                    "remote eof"
                } => "remote eof",
            };
            crate::logger::log("WARN", "session_read", &format!("reader exited: {reason}"));
            on_close();
        });

        Ok::<SshSession, String>(SshSession {
            writer,
            handle,
            close_tx: Mutex::new(Some(close_tx)),
        })
    };

    match tokio::time::timeout(Duration::from_secs(CONNECT_TIMEOUT_SECS), attempt).await {
        Ok(result) => result,
        Err(_) => Err(format!(
            "连接超时（{CONNECT_TIMEOUT_SECS} 秒），请检查服务器响应或网络"
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::sanitize_remote_name;

    #[test]
    fn keeps_normal_names() {
        assert_eq!(
            sanitize_remote_name("report.txt").unwrap(),
            "report.txt"
        );
        assert_eq!(
            sanitize_remote_name("a b-c_d.tar.gz").unwrap(),
            "a b-c_d.tar.gz"
        );
        assert_eq!(
            sanitize_remote_name("/var/log/report.txt").unwrap(),
            "report.txt"
        );
    }

    #[test]
    fn strips_path_traversal() {
        // Unix 与 Windows 分隔符都只取最后一段，越界前缀被丢弃
        assert_eq!(
            sanitize_remote_name("../../etc/passwd").unwrap(),
            "passwd"
        );
        assert_eq!(
            sanitize_remote_name("..\\..\\evil.exe").unwrap(),
            "evil.exe"
        );
        assert_eq!(
            sanitize_remote_name("dir/sub/file.bin").unwrap(),
            "file.bin"
        );
    }

    #[test]
    fn rejects_dangerous_names() {
        assert!(sanitize_remote_name("").is_err());
        assert!(sanitize_remote_name("/").is_err());
        assert!(sanitize_remote_name(".").is_err());
        assert!(sanitize_remote_name("..").is_err());
        assert!(sanitize_remote_name("foo/..").is_err());
        assert!(sanitize_remote_name("foo\\..").is_err());
        // Windows 忽略尾部点与空格，`.. ` / `...` 会被当成 `..`
        assert!(sanitize_remote_name(".. ").is_err());
        assert!(sanitize_remote_name("...").is_err());
        assert!(sanitize_remote_name("C:evil").is_err());
        assert!(sanitize_remote_name("a\0b").is_err());
    }

    #[test]
    fn allows_dotted_prefix() {
        // `..foo` / `.env` 这类以点开头的合法 Unix 文件名不被误伤
        assert_eq!(sanitize_remote_name("..hidden").unwrap(), "..hidden");
        assert_eq!(sanitize_remote_name(".env.local").unwrap(), ".env.local");
    }
}
