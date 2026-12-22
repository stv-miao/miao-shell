import { IconPlus, IconPlay, IconStop, IconFolder, IconSettings, IconDownload } from "./Icons.jsx";

/**
 * 顶部工具栏：应用的全局操作入口，纯展示组件，所有行为由父组件通过回调注入。
 *
 * 布局分左右两组：
 * - 左侧：会话生命周期操作（新建 / 连接 / 断开）
 * - 右侧：辅助面板开关（文件区 / 下载 / 设置）
 *
 * @param onNew            新建会话
 * @param onConnect        连接当前选中的会话
 * @param onDisconnect     断开当前已连接的会话
 * @param canConnect       选中态是否允许连接（控制「连接」按钮禁用）
 * @param canDisconnect    是否存在可断开的会话（控制「断开」按钮禁用）
 * @param fileAreaVisible  文件区当前是否显示（决定「文件区」按钮高亮）
 * @param onToggleFileArea 显示/隐藏文件区
 * @param onOpenDownloads  打开下载面板
 * @param activeDownloads  进行中的下载任务数（>0 时按钮显示角标并高亮）
 * @param onOpenSettings   打开设置弹窗
 */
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
      {/* 右侧：辅助面板入口。文件区为可切换状态，下载数会实时反映在角标上 */}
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
          {/* 仅在进行中任务数 > 0 时渲染角标，直观提示后台有下载 */}
          {activeDownloads > 0 && <span className="download-badge">{activeDownloads}</span>}
        </button>
        <button className="tool-btn" onClick={onOpenSettings} title="设置">
          <IconSettings size={15} /><span>设置</span>
        </button>
      </div>
    </header>
  );
}
