import TerminalTab from "./TerminalTab.jsx";
import { IconTerminal, IconClose } from "./Icons.jsx";

/**
 * 终端区域：管理多标签的标签栏与内容区。
 *
 * 关键设计：所有标签的 TerminalTab 会**同时挂载**（而不是只渲染激活标签），
 * 通过 CSS display 切换显隐。这样做是为了让后台标签的 SSH 会话、xterm 实例、
 * 输出监听保持存活——切回标签时能立即看到此期间累积的输出，而不是重新连接。
 *
 * @param tabs         标签数组，每项 { uid, sessionId, config, connected, initial }
 * @param activeTabId  当前激活标签的 uid
 * @param onSelect     切换标签
 * @param onClose      关闭标签
 * @param onTabRef     注册标签的对外 API（如 sendQuickCommand），供父组件调用
 * @param onTabStatus  标签状态变化回调（status, connected）
 * @param onTabCwd     标签工作目录变化回调；仅激活标签上报，避免后台标签污染目录树
 * @param settings     全局设置（传给每个 TerminalTab）
 */
export default function TerminalArea({
  tabs,
  activeTabId,
  onSelect,
  onClose,
  onTabRef,
  onTabStatus,
  onTabCwd,
  settings,
}) {
  return (
    <section className="terminal-area">
      {tabs.length > 0 && (
        <div className="tab-bar">
          {tabs.map((tab) => (
            <div
              key={tab.uid}
              className={`tab ${activeTabId === tab.uid ? "active" : ""}`}
              onClick={() => onSelect(tab.uid)}
            >
              <span className={`tab-dot ${tab.connected ? "on" : ""}`} />
              <span className="tab-name">{tab.name}</span>
              <button
                className="tab-close"
                // 阻止冒泡：关闭按钮在标签内部，否则会先触发标签的 onClick 选中逻辑
              onClick={(e) => { e.stopPropagation(); onClose(tab.uid); }}
                title="关闭标签"
              >
                <IconClose size={12} />
              </button>
            </div>
          ))}
        </div>
      )}
      <div className="tab-content">
        {tabs.length === 0 ? (
          <div className="empty-terminal">
            <div className="empty-icon"><IconTerminal size={56} /></div>
            <div className="empty-title">尚无打开的终端</div>
            <div className="empty-hint">双击左侧会话，或点击顶部「新建」开始连接</div>
          </div>
        ) : (
          tabs.map((tab) => (
            <div
              key={tab.uid}
              className="tab-pane"
              style={{ display: activeTabId === tab.uid ? "block" : "none" }}
            >
              <TerminalTab
                sessionId={tab.sessionId}
                config={tab.config}
                active={activeTabId === tab.uid}
                initial={tab.initial}
                onStatus={(status, connected) => onTabStatus(tab.uid, status, connected)}
                onCwd={(path) => {
                  // 只有激活标签的工作目录变化才更新目录树/文件列表，
                  // 后台标签的 cd 不应改变用户当前看到的位置
                  if (tab.uid === activeTabId) onTabCwd?.(path);
                }}
                register={(api) => onTabRef(tab.uid, api)}
                settings={settings}
              />
            </div>
          ))
        )}
      </div>
    </section>
  );
}
