import { useEffect } from "react";
import { IconClose, IconDownload, IconCheck, IconAlert } from "./Icons.jsx";

/**
 * 下载管理抽屉：展示进行中的下载任务与历史记录。
 *
 * 每个任务的状态来自后端进度事件，本地按 status 分三类渲染：
 * - downloading：显示进度条（total>0 为确定进度，否则为不确定动画）
 * - done：显示最终大小与完成时间
 * - failed：显示错误原因
 * 目录下载会以 .zip 形式展示（后端打包）。
 *
 * @param open      抽屉是否显示
 * @param downloads 任务数组（含 id/name/kind/dir/status/transferred/total/startedAt/finishedAt/error）
 * @param onClose   关闭抽屉
 * @param onClear   清除已完成记录（有进行中任务时按钮仍可用，但只清已完成）
 */
/** 把字节数格式化为 B/KB/MB/GB，小数位按大小自适应 */
function formatBytes(n) {
  if (!Number.isFinite(n) || n <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v >= 10 || i === 0 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}

/** 时间戳 → yyyy-mm-dd hh:MM:ss（手动拼接，固定格式不受系统 locale 影响） */
function formatTime(ts) {
  if (!ts) return "";
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, "0");
  // yyyy-mm-dd hh:MM:ss（固定格式，不受系统 locale 影响）
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/** 下载管理面板：展示进行中任务与历史记录 */
export default function DownloadPanel({ open, downloads, onClose, onClear }) {
  // Esc 关闭抽屉（与弹框其他交互一致）
  useEffect(() => {
    if (!open) return;
    const onKey = (e) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!open) return null;

  const active = downloads.filter((t) => t.status === "downloading").length;
  const finished = downloads.length - active;

  return (
    <div className="drawer-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <aside className="drawer download-drawer">
        <div className="drawer-header">
          <span>下载管理{downloads.length ? `（${downloads.length}）` : ""}</span>
          <button className="icon-btn" onClick={onClose} title="关闭">
            <IconClose size={14} />
          </button>
        </div>

        <div className="drawer-body download-drawer-body">
          {downloads.length === 0 ? (
            <div className="download-empty">暂无下载记录</div>
          ) : (
            <div className="download-list">
              {downloads.map((t) => {
                // 进度百分比：total 未知（目录下载）时为 0，改走不确定进度条
                const pct =
                  t.total > 0 ? Math.min(100, Math.round((t.transferred / t.total) * 100)) : 0;
                return (
                  <div className={`download-item ${t.status}`} key={t.id}>
                    <div className="download-item-head">
                      <span className="download-item-icon">
                        {t.status === "done" ? (
                          <IconCheck size={14} />
                        ) : t.status === "failed" ? (
                          <IconAlert size={14} />
                        ) : (
                          <IconDownload size={14} />
                        )}
                      </span>
                      <span className="download-item-name" title={t.kind === "dir" ? `${t.name}.zip` : t.name}>
                        {t.kind === "dir" ? `${t.name}.zip` : t.name}
                      </span>
                      <span className="download-item-status">
                        {t.status === "downloading" ? "下载中" : t.status === "done" ? "已完成" : "失败"}
                      </span>
                    </div>
                    <div className="download-item-meta">
                      <span title={t.dir}>{t.dir}</span>
                      <span>{formatTime(t.startedAt)}</span>
                    </div>
                    {t.status === "downloading" && (
                      <div className="download-progress">
                        <div className={`download-bar${t.total > 0 ? "" : " indeterminate"}`}>
                          {t.total > 0 && (
                            <div className="download-bar-fill" style={{ width: `${pct}%` }} />
                          )}
                        </div>
                        <span className="download-progress-text">
                          {t.total > 0
                            ? `${pct}% · ${formatBytes(t.transferred)} / ${formatBytes(t.total)}`
                            : `已下载 ${formatBytes(t.transferred)}`}
                        </span>
                      </div>
                    )}
                    {t.error && <div className="download-item-error">{t.error}</div>}
                    {t.status === "done" && (
                      <div className="download-item-done">
                        {formatBytes(t.total || t.transferred)} · {formatTime(t.finishedAt)}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>

        <div className="drawer-footer download-dialog-footer">
          <span className="download-summary">进行中 {active} · 已完成 {finished}</span>
          <button className="btn-secondary" onClick={onClear} disabled={!finished}>清除记录</button>
          <button className="btn-secondary" onClick={onClose}>关闭</button>
        </div>
      </aside>
    </div>
  );
}
