import { useCallback, useEffect, useRef, useState } from "react";
import Toolbar from "./components/Toolbar.jsx";
import SessionTree from "./components/SessionTree.jsx";
import HostInfoPanel from "./components/HostInfoPanel.jsx";
import TerminalArea from "./components/TerminalArea.jsx";
import DirectoryTree from "./components/DirectoryTree.jsx";
import FileBrowser from "./components/FileBrowser.jsx";
import StatusBar from "./components/StatusBar.jsx";
import NewSessionModal from "./components/NewSessionModal.jsx";
import ResizeHandle from "./components/ResizeHandle.jsx";
import { loadSessions, saveSessions, newId } from "./lib/sessions.js";
import { loadLayout, saveLayout } from "./lib/layout.js";
import { useFileDrop } from "./lib/useFileDrop.js";
import { loadSettings, saveSettings, applyThemeVars } from "./lib/settings.js";
import SettingsModal from "./components/SettingsModal.jsx";
import HostKeyModal from "./components/HostKeyModal.jsx";
import DownloadPanel from "./components/DownloadPanel.jsx";
import { setHostKeyConfirmHandler } from "./lib/hostKeyConfirm.js";
import {
  sftpDownload,
  onDownloadProgress,
  editorResolveConflict,
  onEditorSaved,
  onEditorConflict,
  onEditorError,
} from "./lib/ssh.js";
import "./App.css";

/**
 * 应用根组件：全局状态中枢与整体布局。
 *
 * 职责：
 * - 持有所有跨组件共享状态：会话列表、打开的标签、设置、面板尺寸、下载任务。
 * - 把状态与回调分发给各子组件（Toolbar / SessionTree / TerminalArea / 文件区等）。
 * - 集中处理三类持久化：会话、设置、面板尺寸、下载历史（均存 localStorage）。
 * - 作为“胶水层”协调主机密钥确认（Promise 式）、拖放上传、下载进度事件。
 *
 * 关键设计：
 * - 标签的对外 API 通过 tabApiMap ref 收集，父组件借此调用子标签的 connect/
 *   disconnect/fit/applySettings，无需把状态反向提升到每个 TerminalTab。
 * - 会话密码异步解密，加载完成前禁止持久化，避免空数组覆盖磁盘数据。
 */
const DOWNLOAD_HISTORY_KEY = "miao-shell-downloads";

/** 读取持久化下载历史：只保留已完成记录，进行中的任务重启后已失效 */

function loadDownloadHistory() {
  try {
    const raw = localStorage.getItem(DOWNLOAD_HISTORY_KEY);
    const list = raw ? JSON.parse(raw) : [];
    return Array.isArray(list)
      ? list.filter((t) => t && t.status !== "downloading").slice(0, 50)
      : [];
  } catch {
    return [];
  }
}

export default function App() {
  const [sessions, setSessions] = useState([]);
  // 会话异步解密加载完成前不持久化，避免空数组覆盖 localStorage
  const [sessionsReady, setSessionsReady] = useState(false);
  const [tabs, setTabs] = useState([]);
  const [activeTabId, setActiveTabId] = useState(null);
  const [showFileArea, setShowFileArea] = useState(true);
  const [modalOpen, setModalOpen] = useState(false);
  const [editingSession, setEditingSession] = useState(null);
  const [status, setStatus] = useState("就绪");
  const [connected, setConnected] = useState(false);
  const [size, setSize] = useState({ cols: 80, rows: 24 });
  // 当前浏览路径：由终端 cwd 或目录树/文件列表导航更新
  const [browsePath, setBrowsePath] = useState("/");
  const [settings, setSettings] = useState(loadSettings);
  const [settingsOpen, setSettingsOpen] = useState(false);
  // 主机密钥确认请求：{ info, resolve }，由 HostKeyModal 消费
  const [hostKeyRequest, setHostKeyRequest] = useState(null);
  // 下载任务（进行中 + 历史），历史持久化到本地
  const [downloads, setDownloads] = useState(loadDownloadHistory);
  const [downloadPanelOpen, setDownloadPanelOpen] = useState(false);

  // 面板尺寸（可拖动，持久化到 localStorage）
  const [initialLayout] = useState(loadLayout);
  const [leftWidth, setLeftWidth] = useState(() =>
    Math.max(180, Math.min(420, initialLayout.leftWidth ?? 248))
  );
  const [fileHeight, setFileHeight] = useState(() =>
    Math.max(140, Math.min(520, initialLayout.fileHeight ?? 260))
  );
  const [windowSize, setWindowSize] = useState({
    w: window.innerWidth,
    h: window.innerHeight,
  });
  // 上传完成后递增，驱动文件列表刷新
  const [fileRefresh, setFileRefresh] = useState(0);

  // 左栏上限：为右栏至少保留 420px；文件区上限：为终端至少保留 220px
  const leftMax = Math.max(180, Math.min(420, windowSize.w - 420));
  const fileMax = Math.max(140, Math.min(520, windowSize.h - 220));
  const changeLeftWidth = useCallback(
    (w) => setLeftWidth(Math.max(180, Math.min(leftMax, w))),
    [leftMax]
  );
  const changeFileHeight = useCallback(
    (h) => setFileHeight(Math.max(140, Math.min(fileMax, h))),
    [fileMax]
  );

  const activeTab = tabs.find((t) => t.uid === activeTabId);

  // 发起下载：立即登记任务并返回，不阻塞调用方；进度由事件流更新
  const startDownload = useCallback(({ name, kind, remotePath, dir }) => {
    const sessionId = activeTab?.sessionId;
    if (!sessionId) {
      setStatus("未连接，无法下载");
      return;
    }
    const id = `dl-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
    setDownloads((prev) => [
      {
        id,
        name,
        kind,
        remotePath,
        dir,
        sessionId,
        status: "downloading",
        transferred: 0,
        total: 0,
        fileName: name,
        startedAt: Date.now(),
        finishedAt: null,
        error: null,
      },
      ...prev,
    ].slice(0, 100));

    sftpDownload(sessionId, remotePath, dir, kind === "dir", id)
      .then((results) => {
        const fail = results.filter((r) => !r.ok).length;
        setDownloads((prev) => prev.map((t) =>
          t.id === id
            ? {
                ...t,
                status: fail ? "failed" : "done",
                error: fail ? `${fail} 个文件下载失败` : null,
                finishedAt: Date.now(),
                transferred: t.total || t.transferred,
              }
            : t
        ));
      })
      .catch((e) => {
        setDownloads((prev) => prev.map((t) =>
          t.id === id
            ? {
                ...t,
                status: "failed",
                error: typeof e === "string" ? e : String(e),
                finishedAt: Date.now(),
              }
            : t
        ));
      });
  }, [activeTab?.sessionId]);

  // 订阅后端按块上报的下载进度，只更新对应任务
  useEffect(() => {
    let unlisten = null;
    let disposed = false;
    Promise.resolve(onDownloadProgress((p) => {
      if (disposed || !p?.id) return;
      setDownloads((prev) => prev.map((t) =>
        t.id === p.id
          ? {
              ...t,
              transferred: p.transferred ?? t.transferred,
              total: p.total ?? t.total,
              fileName: p.name || t.fileName,
            }
          : t
      ));
    })).then((fn) => {
      if (disposed) fn?.();
      else unlisten = fn;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  // 外部编辑器事件：保存回写成功后刷新文件列表并提示；
  // 冲突时让用户选择覆盖或放弃，交由后端继续/终止回写。
  useEffect(() => {
    let disposers = [];
    let disposed = false;
    Promise.all([
      onEditorSaved((p) => {
        if (disposed) return;
        setFileRefresh((v) => v + 1);
        setStatus(`已保存：${p?.remotePath?.split("/").pop() || "远程文件"}`);
      }),
      onEditorError((p) => {
        if (disposed) return;
        setStatus(`回写失败：${p?.error || "未知错误"}`);
      }),
      onEditorConflict((p) => {
        if (disposed) return;
        const name = p?.remotePath?.split("/").pop() || "远程文件";
        const overwrite = window.confirm(
          `「${name}」在编辑期间已被他人修改。\n\n点击「确定」用本地内容覆盖远程，点击「取消」放弃本次本地改动。`
        );
        editorResolveConflict(p.id, overwrite).catch((e) =>
          setStatus(`冲突处理失败：${typeof e === "string" ? e : String(e)}`)
        );
        setStatus(overwrite ? `已覆盖远程：${name}` : `已放弃本地改动：${name}`);
      }),
    ]).then((fns) => {
      if (disposed) fns.forEach((fn) => fn?.());
      else disposers = fns;
    });
    return () => {
      disposed = true;
      disposers.forEach((fn) => fn?.());
    };
  }, []);

  // 持久化已完成的下载记录（最多 50 条）。
  // 进度事件会频繁触发 downloads 变化，比较内容避免重复写盘。
  const historyJsonRef = useRef(null);
  useEffect(() => {
    const history = JSON.stringify(
      downloads.filter((t) => t.status !== "downloading").slice(0, 50)
    );
    if (history === historyJsonRef.current) return;
    historyJsonRef.current = history;
    try {
      localStorage.setItem(DOWNLOAD_HISTORY_KEY, history);
    } catch {
      // 忽略存储失败
    }
  }, [downloads]);

  // 标签 API 注册表：key=tab.uid，value=TerminalTab 通过 register 暴露的方法集
  // （connect/disconnect/fit/applySettings/getSize/isConnected/sendQuickCommand 等）。
  // 父组件用它跨层级驱动标签，避免把大量状态塞进 props。
  const tabApiMap = useRef({});
  const tabRefs = useCallback((uid, api) => {
    tabApiMap.current[uid] = api;
  }, []);

  // 异步加载会话（后端解密密码），完成后才允许持久化
  useEffect(() => {
    let cancelled = false;
    loadSessions().then((loaded) => {
      if (!cancelled) {
        setSessions(loaded);
        setSessionsReady(true);
      }
    });
    return () => { cancelled = true; };
  }, []);

  // 持久化会话（仅在加载完成后）
  useEffect(() => {
    if (sessionsReady) saveSessions(sessions);
  }, [sessions, sessionsReady]);

  // 持久化面板尺寸
  useEffect(() => saveLayout({ leftWidth, fileHeight }), [leftWidth, fileHeight]);

  // 设置：持久化、应用 CSS 主题变量，并下发到所有已打开的终端
  useEffect(() => {
    saveSettings(settings);
    applyThemeVars(settings.theme, settings);
    Object.values(tabApiMap.current).forEach((api) => api?.applySettings?.(settings));
  }, [settings]);

  // 窗口尺寸变化时更新拖动上限
  useEffect(() => {
    const onResize = () =>
      setWindowSize({ w: window.innerWidth, h: window.innerHeight });
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  // 注册主机密钥确认器：任何组件请求确认时弹出 HostKeyModal，
  // 用户决策后 resolve；关闭时默认拒绝（fail-closed）。
  useEffect(() => {
    setHostKeyConfirmHandler(
      (info) =>
        new Promise((resolve) => {
          setHostKeyRequest({ info, resolve });
        })
    );
    return () => setHostKeyConfirmHandler(null);
  }, []);

  const closeHostKeyModal = () => {
    setHostKeyRequest((req) => {
      req?.resolve(false);
      return null;
    });
  };

  // 全局文件拖放上传：目标目录由拖拽位置的 data-drop-path 决定
  const { dragging, upload, dismissUpload } = useFileDrop({
    sessionId: activeTab?.sessionId,
    connected: !!activeTab?.connected,
    onUploaded: () => setFileRefresh((v) => v + 1),
  });

  /**
   * 打开会话标签：同一会话重复打开时只激活已有标签，不重复建连。
   * 注意 sessionRefId（会话记录 id）与 sessionId（本次连接的运行时 id）是两个概念——
   * 每次打开标签都生成新的 sessionId，便于重连时区分旧连接。
   */
  const openTab = (session) => {
    const existing = tabs.find((t) => t.sessionRefId === session.id);
    if (existing) {
      setActiveTabId(existing.uid);
      return;
    }
    const uid = newId("tab");
    const newTab = {
      uid,
      sessionRefId: session.id,
      sessionId: newId("sess"),
      name: session.name,
      config: {
        host: session.host,
        port: session.port,
        username: session.username,
        password: session.password,
      },
      initial: true,
      connected: false,
    };
    setTabs((prev) => [...prev, newTab]);
    setActiveTabId(uid);
  };

  // 关闭标签：先断开连接、清 API 注册表，再移除标签；
  // 若关的是激活标签，自动切到最后一个，无标签时状态归位到「就绪」
  const closeTab = (uid) => {
    const api = tabApiMap.current[uid];
    if (api?.isConnected()) api.disconnect();
    delete tabApiMap.current[uid];
    setTabs((prev) => {
      const next = prev.filter((t) => t.uid !== uid);
      if (activeTabId === uid) {
        setActiveTabId(next.length ? next[next.length - 1].uid : null);
        if (!next.length) {
          setStatus("就绪");
          setConnected(false);
        }
      }
      return next;
    });
  };

  const handleTabStatus = useCallback((uid, text, isConnected) => {
    setTabs((prev) =>
      prev.map((t) => (t.uid === uid ? { ...t, connected: isConnected } : t))
    );
    if (uid === activeTabId) {
      setStatus(text);
      setConnected(isConnected);
    }
  }, [activeTabId]);

  // 终端上报的当前工作目录：仅更新激活标签对应的浏览路径
  const handleTabCwd = useCallback((path) => {
    setBrowsePath(path);
  }, []);

  // 切换标签时，把浏览路径重置到根，等待新终端上报 cwd
  useEffect(() => {
    setBrowsePath("/");
  }, [activeTabId]);

  const openNewSessionModal = () => {
    setEditingSession(null);
    setModalOpen(true);
  };

  const openEditSessionModal = (session) => {
    setEditingSession(session);
    setModalOpen(true);
  };

  const closeSessionModal = () => {
    setModalOpen(false);
    setEditingSession(null);
  };

  // 新建走新增并开标签；编辑仅更新会话配置，不动已打开的终端标签
  const handleSaveSession = (session) => {
    if (editingSession) {
      setSessions((prev) =>
        prev.map((s) => (s.id === editingSession.id ? { ...session, id: editingSession.id } : s))
      );
    } else {
      const withId = { ...session, id: newId("host") };
      setSessions((prev) => [...prev, withId]);
      openTab(withId);
    }
    closeSessionModal();
  };

  const handleDeleteSession = (id) => {
    setSessions((prev) => prev.filter((s) => s.id !== id));
  };

  const handleConnectTool = () => {
    if (activeTab) tabApiMap.current[activeTab.uid]?.connect();
  };

  const handleDisconnectTool = () => {
    if (activeTab) tabApiMap.current[activeTab.uid]?.disconnect();
  };

  // 面板/标签/窗口尺寸变化会改变终端容器大小，
  // 在 DOM 更新后用 requestAnimationFrame 触发所有标签重新 fit，并同步激活标签的行列数。
  useEffect(() => {
    const raf = requestAnimationFrame(() => {
      Object.values(tabApiMap.current).forEach((api) => api?.fit?.());
      const api = activeTabId && tabApiMap.current[activeTabId];
      if (api?.getSize) setSize(api.getSize());
    });
    return () => cancelAnimationFrame(raf);
  }, [showFileArea, activeTabId, tabs.length, leftWidth, fileHeight, windowSize.w, windowSize.h]);

  return (
    <div className="app">
      <Toolbar
        onNew={openNewSessionModal}
        onConnect={handleConnectTool}
        onDisconnect={handleDisconnectTool}
        canConnect={!!activeTab}
        canDisconnect={!!activeTab && activeTab.connected}
        fileAreaVisible={showFileArea}
        onToggleFileArea={() => setShowFileArea((v) => !v)}
        onOpenDownloads={() => setDownloadPanelOpen(true)}
        activeDownloads={downloads.filter((t) => t.status === "downloading").length}
        onOpenSettings={() => setSettingsOpen(true)}
      />

      <div className="workspace">
        {/* 左栏：上=连接信息，下=主机信息 */}
        <div className="left-column" style={{ width: leftWidth, flexBasis: leftWidth }}>
          <SessionTree
            sessions={sessions}
            activeId={activeTab?.sessionRefId}
            onConnectSession={openTab}
            onEdit={openEditSessionModal}
            onDelete={handleDeleteSession}
            onNew={openNewSessionModal}
          />
          <HostInfoPanel tab={activeTab} connected={!!activeTab?.connected} cwd={browsePath} />
        </div>

        <ResizeHandle
          direction="vertical"
          value={leftWidth}
          onChange={changeLeftWidth}
          min={180}
          max={leftMax}
        />

        {/* 右栏：上=命令窗口，下=目录结构 + 文件列表 */}
        <div className="right-column">
          <TerminalArea
            tabs={tabs}
            activeTabId={activeTabId}
            onSelect={setActiveTabId}
            onClose={closeTab}
            onTabRef={tabRefs}
            onTabStatus={handleTabStatus}
            onTabCwd={handleTabCwd}
            settings={settings}
          />

          {showFileArea && (
            <>
              <ResizeHandle
                direction="horizontal"
                value={fileHeight}
                onChange={changeFileHeight}
                invert
                min={140}
                max={fileMax}
              />
              <div className="file-area" style={{ height: fileHeight, flexBasis: fileHeight }}>
                <DirectoryTree
                  sessionId={activeTab?.sessionId}
                  connected={!!activeTab?.connected}
                  cwd={browsePath}
                  onNavigate={setBrowsePath}
                />
                <FileBrowser
                  sessionId={activeTab?.sessionId}
                  connected={!!activeTab?.connected}
                  path={browsePath}
                  onNavigate={setBrowsePath}
                  refreshToken={fileRefresh}
                  settings={settings}
                  onStartDownload={startDownload}
                />
              </div>
            </>
          )}
        </div>
      </div>

      <StatusBar status={status} connected={connected} cols={size.cols} rows={size.rows} />

      {/* 上传结果提示 */}
      {upload && (
        <div className={`upload-toast ${upload.phase}${
          upload.phase === "done"
            ? upload.error || upload.fail
              ? " fail"
              : " ok"
            : ""
        }`}>
          {upload.phase === "uploading" ? (
            <>
              <span className="upload-spinner" />
              <span>正在上传 {upload.total} 个文件…</span>
            </>
          ) : (
            <>
              <span className="upload-result-icon">
                {upload.error || upload.fail ? "!" : "✓"}
              </span>
              <div className="upload-result-body">
                <div className="upload-result-title">
                  {upload.error
                    ? "上传失败"
                    : upload.fail
                      ? `完成：${upload.ok} 成功，${upload.fail} 失败`
                      : `${upload.ok} 个文件上传成功`}
                </div>
                {upload.results?.some((r) => !r.ok) && (
                  <div className="upload-result-detail">
                    {upload.results
                      .filter((r) => !r.ok)
                      .map((r) => `${r.name}: ${r.error}`)
                      .join("；")}
                  </div>
                )}
                {upload.error && <div className="upload-result-detail">{upload.error}</div>}
              </div>
              <button className="upload-toast-close" onClick={dismissUpload} title="关闭">×</button>
            </>
          )}
        </div>
      )}

      <NewSessionModal
        open={modalOpen}
        initial={editingSession}
        onClose={closeSessionModal}
        onSave={handleSaveSession}
      />

      <SettingsModal
        open={settingsOpen}
        settings={settings}
        onChange={setSettings}
        onClose={() => setSettingsOpen(false)}
      />

      <HostKeyModal request={hostKeyRequest} onDecision={closeHostKeyModal} />

      <DownloadPanel
        open={downloadPanelOpen}
        downloads={downloads}
        onClose={() => setDownloadPanelOpen(false)}
        onClear={() => setDownloads((prev) => prev.filter((t) => t.status === "downloading"))}
      />
    </div>
  );
}
