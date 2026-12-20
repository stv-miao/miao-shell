//! 会话密码本地加密。
//!
//! Windows（首选）：DPAPI（CryptProtectData / CryptUnprotectData），密文格式
//!   `v2.<base64(dpapi blob)>`。密钥由 Windows 依据当前用户登录凭据派生，
//!   攻击者即使拿到整个 localStorage 也无法离线爆破——不再依赖 MAC 地址等
//!   可被本机任意进程读取的公开信息。
//!
//! 其它平台 / 历史数据：保留旧方案（MAC 盐 + SHA-256 派生密钥 + AES-GCM），
//!   格式 `v1.<base64(nonce || ciphertext)>`。仅用于解密历史密文（迁移），
//!   不再用于新加密（Windows 上）。
//!
//! 解密分发：`v2.` → DPAPI；`v1.` → 旧 AES-GCM；无前缀 → 历史明文原样返回。
//! 因此老版本升级后，首次加载会自动用 v1 路径解密，再次保存即写成 v2，
//! 完成无感迁移。若机器/用户环境变化导致解密失败，前端置空密码让用户重输。

use aes_gcm::aead::Aead;
use aes_gcm::{Aes256Gcm, KeyInit, Nonce};
use base64::Engine;
use rand::rngs::OsRng;
use rand::RngCore;
use sha2::{Digest, Sha256};
use std::process::Command;
use std::sync::OnceLock;

/// 旧方案（v1）的应用内置 pepper：与 MAC 拼接后再派生，避免攻击者仅凭 MAC 即可离线爆破。
/// 注意这不是机密（随二进制分发），仅用于增加派生输入的熵与域分离。
const PEPPER: &str = "miao-shell::session-credential::v1";

/// 缓存旧方案派生出的密钥，避免解密历史密文时反复执行 getmac 命令。
static CIPHER: OnceLock<Aes256Gcm> = OnceLock::new();

// ────────────────────────────── DPAPI（Windows） ──────────────────────────────

#[cfg(target_os = "windows")]
mod dpapi {
    use std::ffi::c_void;
    use std::ptr;

    /// Windows DATA_BLOB：DWORD cbData + BYTE* pbData
    #[repr(C)]
    struct DataBlob {
        cb_data: u32,
        pb_data: *mut u8,
    }

    /// 禁止 DPAPI 弹出任何 UI（桌面应用无人值守场景必须设置）
    const CRYPTPROTECT_UI_FORBIDDEN: u32 = 0x1;

    #[link(name = "crypt32")]
    unsafe extern "system" {
        fn CryptProtectData(
            data_in: *const DataBlob,
            data_descr: *const u16,
            optional_entropy: *const DataBlob,
            reserved: *const c_void,
            prompt_struct: *const c_void,
            flags: u32,
            data_out: *mut DataBlob,
        ) -> i32;

        fn CryptUnprotectData(
            data_in: *const DataBlob,
            data_descr: *mut *mut u16,
            optional_entropy: *const DataBlob,
            reserved: *const c_void,
            prompt_struct: *const c_void,
            flags: u32,
            data_out: *mut DataBlob,
        ) -> i32;
    }

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn LocalFree(mem: *mut c_void) -> *mut c_void;
    }

    /// 用当前 Windows 用户凭据加密 plaintext，返回 DPAPI blob 原始字节。
    pub fn protect(plaintext: &[u8]) -> Result<Vec<u8>, String> {
        let input = DataBlob {
            cb_data: plaintext.len() as u32,
            pb_data: plaintext.as_ptr() as *mut u8,
        };
        let mut output = DataBlob {
            cb_data: 0,
            pb_data: ptr::null_mut(),
        };
        let ok = unsafe {
            CryptProtectData(
                &input,
                ptr::null(),
                ptr::null(),
                ptr::null(),
                ptr::null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        };
        if ok == 0 {
            return Err("DPAPI 加密失败".to_string());
        }
        let bytes = unsafe {
            std::slice::from_raw_parts(output.pb_data, output.cb_data as usize).to_vec()
        };
        // CryptProtectData 的输出缓冲区由 LocalAlloc 分配，须用 LocalFree 释放
        unsafe {
            LocalFree(output.pb_data as *mut c_void);
        }
        Ok(bytes)
    }

    /// 用当前 Windows 用户凭据解密 DPAPI blob；换用户/换机器会失败。
    pub fn unprotect(blob: &[u8]) -> Result<Vec<u8>, String> {
        let input = DataBlob {
            cb_data: blob.len() as u32,
            pb_data: blob.as_ptr() as *mut u8,
        };
        let mut output = DataBlob {
            cb_data: 0,
            pb_data: ptr::null_mut(),
        };
        let ok = unsafe {
            CryptUnprotectData(
                &input,
                ptr::null_mut(),
                ptr::null(),
                ptr::null(),
                ptr::null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        };
        if ok == 0 {
            return Err("DPAPI 解密失败：当前 Windows 用户或环境已变化，请重新输入密码".to_string());
        }
        let bytes = unsafe {
            std::slice::from_raw_parts(output.pb_data, output.cb_data as usize).to_vec()
        };
        unsafe {
            LocalFree(output.pb_data as *mut c_void);
        }
        Ok(bytes)
    }
}

// ─────────────────────────── 旧方案 v1（迁移用） ───────────────────────────

/// 获取本机 MAC 地址集合，作为旧方案密钥派生的盐材料。
///
/// Windows 用 `getmac /fo csv /nh` 解析全部形如 XX-XX-XX-XX-XX-XX 的地址；
/// 排序去重后拼接，降低单块网卡被禁用/虚拟网卡增减导致盐变化的影响。
/// 取不到时降级到主机名，再取不到用固定串，保证命令永不失败。
fn machine_salt() -> String {
    #[cfg(target_os = "windows")]
    let macs = {
        let mut out = Vec::new();
        if let Ok(output) = Command::new("getmac").args(["/fo", "csv", "/nh"]).output() {
            let text = String::from_utf8_lossy(&output.stdout);
            for token in text.split(|c: char| !c.is_ascii_hexdigit() && c != '-') {
                let t = token.trim_matches('"');
                let hex: String = t.chars().filter(|c| *c != '-').collect();
                if hex.len() == 12 && hex.chars().all(|c| c.is_ascii_hexdigit()) {
                    if hex.chars().all(|c| c == '0') || hex.chars().all(|c| c == 'f' || c == 'F') {
                        continue;
                    }
                    out.push(hex.to_ascii_uppercase());
                }
            }
        }
        out
    };
    #[cfg(not(target_os = "windows"))]
    let macs: Vec<String> = Vec::new();

    if !macs.is_empty() {
        let mut sorted = macs;
        sorted.sort();
        sorted.dedup();
        return format!("mac:{}", sorted.join(","));
    }

    #[cfg(target_os = "windows")]
    let host = Command::new("hostname").output().ok()
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .unwrap_or_default();
    #[cfg(not(target_os = "windows"))]
    let host = std::env::var("HOSTNAME").unwrap_or_default();

    if !host.is_empty() {
        format!("host:{}", host)
    } else {
        "fallback:no-machine-id".to_string()
    }
}

fn cipher() -> &'static Aes256Gcm {
    CIPHER.get_or_init(|| {
        let mut hasher = Sha256::new();
        hasher.update(machine_salt().as_bytes());
        hasher.update(PEPPER.as_bytes());
        let key = hasher.finalize();
        Aes256Gcm::new_from_slice(&key).expect("SHA-256 输出恒为 32 字节")
    })
}

/// 旧方案加密：返回 `v1.<base64>`。非 Windows 平台仍是主加密路径。
/// Windows 上仅保留给单元测试构造历史密文，故标记可选 dead_code。
#[cfg_attr(target_os = "windows", allow(dead_code))]
fn encrypt_v1(plaintext: &str) -> Result<String, String> {
    let mut nonce_bytes = [0u8; 12];
    OsRng.fill_bytes(&mut nonce_bytes);
    let nonce = Nonce::try_from(&nonce_bytes[..]).expect("nonce 恒为 12 字节");
    let ciphertext = cipher()
        .encrypt(&nonce, plaintext.as_bytes())
        .map_err(|e| format!("加密失败: {e}"))?;
    let mut blob = Vec::with_capacity(12 + ciphertext.len());
    blob.extend_from_slice(&nonce_bytes);
    blob.extend_from_slice(&ciphertext);
    Ok(format!("v1.{}", base64::engine::general_purpose::STANDARD.encode(blob)))
}

/// 旧方案解密：接受完整 `v1.<base64>` 载荷。
fn decrypt_v1(payload: &str) -> Result<String, String> {
    let Some(encoded) = payload.strip_prefix("v1.") else {
        return Ok(payload.to_string());
    };
    let blob = base64::engine::general_purpose::STANDARD
        .decode(encoded)
        .map_err(|e| format!("密文格式错误: {e}"))?;
    if blob.len() < 12 {
        return Err("密文长度不足".to_string());
    }
    let (nonce_bytes, ciphertext) = blob.split_at(12);
    let plaintext = cipher()
        .decrypt(
            &Nonce::try_from(nonce_bytes).expect("nonce 恒为 12 字节"),
            ciphertext,
        )
        .map_err(|_| "解密失败：本机环境已变化，请重新输入密码".to_string())?;
    String::from_utf8(plaintext).map_err(|e| format!("密码含非法字符: {e}"))
}

// ─────────────────────────────── 公共 API ───────────────────────────────

/// 加密明文：Windows 输出 `v2.<base64>`（DPAPI），其它平台输出 `v1.<base64>`。
/// 空串原样返回。
pub fn encrypt(plaintext: &str) -> Result<String, String> {
    if plaintext.is_empty() {
        return Ok(String::new());
    }
    #[cfg(target_os = "windows")]
    {
        let blob = dpapi::protect(plaintext.as_bytes())?;
        Ok(format!(
            "v2.{}",
            base64::engine::general_purpose::STANDARD.encode(blob)
        ))
    }
    #[cfg(not(target_os = "windows"))]
    {
        encrypt_v1(plaintext)
    }
}

/// 解密：`v2.` 走 DPAPI，`v1.` 走旧 AES-GCM，无前缀按历史明文返回。
/// 空串原样返回。
pub fn decrypt(payload: &str) -> Result<String, String> {
    if payload.is_empty() {
        return Ok(String::new());
    }
    if let Some(encoded) = payload.strip_prefix("v2.") {
        #[cfg(target_os = "windows")]
        {
            let blob = base64::engine::general_purpose::STANDARD
                .decode(encoded)
                .map_err(|e| format!("密文格式错误: {e}"))?;
            let plaintext = dpapi::unprotect(&blob)?;
            return String::from_utf8(plaintext).map_err(|e| format!("密码含非法字符: {e}"));
        }
        #[cfg(not(target_os = "windows"))]
        {
            let _ = encoded;
            return Err("当前平台不支持 v2 密文（DPAPI 仅 Windows 可用）".to_string());
        }
    }
    if payload.starts_with("v1.") {
        return decrypt_v1(payload);
    }
    Ok(payload.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roundtrip() {
        for secret in ["p@ssw0rd", "中文密码-测试", "a".repeat(500).as_str()] {
            let enc = encrypt(secret).expect("encrypt");
            assert!(enc.starts_with("v1.") || enc.starts_with("v2."));
            assert!(!enc.contains(secret), "密文中不得出现明文");
            let dec = decrypt(&enc).expect("decrypt");
            assert_eq!(dec, secret);
        }
        assert_eq!(encrypt("").unwrap(), "");
        assert_eq!(decrypt("").unwrap(), "");
    }

    #[test]
    fn legacy_plaintext_passthrough() {
        assert_eq!(decrypt("plain-old-password").unwrap(), "plain-old-password");
    }

    #[test]
    fn ciphertext_is_randomized() {
        let a = encrypt("same").unwrap();
        let b = encrypt("same").unwrap();
        assert_ne!(a, b, "相同明文两次加密应产生不同密文");
    }

    /// v1 历史密文必须能被新解密器解开（升级迁移场景）。
    #[test]
    fn legacy_v1_decryptable() {
        let enc = encrypt_v1("legacy-secret").expect("encrypt_v1");
        assert!(enc.starts_with("v1."));
        assert_eq!(decrypt(&enc).unwrap(), "legacy-secret");
    }

    /// v2 密文被篡改后必须解密失败，而不是回退成明文。
    #[cfg(target_os = "windows")]
    #[test]
    fn v2_tamper_rejected() {
        let enc = encrypt("tamper-me").unwrap();
        assert!(enc.starts_with("v2."));
        let mut bad = enc.clone();
        bad.push('x'); // 破坏 base64 载荷
        assert!(decrypt(&bad).is_err());
    }
}
