//! 主机密钥信任表（known_hosts）。
//!
//! 以 `host:port` 为键保存首次连接时确认过的公钥指纹（OpenSSH 风格 `SHA256:base64`），
//! 持久化到应用数据目录下的 known_hosts.json。连接握手阶段据此比对服务器公钥：
//! 指纹不匹配即拒绝，防止中间人攻击（MITM）。
//!
//! 文件格式刻意保持简单（JSON 而非 OpenSSH known_hosts 文本），
//! 仅服务于本应用；不解析 ~/.ssh/known_hosts，避免与系统 SSH 配置互相影响。

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use serde::{Deserialize, Serialize};
use tokio::sync::Mutex as AsyncMutex;

/// 已信任主机表：key = "host:port"，value = "SHA256:..." 指纹。
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct KnownHosts {
    pub entries: HashMap<String, String>,
}

/// 文件读写串行化，避免并发 trust/load 落到半写状态。
static FILE_LOCK: OnceLock<AsyncMutex<()>> = OnceLock::new();
fn file_lock() -> &'static AsyncMutex<()> {
    FILE_LOCK.get_or_init(|| AsyncMutex::new(()))
}

impl KnownHosts {
    /// 信任表文件路径：<app_data_dir>/known_hosts.json
    pub fn file_path(app_data_dir: &Path) -> PathBuf {
        app_data_dir.join("known_hosts.json")
    }

    /// 读取信任表；文件不存在或内容损坏时返回空表（不阻断连接流程）。
    pub async fn load(path: &Path) -> Self {
        let _guard = file_lock().lock().await;
        match tokio::fs::read_to_string(path).await {
            Ok(text) => serde_json::from_str(&text).unwrap_or_default(),
            Err(_) => Self::default(),
        }
    }

    /// 写入信任表。先创建父目录，再原子替换（写临时文件后 rename）。
    pub async fn save(&self, path: &Path) -> Result<(), String> {
        let _guard = file_lock().lock().await;
        if let Some(parent) = path.parent() {
            tokio::fs::create_dir_all(parent)
                .await
                .map_err(|e| format!("创建配置目录失败: {e}"))?;
        }
        let text = serde_json::to_string_pretty(self)
            .map_err(|e| format!("序列化信任表失败: {e}"))?;
        let tmp = path.with_extension("json.tmp");
        tokio::fs::write(&tmp, text)
            .await
            .map_err(|e| format!("写入临时信任表失败: {e}"))?;
        // Windows 上 rename 无法覆盖已存在目标，先移除旧文件
        let _ = tokio::fs::remove_file(path).await;
        tokio::fs::rename(&tmp, path)
            .await
            .map_err(|e| format!("替换信任表失败: {e}"))
    }

    /// 新增/更新一条信任记录并落盘。
    pub async fn trust(&mut self, path: &Path, host_port: String, fingerprint: String) -> Result<(), String> {
        self.entries.insert(host_port, fingerprint);
        self.save(path).await
    }

    /// 移除一条信任记录并落盘。返回是否确实删除了记录。
    pub async fn remove(&mut self, path: &Path, host_port: &str) -> Result<bool, String> {
        let removed = self.entries.remove(host_port).is_some();
        if removed {
            self.save(path).await?;
        }
        Ok(removed)
    }

    /// 查询某主机已信任的指纹。
    pub fn get(&self, host_port: &str) -> Option<&str> {
        self.entries.get(host_port).map(|s| s.as_str())
    }
}

/// 统一构造 `host:port` 键，供各处避免格式漂移。
pub fn host_key(host: &str, port: u16) -> String {
    format!("{host}:{port}")
}
