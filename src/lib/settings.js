import { downloadDir } from "@tauri-apps/api/path";

const SETTINGS_KEY = "miao-shell-settings";

const MAX_CUSTOM_COMMANDS = 200;
const MAX_COMMAND_LEN = 200;
const MAX_DESC_LEN = 200;

/** 生成自定义命令条目的稳定 id（编辑/删除时用于定位行） */
export const newCommandId = () =>
  `cmd-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;

/**
 * 规范化自定义命令：过滤非法项、按命令去重、限量。
 * localStorage 中的损坏数据不会污染提示词库。
 */
function normalizeCustomCommands(value) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  const out = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const command = typeof item.command === "string" ? item.command.trim() : "";
    const desc = typeof item.desc === "string" ? item.desc.trim() : "";
    if (!command || command.length > MAX_COMMAND_LEN || seen.has(command)) continue;
    if (desc.length > MAX_DESC_LEN) continue;
    seen.add(command);
    out.push({
      id: typeof item.id === "string" && item.id ? item.id : newCommandId(),
      command,
      desc,
    });
    if (out.length >= MAX_CUSTOM_COMMANDS) break;
  }
  return out;
}

// 主题单一数据源：vars 驱动 WebView 的 CSS 变量，xterm 驱动终端配色。
export const THEMES = {
  dark: {
    id: "dark",
    label: "深色",
    vars: {
      "--bg-app": "#18191d", "--bg-panel": "#202126", "--bg-elevated": "#27282e",
      "--bg-hover": "#2e3037", "--bg-active": "#353842", "--bg-input": "#1b1c21",
      "--bg-terminal": "#1e1e1e", "--border": "#32343c", "--border-subtle": "#292b32",
      "--text": "#dfe3ea", "--text-dim": "#969dab", "--text-faint": "#676e7d",
      "--accent": "#4c8dff", "--accent-hover": "#3d7ae8",
      "--accent-soft": "rgba(76, 141, 255, 0.14)", "--accent-border": "rgba(76, 141, 255, 0.45)",
      "--success": "#4ec9a0", "--danger": "#f0616d", "--danger-hover": "#d94b57", "--warning": "#e8b84b",
    },
    xterm: {
      background: "#1e1e1e", foreground: "#d4d4d4", cursor: "#aeafad", selectionBackground: "#264f78",
      black: "#1e1e1e", red: "#f14c4c", green: "#23d18b", yellow: "#f5f543",
      blue: "#3b8eea", magenta: "#d670d6", cyan: "#29b8db", white: "#d4d4d4",
    },
  },
  light: {
    id: "light",
    label: "浅色",
    vars: {
      "--bg-app": "#f0f2f5", "--bg-panel": "#ffffff", "--bg-elevated": "#ffffff",
      "--bg-hover": "#e9ecf1", "--bg-active": "#dde2e9", "--bg-input": "#f7f8fa",
      "--bg-terminal": "#ffffff", "--border": "#d5dae2", "--border-subtle": "#e6e9ee",
      "--text": "#1f2329", "--text-dim": "#5b6472", "--text-faint": "#8a93a2",
      "--accent": "#2f6fe4", "--accent-hover": "#255fc9",
      "--accent-soft": "rgba(47, 111, 228, 0.12)", "--accent-border": "rgba(47, 111, 228, 0.4)",
      "--success": "#1a9c6b", "--danger": "#d63b4a", "--danger-hover": "#c02f3d", "--warning": "#c8912a",
    },
    xterm: {
      background: "#ffffff", foreground: "#1f2329", cursor: "#1f2329", selectionBackground: "#c8dafc",
      black: "#1f2329", red: "#c52828", green: "#1a9c6b", yellow: "#a87b00",
      blue: "#2f6fe4", magenta: "#a03bb0", cyan: "#0e8a9c", white: "#5b6472",
    },
  },
  warm: {
    id: "warm",
    label: "护眼",
    vars: {
      "--bg-app": "#e8e2d0", "--bg-panel": "#f2ecdb", "--bg-elevated": "#f7f2e3",
      "--bg-hover": "#e5dcc4", "--bg-active": "#d8cdb0", "--bg-input": "#f5efdd",
      "--bg-terminal": "#f7f1de", "--border": "#c9bfa4", "--border-subtle": "#d8cfb6",
      "--text": "#3b3527", "--text-dim": "#6b624c", "--text-faint": "#9a9076",
      "--accent": "#8a6d3b", "--accent-hover": "#75592c",
      "--accent-soft": "rgba(138, 109, 59, 0.16)", "--accent-border": "rgba(138, 109, 59, 0.45)",
      "--success": "#5c7d3a", "--danger": "#b5503c", "--danger-hover": "#9c4030", "--warning": "#a8791f",
    },
    xterm: {
      background: "#f7f1de", foreground: "#3b3527", cursor: "#5c4a28", selectionBackground: "#d8c89a",
      black: "#3b3527", red: "#b5503c", green: "#5c7d3a", yellow: "#9a7a10",
      blue: "#5a7fa8", magenta: "#8a5a9c", cyan: "#3c8a8a", white: "#6b624c",
    },
  },
  nord: {
    id: "nord",
    label: "极光",
    vars: {
      "--bg-app": "#2e3440", "--bg-panel": "#3b4252", "--bg-elevated": "#434c5e",
      "--bg-hover": "#4c566a", "--bg-active": "#5c677c", "--bg-input": "#292e39",
      "--bg-terminal": "#2e3440", "--border": "#4c566a", "--border-subtle": "#3b4252",
      "--text": "#eceff4", "--text-dim": "#d8dee9", "--text-faint": "#8f9bb3",
      "--accent": "#88c0d0", "--accent-hover": "#7cb0c0",
      "--accent-soft": "rgba(136, 192, 208, 0.14)", "--accent-border": "rgba(136, 192, 208, 0.45)",
      "--success": "#a3be8c", "--danger": "#bf616a", "--danger-hover": "#a95058", "--warning": "#ebcb8b",
    },
    xterm: {
      background: "#2e3440", foreground: "#d8dee9", cursor: "#d8dee9", selectionBackground: "#434c5e",
      black: "#3b4252", red: "#bf616a", green: "#a3be8c", yellow: "#ebcb8b",
      blue: "#81a1c1", magenta: "#b48ead", cyan: "#88c0d0", white: "#e5e9f0",
    },
  },
  solarized: {
    id: "solarized",
    label: "深海",
    vars: {
      "--bg-app": "#002b36", "--bg-panel": "#073642", "--bg-elevated": "#0d4250",
      "--bg-hover": "#155463", "--bg-active": "#1c6474", "--bg-input": "#04313d",
      "--bg-terminal": "#002b36", "--border": "#1a4a58", "--border-subtle": "#0d3b46",
      "--text": "#eee8d5", "--text-dim": "#93a1a1", "--text-faint": "#657b83",
      "--accent": "#2aa198", "--accent-hover": "#238f87",
      "--accent-soft": "rgba(42, 161, 152, 0.14)", "--accent-border": "rgba(42, 161, 152, 0.45)",
      "--success": "#859900", "--danger": "#dc322f", "--danger-hover": "#c42b28", "--warning": "#b58900",
    },
    xterm: {
      background: "#002b36", foreground: "#839496", cursor: "#93a1a1", selectionBackground: "#134452",
      black: "#073642", red: "#dc322f", green: "#859900", yellow: "#b58900",
      blue: "#268bd2", magenta: "#d33682", cyan: "#2aa198", white: "#eee8d5",
    },
  },
};

export const CUSTOM_THEME_ID = "custom";

/** 自定义主题可覆盖的关键色：cssVar 驱动界面，xtermKey 驱动终端 */
export const CUSTOM_COLOR_KEYS = [
  { key: "bgTerminal", label: "终端背景", cssVar: "--bg-terminal", xtermKey: "background" },
  { key: "text", label: "终端文字", cssVar: "--text", xtermKey: "foreground" },
  { key: "accent", label: "强调色", cssVar: "--accent" },
  { key: "cursor", label: "光标", xtermKey: "cursor" },
  { key: "selection", label: "选中区域", xtermKey: "selectionBackground" },
];

export const DEFAULT_CUSTOM_THEME = { base: "dark", colors: {} };

const HEX_COLOR = /^#[0-9a-f]{6}$/i;

/** 把 hex 颜色与另一颜色按比例混合，t=0 返回原色，t=1 返回目标色 */
function mixHex(hex, target, t) {
  const h = HEX_COLOR.test(hex || "") ? hex : null;
  const g = HEX_COLOR.test(target || "") ? target : null;
  if (!h || !g) return hex;
  const a = [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
  const b = [1, 3, 5].map((i) => parseInt(g.slice(i, i + 2), 16));
  return "#" + a.map((v, i) => Math.round(v * (1 - t) + b[i] * t).toString(16).padStart(2, "0")).join("");
}

function hexToRgba(hex, alpha) {
  if (!HEX_COLOR.test(hex || "")) return hex;
  const n = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  return `rgba(${n[0]}, ${n[1]}, ${n[2]}, ${alpha})`;
}

/** 规范化自定义主题：只保留合法 hex 覆盖值与合法 base，脏数据不会污染渲染 */
function normalizeCustomTheme(value) {
  if (!value || typeof value !== "object") return { ...DEFAULT_CUSTOM_THEME, colors: {} };
  const base = THEMES[value.base] ? value.base : DEFAULT_CUSTOM_THEME.base;
  const colors = {};
  const raw = value.colors && typeof value.colors === "object" ? value.colors : {};
  for (const { key } of CUSTOM_COLOR_KEYS) {
    if (HEX_COLOR.test(raw[key] || "")) colors[key] = raw[key].toLowerCase();
  }
  return { base, colors };
}

/** 基于某套预设派生自定义主题：覆盖关键色，并让强调色族 / 文字层级保持协调 */
function buildCustomTheme(custom) {
  const cfg = normalizeCustomTheme(custom);
  const base = THEMES[cfg.base];
  const theme = {
    id: CUSTOM_THEME_ID,
    label: "自定义",
    vars: { ...base.vars },
    xterm: { ...base.xterm },
  };
  for (const { key, cssVar, xtermKey } of CUSTOM_COLOR_KEYS) {
    const value = cfg.colors[key];
    if (!value) continue;
    if (cssVar) theme.vars[cssVar] = value;
    if (xtermKey) theme.xterm[xtermKey] = value;
  }
  // 强调色一改，hover / 半透明 / 边框同步派生，避免局部配色失衡
  if (cfg.colors.accent) {
    const accent = cfg.colors.accent;
    theme.vars["--accent-hover"] = mixHex(accent, "#000000", 0.16);
    theme.vars["--accent-soft"] = hexToRgba(accent, 0.14);
    theme.vars["--accent-border"] = hexToRgba(accent, 0.45);
  }
  // 终端文字一改，界面文字层级跟着偏移，保持可读性
  if (cfg.colors.text) {
    const bg = cfg.colors.bgTerminal || base.vars["--bg-terminal"];
    theme.vars["--text-dim"] = mixHex(cfg.colors.text, bg, 0.32);
    theme.vars["--text-faint"] = mixHex(cfg.colors.text, bg, 0.55);
  }
  return theme;
}

/** 统一主题解析入口：预设直接查表，自定义走派生 */
export function getTheme(themeId, settings) {
  if (themeId === CUSTOM_THEME_ID) return buildCustomTheme(settings?.customTheme);
  return THEMES[themeId] || THEMES.dark;
}

export const FONT_OPTIONS = [
  { label: "系统默认 (Cascadia)", value: "Cascadia Code, Consolas, Menlo, monospace" },
  { label: "Consolas", value: 'Consolas, "Courier New", monospace' },
  { label: "JetBrains Mono", value: '"JetBrains Mono", Consolas, monospace' },
  { label: "等宽通用", value: 'Menlo, Monaco, "Courier New", monospace' },
];

export const DEFAULT_SETTINGS = {
  theme: "dark",
  customTheme: { ...DEFAULT_CUSTOM_THEME, colors: {} },
  fontFamily: FONT_OPTIONS[0].value,
  fontSize: 14,
  // 下载保存位置：空串表示使用系统默认下载目录（首次显示时异步解析填入）
  downloadDir: "",
  // 下载保存提示：勾选后下载时会先弹出确认框让用户确认/修改保存位置
  downloadPrompt: false,
  // 用户自定义常用命令：{ id, command, desc }[]，参与终端命令提示
  customCommands: [],
  // 是否启用常用命令：关闭后终端右上角的悬浮按钮不再显示
  quickCommandsEnabled: true,
};

/** 获取系统默认下载目录，失败时回退到空串 */
export async function getSystemDownloadDir() {
  try {
    return await downloadDir();
  } catch {
    return "";
  }
}

export function loadSettings() {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (!raw) return { ...DEFAULT_SETTINGS };
    const data = JSON.parse(raw);
    return {
      theme: THEMES[data.theme] || data.theme === CUSTOM_THEME_ID
        ? data.theme
        : DEFAULT_SETTINGS.theme,
      customTheme: normalizeCustomTheme(data.customTheme),
      fontFamily:
        typeof data.fontFamily === "string" && data.fontFamily
          ? data.fontFamily
          : DEFAULT_SETTINGS.fontFamily,
      fontSize: Number.isFinite(data.fontSize)
        ? Math.min(24, Math.max(10, Math.round(data.fontSize)))
        : DEFAULT_SETTINGS.fontSize,
      downloadDir: typeof data.downloadDir === "string" ? data.downloadDir : DEFAULT_SETTINGS.downloadDir,
      downloadPrompt:
        typeof data.downloadPrompt === "boolean"
          ? data.downloadPrompt
          : DEFAULT_SETTINGS.downloadPrompt,
      customCommands: normalizeCustomCommands(data.customCommands),
      quickCommandsEnabled:
        typeof data.quickCommandsEnabled === "boolean"
          ? data.quickCommandsEnabled
          : DEFAULT_SETTINGS.quickCommandsEnabled,
    };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export function saveSettings(settings) {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  } catch {
    // 忽略存储失败
  }
}

/** 把主题 CSS 变量写到根元素，返回该主题的 xterm 配色（自定义主题需传 settings） */
export function applyThemeVars(themeId, settings) {
  const theme = getTheme(themeId, settings);
  const root = document.documentElement;
  for (const [key, value] of Object.entries(theme.vars)) {
    root.style.setProperty(key, value);
  }
  return theme.xterm;
}
