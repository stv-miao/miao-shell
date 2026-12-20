import { useCallback, useEffect, useState } from "react";
import { sftpList, sftpHome } from "../lib/ssh.js";
import { IconClose, IconFolder, IconChevronRight, IconSwap } from "./Icons.jsx";

/** 将 Unix 秒数格式化为 YYYY/MM/DD HH:MM */
function formatTime(secs) {
  if (!secs) return "";
  const d = new Date(secs * 1000);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/**  human-readable 文件大小 */
function formatSize(bytes, isDir) {
  if (isDir) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(1)} GB`;
}

function FileIcon({ kind }) {
  if (kind === "dir") return <span className="file-icon dir"><IconFolder size={14} /></span>;
  if (kind === "symlink") return <span className="file-icon link">↗</span>;
  return <span className="file-icon file">▪</span>;
}

function RemotePanel({ sessionId, connected }) {
  const [path, setPath] = useState("/");
  const [entries, setEntries] = useState([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  const load = useCallback(async (target) => {
    if (!sessionId || !connected) return;
    setLoading(true);
    setError("");
    try {
      const list = await sftpList(sessionId, target);
      setEntries(list);
      setPath(target);
    } catch (e) {
      setError(typeof e === "string" ? e : String(e));
      setEntries([]);
    } finally {
      setLoading(false);
    }
  }, [sessionId, connected]);

  // 会话或连接状态变化时：重置到起始目录
  useEffect(() => {
    if (!sessionId || !connected) {
      setEntries([]);
      setPath("/");
      return;
    }
    let cancelled = false;
    (async () => {
      setLoading(true);
      setError("");
      try {
        const home = await sftpHome(sessionId);
        if (cancelled) return;
        await load(home);
      } catch (e) {
        if (cancelled) return;
        setError(typeof e === "string" ? e : String(e));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [sessionId, connected, load]);

  const enterDir = (name) => {
    const next = path.endsWith("/") ? `${path}${name}` : `${path}/${name}`;
    load(next);
  };

  const goUp = () => {
    if (path === "/" || path === "") return;
    const parts = path.split("/").filter(Boolean);
    parts.pop();
    load(`/${parts.join("/")}`);
  };

  return (
    <div className="sftp-pane remote-pane">
      <div className="sftp-toolbar">
        <button className="sftp-nav" onClick={goUp} disabled={path === "/"} title="返回上级">↑</button>
        <input
          className="sftp-path-input"
          value={path}
          onChange={(e) => setPath(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter") load(path); }}
          spellCheck={false}
        />
        <button className="sftp-nav" onClick={() => load(path)} disabled={loading} title="刷新">⟳</button>
      </div>
      {!connected ? (
        <div className="sftp-empty">请先连接到服务器</div>
      ) : error ? (
        <div className="sftp-empty error">{error}</div>
      ) : loading ? (
        <div className="sftp-empty">加载中…</div>
      ) : (
        <div className="file-table">
          <div className="file-table-head">
            <span className="col-name">文件名</span>
            <span className="col-size">大小</span>
            <span className="col-time">修改时间</span>
            <span className="col-perm">权限</span>
          </div>
          <div className="file-table-body">
            {entries.map((entry) => (
              <div
                key={entry.name}
                className="file-table-row"
                onDoubleClick={() => entry.kind === "dir" && enterDir(entry.name)}
                title={entry.kind === "dir" ? "双击进入目录" : entry.name}
              >
                <span className="col-name">
                  <FileIcon kind={entry.kind} />
                  <span className="file-name-text">{entry.name}</span>
                </span>
                <span className="col-size">{formatSize(entry.size, entry.kind === "dir")}</span>
                <span className="col-time">{formatTime(entry.modified)}</span>
                <span className="col-perm">{entry.permissions}</span>
              </div>
            ))}
            {entries.length === 0 && <div className="sftp-empty">目录为空</div>}
          </div>
        </div>
      )}
    </div>
  );
}

export default function BottomPanel({ panel, onClose, sessionId, connected }) {
  if (!panel) return null;

  return (
    <section className="bottom-panel">
      <div className="bottom-header">
        <div className="bottom-tabs">
          <span className="bottom-tab active">
            {panel === "sftp" ? "SFTP 文件管理" : "资源监控"}
          </span>
        </div>
        <button className="icon-btn" onClick={onClose} title="关闭面板"><IconClose size={15} /></button>
      </div>

      {panel === "sftp" ? (
        <div className="sftp-body">
          <div className="sftp-pane local-pane">
            <div className="sftp-pane-title">本地文件</div>
            <div className="sftp-path">C:\Users\admin</div>
            <div className="sftp-placeholder">
              <div className="file-row">▸ Documents</div>
              <div className="file-row">▸ Downloads</div>
              <div className="file-row">▸ Desktop</div>
            </div>
            <div className="sftp-notice">本地目录浏览与传输将在后续版本实现</div>
          </div>
          <div className="sftp-divider"><IconSwap size={14} /></div>
          <RemotePanel sessionId={sessionId} connected={connected} />
        </div>
      ) : (
        <div className="monitor-body">
          <div className="monitor-card">
            <div className="monitor-label">CPU</div>
            <div className="monitor-value">--</div>
            <div className="monitor-bar"><span style={{ width: "0%" }} /></div>
          </div>
          <div className="monitor-card">
            <div className="monitor-label">内存</div>
            <div className="monitor-value">--</div>
            <div className="monitor-bar"><span style={{ width: "0%" }} /></div>
          </div>
          <div className="monitor-card">
            <div className="monitor-label">磁盘</div>
            <div className="monitor-value">--</div>
            <div className="monitor-bar"><span style={{ width: "0%" }} /></div>
          </div>
          <div className="monitor-card">
            <div className="monitor-label">网络</div>
            <div className="monitor-value">--</div>
            <div className="monitor-bar"><span style={{ width: "0%" }} /></div>
          </div>
          <div className="sftp-notice">资源监控需后端采集命令支持，将在后续版本实现</div>
        </div>
      )}
    </section>
  );
}
