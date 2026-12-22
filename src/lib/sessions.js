import { cryptoEncrypt, cryptoDecrypt } from "./ssh.js";

const STORAGE_KEY = "miao-shell-sessions";

// 密码字段：内存 state 中恒为明文；持久化时用 passwordEnc 存密文，明文 password 绝不落盘。
const PASSWORD_ENC = "passwordEnc";

// 示例会话仅用于开发调试：生产构建（import.meta.env.DEV === false）时为空数组，
// Vite 会在构建期静态替换并 tree-shake 掉整段示例数据，发布包中不再携带测试连接。
const DEFAULT_SESSIONS = import.meta.env.DEV
  ? [
      {
        id: "default-prod",
        group: "我的服务器",
        name: "生产环境",
        host: "",
        port: 22,
        username: "root",
        password: "",
      },
    ]
  : [];

/**
 * 读取会话列表（异步）：把落盘的 passwordEnc 解密为内存中的 password。
 * 兼容历史数据：
 *  - 旧明文 password 直接采用；
 *  - 解密失败（机器环境变化）时该会话密码置空，提示用户重输，其余字段仍可用。
 */
export async function loadSessions() {
  let parsed;
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULT_SESSIONS;
    parsed = JSON.parse(raw);
  } catch {
    return DEFAULT_SESSIONS;
  }
  if (!Array.isArray(parsed)) return DEFAULT_SESSIONS;

  const sessions = await Promise.all(
    parsed.map(async (s) => {
      const copy = { ...s };
      const cipherText = copy[PASSWORD_ENC];
      delete copy[PASSWORD_ENC];
      if (typeof cipherText === "string" && cipherText) {
        try {
          copy.password = await cryptoDecrypt(cipherText);
        } catch {
          // 机器变化导致解不开：置空让连接失败并提示重输，不阻塞其余会话加载
          copy.password = "";
        }
      } else if (typeof copy.password !== "string") {
        copy.password = "";
      }
      return copy;
    })
  );
  return sessions;
}

/**
 * 保存会话列表（异步）：密码经后端加密后存为 passwordEnc，明文不落盘。
 */
export async function saveSessions(sessions) {
  try {
    const safe = await Promise.all(
      sessions.map(async (s) => {
        const copy = { ...s };
        const password = copy.password;
        delete copy.password;
        delete copy[PASSWORD_ENC];
        if (typeof password === "string" && password) {
          try {
            copy[PASSWORD_ENC] = await cryptoEncrypt(password);
          } catch {
            // 加密失败时不写入该凭据，避免明文落盘；其余配置照常保存
          }
        }
        return copy;
      })
    );
    localStorage.setItem(STORAGE_KEY, JSON.stringify(safe));
  } catch {
    // 忽略存储失败
  }
}

export const newId = (prefix = "sess") =>
  `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
