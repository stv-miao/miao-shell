import { IconPlus, IconPlay, IconStop, IconFolder, IconSettings, IconDownload } from "./Icons.jsx";

export default function Toolbar({
  onNew,
  onConnect,
  onDisconnect,
  canConnect,
  canDisconnect,
  fileAreaVisible,
  onToggleFileArea,
  onOpenDownloads,
  activeDownloads,
  onOpenSettings,
}) {
  return (
    <header className="toolbar">
      <div className="toolbar-left">
        <span className="brand">
          <span className="brand-mark">m</span>
          <span className="brand-name">miao-shell</span>
        </span>
        <span className="toolbar-divider" />
        <button className="tool-btn btn-new" onClick={onNew} title="新建会话">
          <IconPlus size={15} /><span>新建</span>
        </button>
        <button className="tool-btn btn-connect" onClick={onConnect} disabled={!canConnect} title="连接选中会话">
          <IconPlay size={13} /><span>连接</span>
        </button>
        <button className="tool-btn btn-disconnect" onClick={onDisconnect} disabled={!canDisconnect} title="断开当前会话">
          <IconStop size={12} /><span>断开</span>
        </button>
      </div>
      <div className="toolbar-right">
        <button
          className={`tool-btn ${fileAreaVisible ? "active" : ""}`}
          onClick={onToggleFileArea}
          title="显示/隐藏文件区（目录结构 + 文件列表）"
        >
          <IconFolder size={15} /><span>文件区</span>
        </button>
        <button
          className={`tool-btn btn-downloads${activeDownloads ? " has-active" : ""}`}
          onClick={onOpenDownloads}
          title="查看下载记录与进度"
        >
          <IconDownload size={14} /><span>下载</span>
          {activeDownloads > 0 && <span className="download-badge">{activeDownloads}</span>}
        </button>
        <button className="tool-btn" onClick={onOpenSettings} title="设置">
          <IconSettings size={15} /><span>设置</span>
        </button>
      </div>
    </header>
  );
}
