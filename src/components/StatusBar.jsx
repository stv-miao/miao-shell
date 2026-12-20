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
