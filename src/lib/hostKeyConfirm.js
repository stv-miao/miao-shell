/**
 * 主机密钥确认器：在 App 层注册一个处理函数，任意组件都能以 Promise 方式
 * 请求用户确认，避免把弹窗状态层层 props 透传。
 *
 * App 挂载 HostKeyModal 时注册 handler；用户点击后 resolve(true/false)。
 * 未注册时默认拒绝（fail-closed），防止绕过确认。
 */

let handler = null;

export function setHostKeyConfirmHandler(fn) {
  handler = fn;
}

/** 确认器是否已就绪。未就绪时确认会 fail-closed 返回 false，调用方应据此给出明确提示。 */
export function isHostKeyConfirmReady() {
  return typeof handler === "function";
}

/**
 * 请求用户确认主机密钥。
 * @param {object} info - { host, port, algorithm, fingerprint, expected, kind }
 *   kind: "new"（首次信任）| "changed"（指纹变更，疑似 MITM）
 * @returns {Promise<boolean>} 用户是否同意信任
 */
export function confirmHostKey(info) {
  if (typeof handler !== "function") return Promise.resolve(false);
  return Promise.resolve(handler(info));
}
