import ReactDOM from "react-dom/client";
import App from "./App";
import { initGlobalLogger } from "./lib/logger.js";

initGlobalLogger();

// 不启用 StrictMode：终端组件依赖命令式的 xterm 实例与 IPC 监听器，
// StrictMode 的双调用会导致监听器重复注册、按键被发送两次。
ReactDOM.createRoot(document.getElementById("root")).render(<App />);
