import { useEffect, useRef, useState } from "react";
import { IconServer } from "./Icons.jsx";

/** 复制文本到剪贴板，带 textarea 回退以兼容无 clipboard API 的环境 */
async function copyText(text) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch { /* 继续走回退 */ }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

/**
 * 左栏下半部分：当前连接主机的信息。
 *
 * 展示会话配置里的地址 / 端口 / 用户，以及终端实时上报的当前目录 cwd。
 * 提供「复制 IP」按钮，复制成功后短暂显示「已复制」反馈。
 * 系统 / CPU / 内存等指标为后续扩展点，目前仅占位提示。
 *
 * @param tab       当前标签对象（取 tab.config 作为数据源）
 * @param connected 是否已连接，决定右上角徽章状态
 * @param cwd       终端当前工作目录（由 OSC 1337 上报）
 */
export default function HostInfoPanel({ tab, connected, cwd }) {
  const info = tab?.config;
  const [copied, setCopied] = useState(false);
  const timerRef = useRef(null);

  useEffect(() => {
    setCopied(false);
    return () => clearTimeout(timerRef.current);
  }, [info?.host]);

  const handleCopyIp = async () => {
    if (!info?.host || !(await copyText(info.host))) return;
    setCopied(true);
    // 1.5 秒后自动把「已复制」恢复成「复制」；切换主机时也会重置（见上方 effect）
    clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => setCopied(false), 1500);
  };

  return (
    <section className="host-info-panel">
      <div className="panel-title">
        <span>主机信息</span>
        <span className={`host-badge ${connected ? "on" : ""}`}>
          {connected ? "已连接" : "未连接"}
        </span>
      </div>

      {!info ? (
        <div className="host-empty">未选择连接的主机</div>
      ) : (
        <div className="host-info-body">
          <div className="host-avatar">
            <IconServer size={20} />
          </div>
          <div className="host-primary">
            <div className="host-name">{tab.name}</div>
            <div className="host-ip-row">
              <div className="host-ip">{info.host}</div>
              <button
                type="button"
                className="host-ip-copy"
                title="复制 IP"
                onClick={handleCopyIp}
              >
                {copied ? "已复制" : "复制"}
              </button>
            </div>
          </div>

          <dl className="host-fields">
            <div className="host-field">
              <dt>端口</dt>
              <dd>{info.port || "22"}</dd>
            </div>
            <div className="host-field">
              <dt>用户</dt>
              <dd>{info.username || "-"}</dd>
            </div>
            <div className="host-field wide">
              <dt>当前目录</dt>
              <dd title={cwd || ""}>{cwd || "-"}</dd>
            </div>
          </dl>

          <div className="host-future">
            <span>系统 / CPU / 内存等信息后续补充</span>
          </div>
        </div>
      )}
    </section>
  );
}
