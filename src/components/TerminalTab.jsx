import { useCallback, useEffect, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebglAddon } from "@xterm/addon-webgl";
import { WebLinksAddon } from "@xterm/addon-web-links";
import "@xterm/xterm/css/xterm.css";
import { IconCopy, IconPaste, IconTerminal, IconSparkle } from "./Icons.jsx";
import CompletionPopup from "./CompletionPopup.jsx";
import AiAssistantModal from "./AiAssistantModal.jsx";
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
 * 把连接初期缓存的欢迎信息字节，转成远端 shell `printf '%b'` 可解析的转义串。
 * 逐字节编码为 \0NNN（八进制），避免欢迎信息中的引号、反斜杠、百分号、
 * ANSI 颜色序列或 UTF-8 中文字节被 shell 解析或二次转义。
 *
 * 关键：丢弃字节流里的 \r，只保留 \n。因为远端 printf 的输出经 PTY 时
 * ONLCR 会把 \n 再转成 \r\n；若缓存里已有 \r，会变成 \r\r\n 产生多余空行。
 */
function bytesToPrintfEscapes(chunks) {
  let out = "";
  for (const chunk of chunks) {
    for (const byte of chunk) {
      if (byte === 0x0d) continue; // 丢弃 \r，交给 PTY 的 ONLCR 补回
      out += "\\0" + byte.toString(8).padStart(3, "0");
    }
  }
  return out;
}

/**
 * 拼接缓存分片，并去掉末尾的 shell 提示符残片。
 * 提示符通常是最后一行且不以换行结尾，而 Last login / motd 均以换行收尾；
 * 只保留到最后一个 \n（含），避免 clear 后重放出一个多余的旧提示符。
 */
function joinBannerChunks(chunks) {
  if (!chunks.length) return [];
  const total = chunks.reduce((n, c) => n + c.length, 0);
  const all = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    all.set(c, off);
    off += c.length;
  }
  let end = all.length;
  while (end > 0 && all[end - 1] !== 0x0a) end--;
  return end > 0 ? [all.subarray(0, end)] : [];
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
  // 会话有效期：无操作自动断开的计时器（分钟转成毫秒）
  const idleTimerRef = useRef(null);
  // 写入失败是否已提示过：避免连接已死时每次按键都刷屏提示
  const writeFailedNotifiedRef = useRef(false);
  // 连接初期的欢迎信息（Last login / motd）字节分片。注入钩子会 clear 清屏，
  // 清屏前先把这些字节缓存下来，转成 shell printf 转义后随 clear 一起重放。
  const bannerChunksRef = useRef([]);
  const capturingBannerRef = useRef(false);
  // 用 ref 保存最新设置：Terminal 实例只在挂载时创建，主题/字体需动态应用而非重建
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  // 终端右键菜单状态
  const [menu, setMenu] = useState(null); // { x, y }
  const menuRef = useRef(null);

  // 全屏程序（vim/htop/less/tmux 等）会切入 alternate screen buffer：
  // 进入 CSI ?1049h / ?47h，退出 CSI ?1049l / ?47l。
  // 全屏期间禁用命令提示，否则编辑器按键会被当成命令行缓冲追踪并误弹候选浮层。
  const altScreenRef = useRef(false);
  // 当前远端工作目录：由 OSC 1337 上报，供 AI 助手生成命令时作上下文
  const cwdRef = useRef("");
  // 命令提示：lineBuffer 存当前输入行（ref 避免闭包陈旧），suggestions 驱动浮层渲染
  const lineBufferRef = useRef("");
  const suggestionsRef = useRef([]);
  const [suggestions, setSuggestions] = useState([]);
  const [selectedIndex, setSelectedIndex] = useState(0);
  // 右上角「常用命令」浮层：只在激活标签显示
  const [quickCmdOpen, setQuickCmdOpen] = useState(false);
  const quickCmdRef = useRef(null);
  // 智能助手对话框：自然语言生成命令，用户确认后才写入终端
  const [aiOpen, setAiOpen] = useState(false);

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

  // 会话有效期：启动/重置无操作断开计时器。
  // 只要 sessionTimeout > 0 且当前已连接，就重新倒计时；任意按键调用本函数重置。
  // 用 ref 保存设置，避免闭包捕获旧值；超时后主动断开并给出提示。
  const armIdleTimer = useCallback(() => {
    if (idleTimerRef.current) {
      clearTimeout(idleTimerRef.current);
      idleTimerRef.current = null;
    }
    const minutes = settingsRef.current?.sessionTimeout ?? 0;
    if (!minutes || minutes <= 0 || !connectedRef.current) return;
    idleTimerRef.current = setTimeout(() => {
      idleTimerRef.current = null;
      if (!connectedRef.current || !aliveRef.current) return;
      if (aliveRef.current) {
        termRef.current?.write(
          `\r\n\x1b[33m[会话有效期已到：${minutes} 分钟无操作，自动断开]\x1b[0m\r\n`
        );
      }
      sshDisconnect(sessionId).catch(() => {});
      connectedRef.current = false;
      startedRef.current = false;
      resetCompletionRef.current?.();
      onStatusRef.current?.("连接已关闭（会话有效期）", false);
    }, minutes * 60 * 1000);
  }, [sessionId]);

  // 用 ref 暴露最新回调，供 armIdleTimer 的延时闭包调用
  const resetCompletionRef = useRef(null);
  const onStatusRef = useRef(onStatus);
  onStatusRef.current = onStatus;

  // 清空提示状态（输入行 + 候选 + 选中项）
  const resetCompletion = useCallback(() => {
    lineBufferRef.current = "";
    suggestionsRef.current = [];
    setSuggestions([]);
    setSelectedIndex(0);
  }, []);
  resetCompletionRef.current = resetCompletion;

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

  // 写入失败处理：SSH 通道静默失效（如 NAT 回收连接）时，后端写入会 reject。
  // 此时把状态置为已断开并给出一次明确提示，避免用户对着假连接反复按键却无反应。
  const handleWriteFailure = useCallback(() => {
    if (writeFailedNotifiedRef.current) return;
    writeFailedNotifiedRef.current = true;
    connectedRef.current = false;
    startedRef.current = false;
    if (idleTimerRef.current) {
      clearTimeout(idleTimerRef.current);
      idleTimerRef.current = null;
    }
    resetCompletionRef.current?.();
    onStatusRef.current?.("连接已失效，请重新连接", false);
    if (aliveRef.current) {
      termRef.current?.write(
        "\r\n\x1b[31m[连接已失效：按键无法送达，请点击「连接」重试]\x1b[0m\r\n"
      );
    }
  }, []);

  // onData 的命令提示处理逻辑。用 ref 保存最新实现，供 mount 时注册的
  // onData 闭包调用，避免闭包捕获到过期的 state/ref。
  const completionApiRef = useRef(null);
  completionApiRef.current = {
    handleData(data) {
      // 全屏程序占用屏幕时，所有按键原样转发远端，不做任何提示处理
      if (altScreenRef.current) return false;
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
      // 任意按键视为用户操作，重置会话有效期计时器
      armIdleTimer();
      // 命令提示：返回 true 表示该按键已被浮层消费，不转发远端
      const consumed = completionApiRef.current?.handleData(data);
      if (consumed) return;
      sshWrite(sessionId, new TextEncoder().encode(data)).catch(handleWriteFailure);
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
      if (data.startsWith("CurrentDir=")) {
        const dir = data.slice("CurrentDir=".length);
        cwdRef.current = dir;
        if (onCwdRef.current) onCwdRef.current(dir);
        return true;
      }
      return false;
    });

    // 检测 alternate screen buffer 切换，判断 vim/htop/less 等全屏程序。
    // 进入：CSI ?1049h（或旧式 ?47h）；退出：CSI ?1049l（或 ?47l）。
    // xterm 的 CSI handler 参数带前缀 '?'，通过 prefix 字段匹配；返回 false
    // 让 xterm 继续按原样处理该序列，不干扰终端自身状态。
    const altScreenEnter = term.parser.registerCsiHandler(
      { prefix: "?", final: "h" },
      (params) => {
        if (params.some((p) => p === 1049 || p === 47)) {
          altScreenRef.current = true;
          resetCompletion();
        }
        return false;
      }
    );
    const altScreenExit = term.parser.registerCsiHandler(
      { prefix: "?", final: "l" },
      (params) => {
        if (params.some((p) => p === 1049 || p === 47)) {
          altScreenRef.current = false;
          resetCompletion();
        }
        return false;
      }
    );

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
          // 会话有效期可能变更：按新设置重新武装（或取消）
          armIdleTimer();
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
      if (idleTimerRef.current) {
        clearTimeout(idleTimerRef.current);
        idleTimerRef.current = null;
      }
      cwdOsc.dispose();
      altScreenEnter.dispose();
      altScreenExit.dispose();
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

  // 智能助手：把 AI 生成的命令写入终端命令行（不自动回车，保留用户最终执行权）
  const sendAiCommand = (command) => {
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
    // 重连时重置全屏状态与输入缓冲：上次可能因全屏程序异常退出未收到 ?1049l
    altScreenRef.current = false;
    writeFailedNotifiedRef.current = false;
    resetCompletion();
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

      // clear 之前先缓存欢迎信息字节；注入钩子执行 clear 后用 printf 原样重放
      bannerChunksRef.current = [];
      capturingBannerRef.current = true;
      const unOutput = await onOutput(sessionId, (bytes) => {
        if (capturingBannerRef.current) bannerChunksRef.current.push(bytes);
        if (aliveRef.current) term.write(bytes);
      });
      const unClosed = await onClosed(sessionId, () => {
        connectedRef.current = false;
        startedRef.current = false;
        if (idleTimerRef.current) {
          clearTimeout(idleTimerRef.current);
          idleTimerRef.current = null;
        }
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
      // 连接成功后立即开始会话有效期倒计时
      armIdleTimer();

      // 注入当前工作目录上报钩子：bash 用 PROMPT_COMMAND，zsh 用 precmd_functions。
      // printf 输出 OSC 1337 序列，前端注册 handler 捕获，终端本身不显示该序列。
      // clear 清掉注入命令回显后，用 printf 把 clear 前缓存的欢迎信息重放出来，
      // 顺序为：清屏 → 欢迎信息 → shell 新提示符，与直接 ssh 登录一致。
      const initCmdBase =
        "__mshell_cwd(){ printf '\\033]1337;CurrentDir=%s\\007' \"$PWD\"; }; " +
        "if [ -n \"$BASH_VERSION\" ]; then PROMPT_COMMAND=\"__mshell_cwd${PROMPT_COMMAND:+;$PROMPT_COMMAND}\"; " +
        "elif [ -n \"$ZSH_VERSION\" ]; then precmd_functions=(__mshell_cwd $precmd_functions); " +
        "fi; __mshell_cwd; clear";
      injectTimerRef.current = setTimeout(() => {
        if (!aliveRef.current || !connectedRef.current) return;
        // 注入前停止缓存：此刻欢迎信息已收齐，避免把命令回显也缓存进去
        capturingBannerRef.current = false;
        const escapes = bytesToPrintfEscapes(joinBannerChunks(bannerChunksRef.current));
        bannerChunksRef.current = [];
        // PTY canonical 行上限通常 4096 字节，转义串过长会截断整条命令，
        // 导致连 cwd 钩子都注入失败。超限时放弃重放，仅执行 clear。
        const replay = escapes.length > 2800 ? "" : escapes;
        const enc = new TextEncoder();

        // 先关回显，再发长命令：否则这段注入命令（含欢迎信息转义）会被 PTY
        // 回显出来，在 clear 生效前"闪"一下。stty -echo 这条短命令的回显会被
        // 随后的 clear 一起清掉；末尾 stty echo 恢复用户输入回显。
        // 两步之间留 80ms 让 shell 执行 stty；失败时降级为直接注入（仍会回显）。
        sshWrite(sessionId, enc.encode("stty -echo 2>/dev/null\r"))
          .catch(() => {})
          .then(() => new Promise((resolve) => setTimeout(resolve, 80)))
          .then(() => {
            if (!aliveRef.current || !connectedRef.current) return;
            const initCmd = initCmdBase + (replay ? `; printf '%b' '${replay}'` : "") + "; stty echo\r";
            sshWrite(sessionId, enc.encode(initCmd)).catch(() => {});
          });
      }, 250);
    } catch (err) {
      startedRef.current = false;
      capturingBannerRef.current = false;
      bannerChunksRef.current = [];
      if (idleTimerRef.current) {
        clearTimeout(idleTimerRef.current);
        idleTimerRef.current = null;
      }
      onStatus?.("连接失败", false);
      if (aliveRef.current) term.write(`\r\n\x1b[31m[连接失败] ${err}\x1b[0m\r\n`);
    }
  }

  async function doDisconnect() {
    if (!connectedRef.current) return;
    if (idleTimerRef.current) {
      clearTimeout(idleTimerRef.current);
      idleTimerRef.current = null;
    }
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
      {active && settings?.aiEnabled && (
        <div className="ai-assistant-launch">
          <button
            type="button"
            className="ai-assistant-toggle"
            title="智能助手（自然语言生成命令）"
            onClick={() => setAiOpen(true)}
          >
            <IconSparkle size={24} />
          </button>
        </div>
      )}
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
      <AiAssistantModal
        open={aiOpen}
        settings={settings}
        cwd={cwdRef.current}
        onClose={() => setAiOpen(false)}
        onSend={sendAiCommand}
      />
    </>
  );
}
