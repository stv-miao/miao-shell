/**
 * 命令提示浮层：固定在终端容器底部（不跟随光标，避免坐标计算脆弱）。
 * 纯展示组件，键盘交互由 TerminalTab 的 onData 处理，鼠标点击走 onPick。
 */
const TAG_LABEL = { custom: "自定义", history: "历史", builtin: "命令" };

export default function CompletionPopup({ items, selectedIndex, onPick, onDismiss }) {
  if (!items || items.length === 0) return null;

  return (
    <div className="completion-popup">
      <div className="completion-popup-head">
        <span>命令提示</span>
        <span className="completion-popup-tip">Tab 接受 · ↑↓ 选择 · Esc 关闭</span>
        <button className="completion-popup-close" onClick={onDismiss} title="关闭提示">×</button>
      </div>
      <div className="completion-popup-list">
        {items.map((item, i) => (
          <div
            key={item.value}
            className={`completion-popup-item${i === selectedIndex ? " selected" : ""}`}
            onMouseDown={(e) => {
              // 阻止默认以免终端失焦；点击后由父组件重新聚焦
              e.preventDefault();
              onPick(i);
            }}
          >
            <div className="completion-popup-main">
              <span className={`completion-popup-tag ${item.source}`}>
                {TAG_LABEL[item.source] || "命令"}
              </span>
              <span className="completion-popup-text">{item.value}</span>
              {item.desc && <span className="completion-popup-desc">{item.desc}</span>}
            </div>
            {item.args && (
              <div className="completion-popup-args">
                <span className="completion-popup-args-label">参数</span>
                <span className="completion-popup-args-text">{item.args}</span>
              </div>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}
