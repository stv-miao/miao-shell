import { invoke } from "@tauri-apps/api/core";

/** 写入项目根目录 logs/miao-shell-YYYY-MM-DD.log（后端静默失败，不影响主流程） */
export function logEvent(level, tag, message) {
  try {
    const text = typeof message === "string" ? message : String(message);
    invoke("log_event", { level, tag, message: text }).catch(() => {});
  } catch {
    // 日志本身永不抛错
  }
}

export const logDebug = (tag, msg) => logEvent("DEBUG", tag, msg);
export const logInfo = (tag, msg) => logEvent("INFO", tag, msg);
export const logWarn = (tag, msg) => logEvent("WARN", tag, msg);
export const logError = (tag, msg) => logEvent("ERROR", tag, msg);

function formatArg(arg) {
  if (arg instanceof Error) return `${arg.name}: ${arg.message}\n${arg.stack || ""}`;
  if (typeof arg === "string") return arg;
  try {
    return JSON.stringify(arg);
  } catch {
    return String(arg);
  }
}

/** 把前端异常同步落盘，便于连接卡住时回溯。在 main.jsx 启动时调用一次。 */
export function initGlobalLogger() {
  window.addEventListener("error", (e) => {
    logError(
      "window.error",
      `${e.message || "unknown"} @ ${e.filename || "?"}:${e.lineno || 0}:${e.colno || 0}`
    );
  });
  window.addEventListener("unhandledrejection", (e) => {
    logError("unhandledrejection", formatArg(e.reason));
  });

  for (const level of ["error", "warn"]) {
    const orig = console[level];
    console[level] = (...args) => {
      logEvent(level === "error" ? "ERROR" : "WARN", `console.${level}`, args.map(formatArg).join(" "));
      orig.apply(console, args);
    };
  }
}
