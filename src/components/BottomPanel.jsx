import { useCallback, useEffect, useState } from "react";
import { sftpList, sftpHome } from "../lib/ssh.js";
import { IconClose, IconFolder, IconChevronRight, IconSwap } from "./Icons.jsx";

/**
 * 底部面板：在「SFTP 文件管理」与「资源监控」两个视图间切换。
 *
 * 现状说明（重要）：
 * - 远端文件区（RemotePanel）是**可用实现**，通过 SFTP 拉取真实目录。
 * - 本地文件区、资源监控均为**占位 UI**（写死的示例数据），尚未接入后端。
 *   详细的本地⇄远端传输已在 FileBrowser 组件中实现，本组件偏早期版本。
 *
 * @param panel     当前面板类型："sftp" | "monitor" | 空（null 时不渲染）
 * @param onClose   关闭面板
 * @param sessionId 当前 SSH 会话 id
 * @param connected 是否已连接，未连接时远端区显示提示而非文件列表
 */

/** 将 Unix 秒数格式化为 YYYY/MM/DD HH:MM */
function formatTime(secs) {
  if (!secs) return "";
  const d = new Date(secs * 1000);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** 把字节数格式化为易读单位；目录不显示大小（返回空串） */
function formatSize(bytes, isDir) {
  if (isDir) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(1)} GB`;
}

/** 按条目类型渲染图标：目录用文件夹、软链用箭头、普通文件用方块 */
function FileIcon({ kind }) {
  if (kind === "dir") return <span className="file-icon dir"><IconFolder size={14} /></span>;
  if (kind === "symlink") return <span className="file-icon link">↗</span>;
  return <span className="file-icon file">▪</span>;
}

/**
 * 远端文件列表：本组件中唯一有真实后端交互的部分。
 * 支持路径输入回车跳转、返回上级、刷新，双击目录进入。
 */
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
    // cancelled 标志：会话快速切换时，丢弃旧会话迟到的异步结果，
    // 避免后到的响应覆盖新会话的目录内容（竞态防护）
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
                // 只有目录响应双击；文件双击无动作（本组件不支持下载）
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
          {/* 本地文件区：占位 UI，目录列表写死，尚未接入本地文件系统浏览 */}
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
        {/* 资源监控：占位 UI，数值全部写死为 --，等待后端采集命令支持 */}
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
