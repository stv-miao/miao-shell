/**
 * 主机密钥校验流程：
 * 1. 查询 known_hosts 是否已有该主机指纹；
 * 2. 若无 → 探测服务器指纹 → 弹窗让用户确认首次信任 → 写入；
 * 3. 若有但连接时指纹变更 → 强警告弹窗 → 用户确认后覆盖写入。
 *
 * 后端在 Strict 校验失败时返回带错误码的字符串（HOST_KEY_UNKNOWN / HOST_KEY_MISMATCH），
 * 这里统一解析并触发确认，避免把原始错误信息暴露到终端输出。
 */

import {
  sshHostKeyGet,
  sshHostKeyProbe,
  sshHostKeyTrust,
} from "./ssh.js";
import { confirmHostKey, isHostKeyConfirmReady } from "./hostKeyConfirm.js";

/** 错误码前缀 */
const UNKNOWN = "HOST_KEY_UNKNOWN|";
const MISMATCH = "HOST_KEY_MISMATCH|";

/**
 * 解析后端返回的错误，识别主机密钥相关错误码。
 * @returns {null | { kind, algorithm, fingerprint, expected? }}
 */
export function parseHostKeyError(err) {
  const s = typeof err === "string" ? err : String(err ?? "");
  if (s.startsWith(UNKNOWN)) {
    const [algorithm, fingerprint] = s.slice(UNKNOWN.length).split("|");
    return { kind: "new", algorithm, fingerprint };
  }
  if (s.startsWith(MISMATCH)) {
    const [algorithm, fingerprint, expected] = s.slice(MISMATCH.length).split("|");
    return { kind: "changed", algorithm, fingerprint, expected };
  }
  return null;
}

/**
 * 连接前的主机密钥校验。返回 true 表示可以连接，false 表示用户拒绝或探测失败。
 * @param {string} host
 * @param {number} port
 * @param {(msg:string)=>void} onNotice - 可选，向终端/界面输出提示
 */
export async function ensureHostKey(host, port, onNotice) {
  let expected;
  try {
    expected = await sshHostKeyGet(host, port);
  } catch (e) {
    onNotice?.(`[主机密钥] 读取信任表失败：${e}`);
    return false;
  }

  // 已信任：无需探测，直接交给后端 Strict 校验（零额外往返）
  if (expected) return true;

  // 未信任：探测服务器指纹
  let info;
  try {
    info = await sshHostKeyProbe(host, port);
  } catch (e) {
    onNotice?.(`[主机密钥] 探测失败：${e}`);
    return false;
  }

  // 确认器未就绪时 fail-closed 会静默返回 false，伪装成「用户拒绝」；
  // 提前识别并给出明确原因，避免误报成「主机密钥未确认」。
  if (!isHostKeyConfirmReady()) {
    onNotice?.("[主机密钥] 确认弹窗未就绪，无法完成首次信任");
    return false;
  }

  const accepted = await confirmHostKey({
    host,
    port,
    algorithm: info.algorithm,
    fingerprint: info.fingerprint,
    expected: null,
    kind: "new",
  });
  if (!accepted) {
    onNotice?.("[主机密钥] 用户拒绝信任，已取消连接");
    return false;
  }

  try {
    await sshHostKeyTrust(host, port, info.algorithm, info.fingerprint);
  } catch (e) {
    onNotice?.(`[主机密钥] 保存信任失败：${e}`);
    return false;
  }
  return true;
}

/**
 * 连接失败后调用：若是主机密钥错误，弹窗让用户决定是否信任/覆盖。
 * @returns {null | "retry" | "abort"}
 *   null   — 不是主机密钥错误，调用方按普通失败处理
 *   "retry" — 用户已接受并写入新指纹，调用方应重试连接
 *   "abort" — 用户拒绝，调用方静默取消（不显示原始错误）
 */
export async function handleHostKeyChallenge(err, host, port, onNotice) {
  const parsed = parseHostKeyError(err);
  if (!parsed) return null;

  if (!isHostKeyConfirmReady()) {
    onNotice?.("[主机密钥] 确认弹窗未就绪，无法处理指纹变更");
    return "abort";
  }

  const accepted = await confirmHostKey({
    host,
    port,
    algorithm: parsed.algorithm,
    fingerprint: parsed.fingerprint,
    expected: parsed.expected ?? null,
    kind: parsed.kind,
  });
  if (!accepted) {
    onNotice?.("[主机密钥] 用户拒绝，已取消连接");
    return "abort";
  }
  try {
    await sshHostKeyTrust(host, port, parsed.algorithm, parsed.fingerprint);
  } catch (e) {
    onNotice?.(`[主机密钥] 保存新指纹失败：${e}`);
    return "abort";
  }
  return "retry";
}
