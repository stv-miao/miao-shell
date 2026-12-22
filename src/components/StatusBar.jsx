/**
 * 底部状态栏：只读地展示当前连接状态与终端元信息。
 *
 * @param status    状态文案（如「已连接 user@host」「连接失败」），由终端标签回传
 * @param connected 是否已连接，决定左侧圆点是否点亮（绿色）
 * @param cols      终端当前列数（xterm 随窗口 resize 更新）
 * @param rows      终端当前行数
 *
 * 注意：版本号来自构建时注入的全局变量 __APP_VERSION__（见 vite.config.js 的 define）。
 */
export default function StatusBar({ status, connected, cols, rows }) {
  return (
    <footer className="status-bar">
      <div className="status-left">
        <span className={`status-indicator ${connected ? "on" : ""}`} />
        <span>{status}</span>
      </div>
      <div className="status-right">
        <span className="status-item">UTF-8</span>
        <span className="status-item">{cols} × {rows}</span>
        <span className="status-version">miao-shell v{__APP_VERSION__}</span>
      </div>
    </footer>
  );
}
