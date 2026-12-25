import { useCallback, useEffect, useRef, useState } from "react";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { sftpList, sftpUpload, sftpRename, sftpRemove, sftpSetPermissions, editorOpenFile } from "../lib/ssh.js";
import { getSystemDownloadDir } from "../lib/settings.js";
import {
  IconFolder, IconFile, IconRefresh, IconChevronRight, IconClose, IconLock,
  IconCopy, IconEdit, IconTrash, IconUpload, IconDownload, IconCheck, IconAlert,
} from "./Icons.jsx";

/**
 * SFTP 文件浏览器：展示当前远程目录内容，并提供完整的右键操作。
 *
 * 支持的操作：刷新、复制路径、重命名、文件权限、删除、上传（文件/目录）、下载（可确认保存位置）。
 * 每个文件行和表格空白区都带 data-drop-* 属性，供 useFileDrop 实现拖放上传定位。
 *
 * 状态组织：多个互不相同的弹框各自用一个 state 对象表示（renameState/permState/
 * deleteState/uploadOpen/downloadState），避免用一个枚举 state 承载不同结构的数据。
 * busy 统一锁住所有破坏性操作，防止并发点击。
 *
 * @param sessionId      当前 SSH 会话 id
 * @param connected      是否已连接
 * @param path           当前浏览路径（由终端 cwd 或目录树点击驱动）
 * @param onNavigate     切换浏览路径
 * @param refreshToken   外部递增此值可强制刷新列表（如上传完成后）
 * @param settings       全局设置（下载目录、下载确认开关等）
 * @param onStartDownload 发起下载，交给 App 层统一管理任务与进度
 */
/** Unix 秒数 → YYYY/MM/DD HH:MM */
function formatTime(secs) {
  if (!secs) return "";
  const d = new Date(secs * 1000);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** 字节数 → 易读单位；目录不显示大小 */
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
  return <span className="file-icon file"><IconFile size={14} /></span>;
}

/** 拼接远程路径 */
function joinPath(parent, name) {
  if (!parent || parent === "/") return `/${name}`;
  return `${parent.replace(/\/$/, "")}/${name}`;
}

/** 权限字符分组（低 9 位 rwx 的位移） */
const PERM_GROUPS = [
  { key: "owner", label: "所有者", shift: 6 },
  { key: "group", label: "组", shift: 3 },
  { key: "other", label: "其他", shift: 0 },
];

/** 权限字符串（如 drwxr-xr-x）→ 低 9 位权限值；无法解析时回退 0o644 */
function parsePermMode(perms) {
  const s = String(perms || "");
  const bits = /^[dlcbps-]/.test(s) ? s.slice(1, 10) : s.slice(0, 9);
  if (bits.length < 9) return 0o644;
  let mode = 0;
  for (let i = 0; i < 9; i++) {
    if ("rwx".includes(bits[i])) mode |= 1 << (8 - i);
  }
  return mode;
}

/** 复制文本到剪贴板，带 textarea 回退以兼容无 clipboard API 的环境 */
async function copyText(text) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // 落到下面的回退方案
  }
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

/** 把路径拆成可点击的面包屑段 */
function Breadcrumbs({ path, onNavigate }) {
  if (!path || !path.startsWith("/")) return null;
  const parts = path.split("/").filter(Boolean);
  const crumbs = [{ name: "/", path: "/" }];
  let cur = "";
  for (const p of parts) {
    cur += `/${p}`;
    crumbs.push({ name: p, path: cur });
  }
  return (
    <div className="file-breadcrumbs">
      {crumbs.map((c, i) => (
        <span key={c.path} className="crumb-item">
          {i > 0 && <IconChevronRight size={11} />}
          <button onClick={() => onNavigate(c.path)}>{c.name}</button>
        </span>
      ))}
    </div>
  );
}

// needsTarget=true 的项在「文件列表空白处右键」时禁用（没有具体操作对象）
const CONTEXT_ITEMS = [
  { key: "refresh", label: "刷新", Icon: IconRefresh },
  { key: "copyPath", label: "复制路径", Icon: IconCopy },
  { key: "open", label: "打开文件", Icon: IconEdit, needsTarget: true, fileOnly: true },
  { key: "rename", label: "重命名", Icon: IconEdit, needsTarget: true },
  { key: "permissions", label: "文件权限", Icon: IconLock, needsTarget: true },
  { key: "delete", label: "删除", Icon: IconTrash, danger: true, needsTarget: true },
  { key: "upload", label: "上传", Icon: IconUpload },
  { key: "download", label: "下载", Icon: IconDownload, needsTarget: true },
];

/**
 * 右键菜单项定义。needsTarget=true 的项在「列表空白处右键」时禁用，
 * 因为它们需要具体的文件/目录作为操作对象。
 */
export default function FileBrowser({ sessionId, connected, path, onNavigate, refreshToken = 0, settings, onStartDownload }) {
  const [entries, setEntries] = useState([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  // menu 既可来自某一行（带 name/kind），也可来自列表空白处（blank=true）
  const [menu, setMenu] = useState(null); // { x, y, name?, kind?, blank? }
  const [renameState, setRenameState] = useState(null); // { name, value }
  // 每次打开重命名递增，仅用于触发一次 focus+select；输入时 value 变化不会改变它
  const [renameOpenToken, setRenameOpenToken] = useState(0);
  const [permState, setPermState] = useState(null); // { name, kind, path, mode, recursive, scope }
  const [deleteState, setDeleteState] = useState(null); // { name, kind }
  const [uploadOpen, setUploadOpen] = useState(false);
  const [downloadState, setDownloadState] = useState(null); // { name, kind, remotePath, dir }
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState(null); // { ok, text }
  const menuRef = useRef(null);
  const renameInputRef = useRef(null);

  // 通知 3 秒后自动消失
  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => setNotice(null), 3000);
    return () => clearTimeout(t);
  }, [notice]);

  // 仅在打开重命名弹框时聚焦并全选一次。
  // 关键：依赖 renameOpenToken 而非 renameState——后者在每次键入时都会因
  // value 变化而重建，导致 select() 反复触发、刚输入的字符被反复全选覆盖。
  useEffect(() => {
    if (renameOpenToken > 0) {
      renameInputRef.current?.focus();
      renameInputRef.current?.select();
    }
  }, [renameOpenToken]);

  // 右键菜单在面板外点击 / Esc 时关闭
  useEffect(() => {
    if (!menu) return;
    const close = (e) => {
      if (!menuRef.current?.contains(e.target)) setMenu(null);
    };
    const onKey = (e) => { if (e.key === "Escape") setMenu(null); };
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", onKey);
    };
  }, [menu]);

  /** 拉取当前目录内容；会话/连接/路径任一缺失时直接跳过 */
  const load = useCallback(async () => {
    if (!sessionId || !connected || !path) return;
    setLoading(true);
    setError("");
    try {
      const list = await sftpList(sessionId, path);
      setEntries(list);
    } catch (e) {
      setError(typeof e === "string" ? e : String(e));
      setEntries([]);
    } finally {
      setLoading(false);
    }
  }, [sessionId, connected, path]);

  useEffect(() => { load(); }, [load, refreshToken]);

  const goUp = () => {
    if (!path || path === "/") return;
    const parts = path.split("/").filter(Boolean);
    parts.pop();
    onNavigate(parts.length ? `/${parts.join("/")}` : "/");
  };

  const enterDir = (name) => {
    const next = path.endsWith("/") ? `${path}${name}` : `${path}/${name}`;
    onNavigate(next);
  };

  // 右键菜单项分发
  const handleAction = async (key) => {
    if (!menu) return;
    const item = menu;
    setMenu(null);
    // 空白处右键没有具体条目：复制路径取当前目录；下载/重命名/删除已被禁用
    const fullPath = item.blank ? path : joinPath(path, item.name);

    if (key === "refresh") {
      load();
    } else if (key === "copyPath") {
      const ok = await copyText(fullPath);
      setNotice({ ok, text: ok ? "路径已复制" : "复制失败" });
    } else if (key === "open") {
      try {
        const info = await editorOpenFile(sessionId, fullPath, settings?.editorPath || "");
        const name = (info?.localPath || fullPath).split(/[\\/]/).pop();
        setNotice({ ok: true, text: `已打开：${name}（保存后自动回写远程）` });
      } catch (e) {
        setNotice({ ok: false, text: typeof e === "string" ? e : e?.message || "打开文件失败" });
      }
    } else if (key === "rename") {
      setRenameState({ name: item.name, value: item.name });
      setRenameOpenToken((n) => n + 1);
    } else if (key === "permissions") {
      const entry = entries.find((e) => e.name === item.name);
      setPermState({
        name: item.name,
        kind: item.kind,
        path: fullPath,
        mode: parsePermMode(entry?.permissions),
        recursive: false,
        scope: "all",
      });
    } else if (key === "delete") {
      setDeleteState({ name: item.name, kind: item.kind });
    } else if (key === "upload") {
      setUploadOpen(true);
    } else if (key === "download") {
      // 保存位置：用户自定义优先，否则用系统默认下载目录
      const defaultDir = settings?.downloadDir || (await getSystemDownloadDir());
      if (settings?.downloadPrompt) {
        setDownloadState({ name: item.name, kind: item.kind, remotePath: fullPath, dir: defaultDir });
      } else {
        runDownload(item.name, item.kind, fullPath, defaultDir);
      }
    }
  };

  // 发起下载：立即关闭确认框并提示“下载中...”，不再等待后端完成；
  // 进度与结果由 App 层的下载任务统一管理，通过顶部「下载」按钮查看。
  const runDownload = (name, kind, remotePath, dir) => {
    if (!dir) {
      setNotice({ ok: false, text: "未获取到保存位置" });
      return;
    }
    setDownloadState(null);
    setNotice({
      ok: true,
      text: kind === "dir"
        ? "正在打包为 ZIP...，可点顶部「下载」查看进度"
        : "下载中...，可点顶部「下载」查看进度",
    });
    onStartDownload?.({ name, kind, remotePath, dir });
  };

  /** 执行重命名：名称没变或为空则直接关闭，避免无意义的远端请求 */
  const doRename = async () => {
    const newName = renameState?.value.trim();
    if (!newName || newName === renameState.name) {
      setRenameState(null);
      return;
    }
    setBusy(true);
    try {
      await sftpRename(
        sessionId,
        joinPath(path, renameState.name),
        joinPath(path, newName),
      );
      setNotice({ ok: true, text: "重命名成功" });
      setRenameState(null);
      load();
    } catch (e) {
      setNotice({ ok: false, text: typeof e === "string" ? e : String(e) });
    } finally {
      setBusy(false);
    }
  };

  /** 执行权限修改：目录可勾选递归设置子目录并指定作用范围 */
  const doSetPermissions = async () => {
    if (!permState) return;
    setBusy(true);
    try {
      const res = await sftpSetPermissions(
        sessionId,
        permState.path,
        permState.mode,
        permState.kind === "dir" && permState.recursive,
        permState.scope,
      );
      const changed = res?.changed ?? 0;
      const failed = res?.failed ?? 0;
      setNotice(
        failed > 0
          ? {
              ok: false,
              text: `权限更新部分失败：成功 ${changed}，失败 ${failed}${res?.error ? `（${res.error}）` : ""}`,
            }
          : {
              ok: true,
              text: permState.kind === "dir" && permState.recursive
                ? `权限已更新（共 ${changed} 项）`
                : "权限已更新",
            },
      );
      setPermState(null);
      load();
    } catch (e) {
      setNotice({ ok: false, text: typeof e === "string" ? e : e?.message || "修改权限失败" });
      setPermState(null);
    } finally {
      setBusy(false);
    }
  };

  /** 执行删除：is_dir 由条目的 kind 决定（后端只支持空目录删除） */
  const doDelete = async () => {
    if (!deleteState) return;
    setBusy(true);
    try {
      await sftpRemove(sessionId, joinPath(path, deleteState.name), deleteState.kind === "dir");
      setNotice({ ok: true, text: "删除成功" });
      setDeleteState(null);
      load();
    } catch (e) {
      setNotice({ ok: false, text: typeof e === "string" ? e : String(e) });
      setDeleteState(null);
    } finally {
      setBusy(false);
    }
  };

  /**
   * 选择并上传：directory=false 选文件，true 选文件夹（递归上传）。
   * 汇总成功/失败数量后提示；只要有成功项就刷新列表。
   */
  const doUpload = async (directory) => {
    setUploadOpen(false);
    setBusy(true);
    try {
      const selected = await openDialog({ multiple: true, directory });
      if (!selected) {
        setBusy(false);
        return;
      }
      const paths = Array.isArray(selected) ? selected : [selected];
      const results = await sftpUpload(sessionId, paths, path);
      const ok = results.filter((r) => r.ok).length;
      const fail = results.length - ok;
      setNotice({
        ok: fail === 0,
        text: fail === 0 ? `已上传 ${ok} 项` : `上传完成：成功 ${ok}，失败 ${fail}`,
      });
      if (ok > 0) load();
    } catch (e) {
      setNotice({ ok: false, text: typeof e === "string" ? e : String(e) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="file-browser-panel">
      <div className="panel-title">
        <span>文件列表</span>
        <button className="icon-btn" onClick={load} title="刷新" disabled={!connected || loading}>
          <IconRefresh size={13} />
        </button>
      </div>

      <div className="sftp-toolbar">
        <button className="sftp-nav" onClick={goUp} disabled={!path || path === "/"} title="返回上级">↑</button>
        <div className="file-path-wrap">
          <Breadcrumbs path={path} onNavigate={onNavigate} />
        </div>
      </div>

      {!connected ? (
        <div className="sftp-empty">请先连接到服务器</div>
      ) : error ? (
        <div className="sftp-empty error">{error}</div>
      ) : loading ? (
        <div className="sftp-empty">加载中…</div>
      ) : (
        <div
          className="file-table"
          data-drop-path={path}
          data-drop-kind="dir"
          onContextMenu={(e) => {
            e.preventDefault();
            // 行内的 onContextMenu 已 stopPropagation，这里只处理空白处
            setMenu({ x: e.clientX, y: e.clientY, blank: true });
          }}
        >
          <div className="file-table-head" data-drop-path={path} data-drop-kind="dir">
            <span className="col-name">文件名</span>
            <span className="col-size">大小</span>
            <span className="col-time">修改时间</span>
            <span className="col-perm">权限</span>
            <span className="col-owner">用户/用户组</span>
          </div>
          <div className="file-table-body">
            {entries.map((entry) => (
              <div
                key={entry.name}
                className={`file-table-row${menu?.name === entry.name ? " context-selected" : ""}`}
                onDoubleClick={() => entry.kind === "dir" && enterDir(entry.name)}
                title={
                  entry.kind === "dir"
                    ? "双击进入目录；拖入文件可上传到此处"
                    : "拖入文件将上传到当前目录"
                }
                data-drop-path={entry.kind === "dir" ? joinPath(path, entry.name) : path}
                data-drop-kind={entry.kind === "dir" ? "dir" : "file"}
                onContextMenu={(e) => {
                  e.preventDefault();
                  // 阻止冒泡：行内右键不应触发表格空白区的右键（否则菜单会被 blank 版覆盖）
                  e.stopPropagation();
                  setMenu({ x: e.clientX, y: e.clientY, name: entry.name, kind: entry.kind, blank: false });
                }}
              >
                <span className="col-name">
                  <FileIcon kind={entry.kind} />
                  <span className="file-name-text">{entry.name}</span>
                </span>
                <span className="col-size">{formatSize(entry.size, entry.kind === "dir")}</span>
                <span className="col-time">{formatTime(entry.modified)}</span>
                <span className="col-perm">{entry.permissions}</span>
                {/* 注意：后端 SftpEntry 暂未提供 owner 字段，此处显示占位值 */}
                <span className="col-owner">{entry.owner ?? "root:root"}</span>
              </div>
            ))}
            {entries.length === 0 && <div className="sftp-empty">目录为空</div>}
          </div>
        </div>
      )}

      {/* 右键菜单：去掉顶部标题，保持简洁 */}
      {menu && (
        <div
          ref={menuRef}
          className="context-menu file-context-menu"
          style={{
            left: Math.max(4, Math.min(menu.x, window.innerWidth - 160)),
            top: Math.max(4, Math.min(menu.y, window.innerHeight - 300)),
          }}
        >
          {CONTEXT_ITEMS.map(({ key, label, Icon, danger, needsTarget, fileOnly }) => {
            const disabled = (needsTarget && menu.blank) || (fileOnly && menu.kind !== "file");
            const title = fileOnly && menu.kind !== "file"
              ? "仅支持打开普通文件"
              : disabled ? "请先选中一个文件或文件夹" : undefined;
            return (
              <button
                key={key}
                className={danger ? "danger" : ""}
                disabled={disabled}
                title={title}
                onClick={() => handleAction(key)}
              >
                <Icon size={12} /> {label}
              </button>
            );
          })}
        </div>
      )}

      {/* 重命名弹框 */}
      {renameState && (
        <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && setRenameState(null)}>
          <div className="modal file-dialog">
            <div className="modal-header">
              <span>重命名</span>
              <button className="icon-btn" onClick={() => setRenameState(null)}><IconClose size={14} /></button>
            </div>
            <div className="modal-body">
              <label>
                <span className="field-label">原名称</span>
                <input value={renameState.name} readOnly className="readonly-input" />
              </label>
              <label>
                <span className="field-label">新名称</span>
                <input
                  ref={renameInputRef}
                  value={renameState.value}
                  onChange={(e) => setRenameState((s) => ({ ...s, value: e.target.value }))}
                  onKeyDown={(e) => { if (e.key === "Enter") doRename(); }}
                  placeholder="输入新名称"
                />
              </label>
            </div>
            <div className="modal-footer">
              <button className="btn-secondary" onClick={() => setRenameState(null)}>取消</button>
              <button className="btn-primary" onClick={doRename} disabled={busy || !renameState.value.trim()}>完成</button>
            </div>
          </div>
        </div>
      )}

      {/* 修改权限弹框：文件夹额外提供“递归设置子目录”与作用范围 */}
      {permState && (
        <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && setPermState(null)}>
          <div className="modal file-dialog perm-dialog">
            <div className="modal-header">
              <span>修改文件权限</span>
              <button className="icon-btn" onClick={() => setPermState(null)}><IconClose size={14} /></button>
            </div>
            <div className="modal-body perm-body">
              <div className="perm-target" title={permState.path}>
                <FileIcon kind={permState.kind} />
                <span>{permState.name}</span>
              </div>
              {PERM_GROUPS.map(({ key, label, shift }) => (
                <div className="perm-group" key={key}>
                  <div className="perm-group-label">{label}</div>
                  <div className="perm-flags">
                    {[
                      { bit: 0o4, label: "读取" },
                      { bit: 0o2, label: "写入" },
                      { bit: 0o1, label: "执行" },
                    ].map(({ bit, label: flagLabel }) => {
                      const mask = bit << shift;
                      return (
                        <label className="perm-flag" key={flagLabel}>
                          <input
                            type="checkbox"
                            checked={Boolean(permState.mode & mask)}
                            disabled={busy}
                            onChange={(e) =>
                              setPermState((s) => ({
                                ...s,
                                mode: e.target.checked ? s.mode | mask : s.mode & ~mask,
                              }))
                            }
                          />
                          <span>{flagLabel}</span>
                        </label>
                      );
                    })}
                  </div>
                </div>
              ))}
              {permState.kind === "dir" && (
                <div className="perm-recursive">
                  <label className="perm-recursive-toggle">
                    <input
                      type="checkbox"
                      checked={permState.recursive}
                      disabled={busy}
                      onChange={(e) => setPermState((s) => ({ ...s, recursive: e.target.checked }))}
                    />
                    <span>递归设置子目录</span>
                  </label>
                  <div className="perm-scope-list">
                    {[
                      { value: "all", label: "文件和目录" },
                      { value: "files", label: "文件" },
                      { value: "dirs", label: "目录" },
                    ].map(({ value, label }) => (
                      <label className={`perm-scope${permState.recursive ? "" : " disabled"}`} key={value}>
                        <input
                          type="radio"
                          name="perm-scope"
                          value={value}
                          checked={permState.scope === value}
                          disabled={!permState.recursive || busy}
                          onChange={() => setPermState((s) => ({ ...s, scope: value }))}
                        />
                        <span>{label}</span>
                      </label>
                    ))}
                  </div>
                </div>
              )}
            </div>
            <div className="modal-footer">
              <button className="btn-secondary" onClick={() => setPermState(null)}>取消</button>
              <button className="btn-primary" onClick={doSetPermissions} disabled={busy}>确定</button>
            </div>
          </div>
        </div>
      )}

      {/* 删除确认弹框 */}
      {deleteState && (
        <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && setDeleteState(null)}>
          <div className="modal file-dialog">
            <div className="modal-header">
              <span>删除确认</span>
              <button className="icon-btn" onClick={() => setDeleteState(null)}><IconClose size={14} /></button>
            </div>
            <div className="modal-body">
              <div className="delete-confirm">
                <IconAlert size={20} />
                <span>确定要删除 <b>{deleteState.name}</b> 吗？</span>
              </div>
              <div className="delete-hint">此操作不可恢复{deleteState.kind === "dir" ? "，非空目录将无法删除" : ""}。</div>
            </div>
            <div className="modal-footer">
              <button className="btn-secondary" onClick={() => setDeleteState(null)}>取消</button>
              <button className="btn-danger" onClick={doDelete} disabled={busy}>删除</button>
            </div>
          </div>
        </div>
      )}

      {/* 上传方式选择弹框 */}
      {uploadOpen && (
        <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && setUploadOpen(false)}>
          <div className="modal file-dialog">
            <div className="modal-header">
              <span>上传到当前目录</span>
              <button className="icon-btn" onClick={() => setUploadOpen(false)}><IconClose size={14} /></button>
            </div>
            <div className="modal-body">
              <div className="upload-choices">
                <button className="upload-choice" onClick={() => doUpload(false)}>
                  <IconUpload size={22} />
                  <span>选择文件</span>
                  <small>可多选多个文件</small>
                </button>
                <button className="upload-choice" onClick={() => doUpload(true)}>
                  <IconFolder size={22} />
                  <span>选择文件夹</span>
                  <small>递归上传整个目录</small>
                </button>
              </div>
            </div>
            <div className="modal-footer">
              <button className="btn-secondary" onClick={() => setUploadOpen(false)}>取消</button>
            </div>
          </div>
        </div>
      )}

      {/* 下载确认弹框：显示并允许临时修改保存位置 */}
      {downloadState && (
        <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && setDownloadState(null)}>
          <div className="modal file-dialog">
            <div className="modal-header">
              <span>下载到</span>
              <button className="icon-btn" onClick={() => setDownloadState(null)}><IconClose size={14} /></button>
            </div>
            <div className="modal-body">
              <div className="download-target">
                <IconDownload size={18} />
                <span>{downloadState.name}{downloadState.kind === "dir" ? "（含子目录）" : ""}</span>
              </div>
              <label>
                <span className="field-label">保存位置</span>
                <div className="download-dir-row">
                  <input
                    value={downloadState.dir}
                    onChange={(e) => setDownloadState((s) => ({ ...s, dir: e.target.value }))}
                    placeholder="保存目录"
                  />
                  <button
                    type="button"
                    className="btn-secondary pick-dir-btn"
                    onClick={async () => {
                      const picked = await openDialog({ directory: true });
                      if (picked) setDownloadState((s) => ({ ...s, dir: Array.isArray(picked) ? picked[0] : picked }));
                    }}
                  ><IconFolder size={12} /> 选择</button>
                </div>
              </label>
              <div className="delete-hint">可在下载前临时修改保存位置。</div>
            </div>
            <div className="modal-footer">
              <button className="btn-secondary" onClick={() => setDownloadState(null)}>取消</button>
              <button
                className="btn-primary"
                disabled={busy || !downloadState.dir.trim()}
                onClick={() => runDownload(downloadState.name, downloadState.kind, downloadState.remotePath, downloadState.dir.trim())}
              >
                <IconDownload size={12} /> 下载
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 操作结果通知 */}
      {notice && (
        <div className={`file-toast ${notice.ok ? "ok" : "fail"}`}>
          {notice.ok ? <IconCheck size={13} /> : <IconAlert size={13} />}
          <span>{notice.text}</span>
        </div>
      )}
    </section>
  );
}
