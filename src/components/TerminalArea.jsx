import TerminalTab from "./TerminalTab.jsx";
import { IconTerminal, IconClose } from "./Icons.jsx";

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
