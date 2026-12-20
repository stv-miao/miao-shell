import { useCallback, useEffect, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebglAddon } from "@xterm/addon-webgl";
import { WebLinksAddon } from "@xterm/addon-web-links";
import "@xterm/xterm/css/xterm.css";
import { IconCopy, IconPaste, IconTerminal } from "./Icons.jsx";
import CompletionPopup from "./CompletionPopup.jsx";
import { getSuggestions, pushHistory, trackLine, KEY } from "../lib/completions.js";
import { ensureHostKey, handleHostKeyChallenge } from "../lib/hostKey.js";

import {
  sshConnect,
  sshWrite,
  sshResize,
  sshDisconnect,
  onOutput,
  onClosed,
} from "../lib/ssh.js";
import { getTheme } from "../lib/settings.js";

/**
 * 终端滚动条纤细化兜底：直接把样式注入文档 head，绕过 CSS 打包顺序/缓存导致
 * 覆盖规则不生效的问题。带 !important 且按 id 复用同一个 style 节点。
 *
 * 关键：xterm 6.0.0 起弃用原生滚动条，改用自绘的 div 滚动条
 * （.xterm-scrollable-element > .scrollbar.vertical > .slider），宽度由 JS 内联
 * style 写死（默认常量 14px）。因此 ::-webkit-scrollbar 对它完全无效，
 * 必须用 !important 覆盖这些 div 的内联宽度。宽度主修在 Terminal 构造处的
 * overviewRuler.width（xterm 用它计算滚动条宽度），这里做样式兜底。
 */
function injectScrollbarStyle() {
  let style = document.getElementById("miao-term-scrollbar");
  if (!style) {
    style = document.createElement("style");
    style.id = "miao-term-scrollbar";
    document.head.appendChild(style);
  }
  // 始终刷新内容：dev 热更新时让新规则立即覆盖旧的内联宽度
  style.textContent = `
    /* xterm 6 自绘 div 滚动条：轨道、滑块、滑块容器一起收窄 */
    .xterm .xterm-scrollable-element > .scrollbar.vertical,
    .xterm .xterm-scrollable-element > .scrollbar.vertical > .slider,
    .xterm .xterm-scrollable-element > .scrollbar.vertical > .slider > .slider-container {
      width: 6px !important;
    }
    .xterm .xterm-scrollable-element > .scrollbar.vertical > .slider {
      background: var(--text-faint) !important;
      border-radius: 3px !important;
    }
    .xterm .xterm-scrollable-element > .scrollbar.horizontal,
    .xterm .xterm-scrollable-element > .scrollbar.horizontal > .slider {
      height: 6px !important;
    }
    /* overviewRuler.width 会连带启用右侧装饰概览尺，并画一条 1px 竖边框。
       本项目不注册任何 decoration，直接隐藏该 canvas，避免终端右侧多一条白线。 */
    .xterm .xterm-decoration-overview-ruler { display: none !important; }
    /* 原生滚动条兜底（旧版 xterm 或其他 WebView 滚动容器） */
    .xterm .xterm-viewport::-webkit-scrollbar { width: 6px !important; height: 6px !important; }
    .xterm .xterm-viewport::-webkit-scrollbar-track { background: transparent !important; }
    .xterm .xterm-viewport::-webkit-scrollbar-thumb {
      background: var(--text-faint) !important;
      border: none !important;
      background-clip: border-box !important;
      border-radius: 3px !important;
    }
    .xterm .xterm-viewport::-webkit-scrollbar-thumb:hover { background: var(--text-dim) !important; }
  `;
}

// 模块加载即注入：dev 热更新时会重新执行本模块，让新样式立即覆盖旧宽度，
// 无需重启应用。终端挂载时再调用一次作为兜底。
injectScrollbarStyle();

/** 写文本到剪贴板，带 textarea 回退以兼容受限环境 */
async function copyText(text) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // 回退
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

/** 从剪贴板读取文本，失败返回空串 */
async function readText() {
  try {
    if (navigator.clipboard?.readText) return await navigator.clipboard.readText();
  } catch {
    // WebView 可能拒绝读取
  }
  return "";
}

/**
 * 单个终端标签。每个实例拥有独立的 xterm、sessionId 与事件监听。
 * props:
 *   sessionId - 后端会话 id（首次连接时生成，之后稳定）
 *   config    - 连接配置 { host, port, username, password }
 *   active    - 是否为当前激活标签
 *   onStatus  - 状态回调 (status: string, connected: boolean)
 *   register  - 向父组件注册控制方法（focus / dispose / reconnect）
 *   initial   - 是否挂载后立即发起连接
 */
export default function TerminalTab({
  sessionId,
  config,
  active,
  onStatus,
  onCwd,
  register,
  initial = false,
  settings,
}) {
  const hostRef = useRef(null);
  const termRef = useRef(null);
  const fitRef = useRef(null);
  const unlisteners = useRef([]);
  const connectedRef = useRef(false);
  const startedRef = useRef(false);
  const aliveRef = useRef(true);
  // 用 ref 保存激活状态：ResizeObserver 回调是持久闭包，需读取最新值
  const activeRef = useRef(active);
  activeRef.current = active;
  // 用 ref 保存最新回调，避免 OSC handler 闭包捕获旧值
  const onCwdRef = useRef(onCwd);
  onCwdRef.current = onCwd;
  const injectTimerRef = useRef(null);
  // 用 ref 保存最新设置：Terminal 实例只在挂载时创建，主题/字体需动态应用而非重建
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  // 终端右键菜单状态
  const [menu, setMenu] = useState(null); // { x, y }
  const menuRef = useRef(null);

  // 命令提示：lineBuffer 存当前输入行（ref 避免闭包陈旧），suggestions 驱动浮层渲染
  const lineBufferRef = useRef("");
  const suggestionsRef = useRef([]);
  const [suggestions, setSuggestions] = useState([]);
  const [selectedIndex, setSelectedIndex] = useState(0);
  // 右上角「常用命令」浮层：只在激活标签显示
  const [quickCmdOpen, setQuickCmdOpen] = useState(false);
  const quickCmdRef = useRef(null);

  // 设置里关闭常用命令时立即收起浮层，避免再次开启后残留展开状态
  useEffect(() => {
    if (settings?.quickCommandsEnabled === false) setQuickCmdOpen(false);
  }, [settings?.quickCommandsEnabled]);

  // 注销本标签已注册的全部事件监听，并清空列表（幂等）。
  // 每次重连前调用，确保同一时刻每个会话只有一对 output/closed 监听器，
  // 避免旧监听器未取消导致同一份远端输出被写入多次。
  const clearListeners = useCallback(() => {
    unlisteners.current.forEach((u) => u && u());
    unlisteners.current = [];
  }, []);

  // 清空提示状态（输入行 + 候选 + 选中项）
  const resetCompletion = useCallback(() => {
    lineBufferRef.current = "";
    suggestionsRef.current = [];
    setSuggestions([]);
    setSelectedIndex(0);
  }, []);

  // 根据当前输入行刷新候选（自定义命令随 settings 动态生效）
  const refreshSuggestions = useCallback(() => {
    const list = getSuggestions(lineBufferRef.current, settingsRef.current?.customCommands);
    suggestionsRef.current = list;
    setSuggestions(list);
    setSelectedIndex(0);
  }, []);

  // 接受某个候选：只把「补全后缀」发给远端，靠 shell 回显完成视觉补全。
  // 例如输入行 "git st"，候选 "git status"，则只发 "atus"。
  const pickSuggestion = useCallback(
    (index) => {
      const list = suggestionsRef.current;
      const item = list[index];
      if (!item) return;
      // 与 getSuggestions 一致：匹配时忽略前导空格，补全过程也按 trimStart 后的长度算后缀
      const typed = lineBufferRef.current.trimStart();
      const suffix = item.value.startsWith(typed) ? item.value.slice(typed.length) : item.value;
      lineBufferRef.current = item.value;
      suggestionsRef.current = [];
      setSuggestions([]);
      setSelectedIndex(0);
      if (suffix && connectedRef.current) {
        sshWrite(sessionId, new TextEncoder().encode(suffix)).catch(console.error);
      }
      termRef.current?.focus();
    },
    [sessionId]
  );

  // onData 的命令提示处理逻辑。用 ref 保存最新实现，供 mount 时注册的
  // onData 闭包调用，避免闭包捕获到过期的 state/ref。
  const completionApiRef = useRef(null);
  completionApiRef.current = {
    handleData(data) {
      const list = suggestionsRef.current;

      // 浮层打开时，优先消费导航键，不发给远端
      if (list.length > 0) {
        if (data === KEY.TAB) {
          pickSuggestion(selectedIndex);
          return true;
        }
        if (data === KEY.UP || data === KEY.DOWN) {
          const n = list.length;
          const next = (selectedIndex + (data === KEY.UP ? -1 : 1) + n) % n;
          setSelectedIndex(next);
          return true;
        }
        if (data === KEY.ESC) {
          resetCompletion();
          return true;
        }
      }

      // 回车：把当前输入行提交到历史，随后清空
      if (data === KEY.ENTER) {
        if (lineBufferRef.current) pushHistory(lineBufferRef.current);
        resetCompletion();
        return false;
      }

      // 逐字追踪输入行；Ctrl 组合/方向键/转义序列会返回空串，自动清空缓冲
      lineBufferRef.current = trackLine(lineBufferRef.current, data);
      refreshSuggestions();
      return false;
    },
  };

  useEffect(() => {
    aliveRef.current = true;
    const cur = settingsRef.current;
    const term = new Terminal({
      cursorBlink: true,
      fontFamily: cur.fontFamily,
      fontSize: cur.fontSize,
      lineHeight: 1.2,
      scrollback: 10000,
      theme: getTheme(cur.theme, cur).xterm,
      allowProposedApi: true,
      // xterm 6 用 overviewRuler.width 作为自绘滚动条宽度（默认常量 14px）。
      // 设为 6 让宽度从布局源头收窄，CSS 注入再兜底，避免只改样式不改计算。
      overviewRuler: { width: 6 },
      // 右键不自动选词：交给自定义右键菜单处理，避免覆盖用户手动选中的内容
      rightClickSelectsWord: false,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.loadAddon(new WebLinksAddon());
    term.open(hostRef.current);
    // 注入纤细滚动条样式（兜底 CSS 覆盖顺序问题）
    injectScrollbarStyle();
    try {
      term.loadAddon(new WebglAddon());
    } catch {
      // WebGL 不可用时回退 canvas
    }
    termRef.current = term;
    fitRef.current = fit;

    term.onData((data) => {
      if (!connectedRef.current) return;
      // 命令提示：返回 true 表示该按键已被浮层消费，不转发远端
      const consumed = completionApiRef.current?.handleData(data);
      if (consumed) return;
      sshWrite(sessionId, new TextEncoder().encode(data)).catch(console.error);
    });
    term.onResize(({ cols, rows }) => {
      if (connectedRef.current) {
        sshResize(sessionId, cols, rows).catch(console.error);
      }
    });

    // 普通左键拖动即可选中文本（不再拦截）；仅清除纯空白选区，避免误选大片空白高亮
    const selDisposable = term.onSelectionChange(() => {
      const sel = term.getSelection();
      if (sel && sel.trim().length === 0) {
        term.clearSelection();
      }
    });

    // 捕获 shell 上报的当前工作目录（OSC 1337;CurrentDir=<path>）。
    // 该序列终端不显示，仅用于让目录树/文件列表跟随用户 cd 的位置。
    const cwdOsc = term.parser.registerOscHandler(1337, (data) => {
      if (data.startsWith("CurrentDir=") && onCwdRef.current) {
        onCwdRef.current(data.slice("CurrentDir=".length));
        return true;
      }
      return false;
    });

    // 暴露给父组件的控制方法
    if (register) {
      register({
        focus: () => term.focus(),
        fit: () => fit.fit(),
        isConnected: () => connectedRef.current,
        connect: () => doConnect(),
        disconnect: () => doDisconnect(),
        write: (text) => term.write(text),
        getSize: () => ({ cols: term.cols, rows: term.rows }),
        applySettings: (next) => {
          term.options.fontFamily = next.fontFamily;
          term.options.fontSize = next.fontSize;
          term.options.theme = getTheme(next.theme, next).xterm;
          try { fit.fit(); } catch { /* ignore */ }
        },
      });
    }

    // 挂载时自适应尺寸；激活状态下再 fit 一次避免隐藏时尺寸为 0
    requestAnimationFrame(() => {
      try { fit.fit(); } catch { /* ignore */ }
    });

    // 观察终端宿主容器的尺寸变化：窗口缩放、分隔条拖动、面板开关都会改变容器
    // 尺寸。相比只在特定 state 变化时 fit，ResizeObserver 能覆盖所有布局变动，
    // 从根本上解决终端不跟随缩放的问题。隐藏标签尺寸为 0 时跳过。
    const ro = new ResizeObserver(() => {
      if (!aliveRef.current || !activeRef.current) return;
      const el = hostRef.current;
      if (!el || el.clientWidth === 0 || el.clientHeight === 0) return;
      try { fit.fit(); } catch { /* ignore */ }
    });
    ro.observe(hostRef.current);

    return () => {
      aliveRef.current = false;
      ro.disconnect();
      selDisposable.dispose();
      if (injectTimerRef.current) clearTimeout(injectTimerRef.current);
      cwdOsc.dispose();
      clearListeners();
      // 卸载时无条件断开，避免后端残留会话与读任务继续 emit 输出
      sshDisconnect(sessionId).catch(() => {});
      connectedRef.current = false;
      startedRef.current = false;
      term.dispose();
    };
    // sessionId 在标签生命周期内稳定
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId]);

  // 激活状态变化时重新适配尺寸并聚焦；失活时收起常用命令浮层
  useEffect(() => {
    if (!active) {
      setQuickCmdOpen(false);
      return;
    }
    if (fitRef.current) {
      requestAnimationFrame(() => {
        try { fitRef.current.fit(); } catch { /* ignore */ }
        termRef.current?.focus();
      });
    }
  }, [active]);

  // 终端右键菜单：点击外部或 Esc 关闭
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

  // 常用命令浮层：点击外部或 Esc 关闭（与右键菜单共用交互习惯）
  useEffect(() => {
    if (!quickCmdOpen) return;
    const close = (e) => {
      if (!quickCmdRef.current?.contains(e.target)) setQuickCmdOpen(false);
    };
    const onKey = (e) => {
      if (e.key === "Escape") setQuickCmdOpen(false);
    };
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", onKey);
    };
  }, [quickCmdOpen]);

  // 复制选中的终端文本
  const handleCopy = async () => {
    setMenu(null);
    const sel = termRef.current?.getSelection() || "";
    if (sel) await copyText(sel);
    termRef.current?.focus();
  };

  // 粘贴：读取剪贴板后写入远端 shell（等价于键盘输入）
  const handlePaste = async () => {
    setMenu(null);
    const text = await readText();
    if (text && connectedRef.current) {
      sshWrite(sessionId, new TextEncoder().encode(text)).catch(console.error);
    }
    termRef.current?.focus();
  };

  // 双击常用命令：写入远端 shell（不自动回车，保留用户编辑权）
  const sendQuickCommand = (command) => {
    setQuickCmdOpen(false);
    if (!command) return;
    if (!connectedRef.current) {
      termRef.current?.write("\r\n\x1b[33m[未连接，无法发送命令]\x1b[0m\r\n");
      return;
    }
    sshWrite(sessionId, new TextEncoder().encode(command)).catch(console.error);
    // 同步行缓冲，避免命令提示浮层与远端实际输入行失配
    lineBufferRef.current = command;
    suggestionsRef.current = [];
    setSuggestions([]);
    setSelectedIndex(0);
    termRef.current?.focus();
  };

  async function doConnect() {
    const term = termRef.current;
    if (!term || connectedRef.current || startedRef.current) return;
    if (!config.host) {
      term.write("\r\n\x1b[33m[未配置主机地址]\x1b[0m\r\n");
      return;
    }
    // 重连（远端关闭或连接失败后再次连接）前，先注销上一轮的 output/closed
    // 监听器。否则旧监听器仍存活，同一份远端输出会被写入终端多次。
    clearListeners();
    startedRef.current = true;
    onStatus?.("正在连接 ...", false);

    const port = Number(config.port) || 22;
    const notice = (msg) => {
      if (aliveRef.current) term.write(`\r\n\x1b[33m${msg}\x1b[0m\r\n`);
    };

    try {
      // 主机密钥首信任确认（弹窗期间 startedRef 保持 true 防止重入）。
      // 已信任主机零额外往返；未信任则探测指纹并弹窗，用户拒绝则取消连接。
      const keyOk = await ensureHostKey(config.host, port, notice);
      if (!aliveRef.current || !keyOk) {
        startedRef.current = false;
        if (aliveRef.current) onStatus?.("连接已取消", false);
        return;
      }

      const unOutput = await onOutput(sessionId, (bytes) => {
        if (aliveRef.current) term.write(bytes);
      });
      const unClosed = await onClosed(sessionId, () => {
        connectedRef.current = false;
        startedRef.current = false;
        resetCompletion();
        onStatus?.("连接已关闭", false);
        if (aliveRef.current) term.write("\r\n\x1b[33m[连接已关闭]\x1b[0m\r\n");
      });
      // 若加载期间组件已卸载，立即注销监听器，避免泄漏
      if (!aliveRef.current) {
        unOutput();
        unClosed();
        return;
      }
      unlisteners.current.push(unOutput, unClosed);

      const { cols, rows } = term;
      const connectCfg = {
        id: sessionId,
        host: config.host,
        port,
        username: config.username,
        password: config.password || "",
        cols,
        rows,
      };

      // 连接；若后端 Strict 校验发现指纹变更，弹强警告，用户确认后重试一次。
      let connected = false;
      let lastErr;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          await sshConnect(connectCfg);
          connected = true;
          break;
        } catch (err) {
          lastErr = err;
          const action = await handleHostKeyChallenge(err, config.host, port, notice);
          if (action === "retry") continue;
          if (action === "abort") {
            startedRef.current = false;
            onStatus?.("连接已取消", false);
            return;
          }
          throw err;
        }
      }
      if (!connected) throw lastErr;

      if (!aliveRef.current) return;
      connectedRef.current = true;
      onStatus?.(`已连接 ${config.username}@${config.host}`, true);
      term.focus();

      // 注入当前工作目录上报钩子：bash 用 PROMPT_COMMAND，zsh 用 precmd_functions。
      // printf 输出 OSC 1337 序列，前端注册 handler 捕获，终端本身不显示该序列。
      // 末尾 clear 清掉注入命令的回显，保持终端整洁。
      const initCmd =
        "__mshell_cwd(){ printf '\\033]1337;CurrentDir=%s\\007' \"$PWD\"; }; " +
        "if [ -n \"$BASH_VERSION\" ]; then PROMPT_COMMAND=\"__mshell_cwd${PROMPT_COMMAND:+;$PROMPT_COMMAND}\"; " +
        "elif [ -n \"$ZSH_VERSION\" ]; then precmd_functions=(__mshell_cwd $precmd_functions); " +
        "fi; __mshell_cwd; clear\r";
      injectTimerRef.current = setTimeout(() => {
        if (aliveRef.current && connectedRef.current) {
          sshWrite(sessionId, new TextEncoder().encode(initCmd)).catch(() => {});
        }
      }, 250);
    } catch (err) {
      startedRef.current = false;
      onStatus?.("连接失败", false);
      if (aliveRef.current) term.write(`\r\n\x1b[31m[连接失败] ${err}\x1b[0m\r\n`);
    }
  }

  async function doDisconnect() {
    if (!connectedRef.current) return;
    await sshDisconnect(sessionId);
    connectedRef.current = false;
    startedRef.current = false;
    resetCompletion();
    onStatus?.("已断开", false);
  }

  // 首次挂载且标记 initial 时自动连接
  useEffect(() => {
    if (initial && !startedRef.current) {
      const t = setTimeout(() => doConnect(), 60);
      return () => clearTimeout(t);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initial]);

  const quickCommands = Array.isArray(settings?.customCommands) ? settings.customCommands : [];

  return (
    <>
      <div
        ref={hostRef}
        className="terminal-host"
        onContextMenu={(e) => {
          e.preventDefault();
          setMenu({ x: e.clientX, y: e.clientY });
        }}
      />
      {active && settings?.quickCommandsEnabled !== false && (
        <div className="quick-commands" ref={quickCmdRef}>
          <button
            type="button"
            className={`quick-cmd-toggle${quickCmdOpen ? " open" : ""}`}
            title="常用命令（双击列表项发送到终端）"
            onClick={() => setQuickCmdOpen((v) => !v)}
          >
            <IconTerminal size={24} />
          </button>
          {quickCmdOpen && (
            <div className="quick-cmd-panel">
              <div className="quick-cmd-head">
                <span>常用命令</span>
                <span className="quick-cmd-hint">双击发送</span>
              </div>
              <div className="quick-cmd-list">
                {quickCommands.length === 0 ? (
                  <div className="quick-cmd-empty">暂无命令，请在「设置 → 常用命令」中添加</div>
                ) : (
                  quickCommands.map((cmd) => (
                    <div
                      key={cmd.id}
                      className="quick-cmd-item"
                      title={`双击发送：${cmd.command}`}
                      onDoubleClick={() => sendQuickCommand(cmd.command)}
                    >
                      <span className="quick-cmd-text">{cmd.command}</span>
                      {cmd.desc && <span className="quick-cmd-desc">{cmd.desc}</span>}
                    </div>
                  ))
                )}
              </div>
            </div>
          )}
        </div>
      )}
      {active && connectedRef.current && (
        <CompletionPopup
          items={suggestions}
          selectedIndex={selectedIndex}
          onPick={pickSuggestion}
          onDismiss={() => {
            resetCompletion();
            termRef.current?.focus();
          }}
        />
      )}
      {menu && (
        <div
          ref={menuRef}
          className="context-menu terminal-context-menu"
          style={{
            left: Math.max(4, Math.min(menu.x, window.innerWidth - 130)),
            top: Math.max(4, Math.min(menu.y, window.innerHeight - 90)),
          }}
        >
          <button onClick={handleCopy}><IconCopy size={12} /> 复制</button>
          <button onClick={handlePaste}><IconPaste size={12} /> 粘贴</button>
        </div>
      )}
    </>
  );
}
