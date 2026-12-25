import { useEffect, useState } from "react";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { IconClose, IconSettings, IconDownload, IconFolder, IconTerminal, IconPlus, IconTrash, IconInfo, IconSparkle } from "./Icons.jsx";
import {
  THEMES,
  CUSTOM_THEME_ID,
  CUSTOM_COLOR_KEYS,
  DEFAULT_CUSTOM_THEME,
  getTheme,
  FONT_OPTIONS,
  SESSION_TIMEOUT_OPTIONS,
  getSystemDownloadDir,
  newCommandId,
  newAiModelId,
} from "../lib/settings.js";

/**
 * 设置弹窗：左侧导航 + 右侧内容区的分栏结构。
 *
 * 五个设置页：常规设置（主题/会话有效期/字体）、命令管理、智能助手、下载、关于。
 * 全部设置项通过 onChange 即时写回 App 层 settings 并持久化（无独立“保存”按钮）。
 *
 * 编辑态设计：常用命令/AI 模型表格用 editingCell 记录正在编辑的单元格，
 * 字段值则在每次 input 时直接写入 settings——实时写入可避免失焦与删除按钮之间的闭包竞态。
 *
 * @param open     弹窗是否显示
 * @param settings 当前设置对象
 * @param onChange 设置更新回调（接收完整的新 settings 对象）
 * @param onClose  关闭弹窗
 */
const SECTIONS = [
  { key: "general", label: "常规设置", Icon: IconSettings },
  { key: "commands", label: "命令管理", Icon: IconTerminal },
  { key: "assistant", label: "智能助手", Icon: IconSparkle },
  { key: "download", label: "下载", Icon: IconDownload },
  { key: "about", label: "关于", Icon: IconInfo },
];

/** 「关于」页展示的功能亮点清单 */
const ABOUT_FEATURES = [
  "多标签终端：双击会话连接，多台服务器同时在线，切换互不干扰",
  "文件管理：通过 SFTP 浏览远程目录，支持上传、下载与拖拽上传",
  "安全校验：严格校验主机指纹，发现变更时强提醒，防范中间人攻击",
  "命令提示：内置词库、历史与自定义常用命令，支持一键发送到终端",
  "多主题：五套预设主题与自定义配色，界面与终端同步切换",
];

export default function SettingsModal({ open, settings, onChange, onClose }) {
  const [section, setSection] = useState("general");
  const [systemDir, setSystemDir] = useState("");
  // 当前正在编辑的单元格：`<id>:<field>`，点击表格单元格进入编辑态
  const [editingCell, setEditingCell] = useState(null);

  // 打开下载栏时异步解析系统默认下载目录（作为未设置时的展示值）
  useEffect(() => {
    if (open && section === "download") {
      getSystemDownloadDir().then(setSystemDir);
    }
  }, [open, section]);

  if (!open) return null;

  /** 局部更新设置：合并补丁后整体回传，由 App 层负责持久化 */
  const update = (patch) => onChange({ ...settings, ...patch });

  const commands = Array.isArray(settings.customCommands) ? settings.customCommands : [];

  // 自定义主题：基于某套预设派生，未覆盖的颜色跟随基础主题
  const customTheme = settings.customTheme || DEFAULT_CUSTOM_THEME;
  // customResolved：把自定义配色覆盖到基础预设后的最终主题，用于色块预览
  const customResolved = getTheme(CUSTOM_THEME_ID, settings);
  const updateCustom = (patch) => update({ customTheme: { ...customTheme, ...patch } });
  const updateCustomColor = (key, value) =>
    update({ customTheme: { ...customTheme, colors: { ...customTheme.colors, [key]: value } } });
  // 还原某个颜色覆盖：删掉该 key 后，它自动跟随基础预设的颜色
  const clearCustomColor = (key) => {
    const colors = { ...customTheme.colors };
    delete colors[key];
    update({ customTheme: { ...customTheme, colors } });
  };
  const resetCustom = () => update({ customTheme: { ...DEFAULT_CUSTOM_THEME, colors: {} } });

  // 单元格编辑：每次变更直接落到 settings（实时持久化），退出编辑只切换显示态。
  // 实时写入可避免失焦与删除按钮之间的状态闭包竞态。
  const changeCell = (cmd, field, value) => {
    update({
      customCommands: commands.map((c) =>
        c.id === cmd.id ? { ...c, [field]: value } : c
      ),
    });
  };

  // 添加命令后立即进入“命令”单元格的编辑态，减少一次点击
  const addCommand = () => {
    const cmd = { id: newCommandId(), command: "", desc: "" };
    update({ customCommands: [...commands, cmd] });
    setEditingCell(`${cmd.id}:command`);
  };

  const removeCommand = (id) => {
    update({ customCommands: commands.filter((c) => c.id !== id) });
    setEditingCell(null);
  };

  // 渲染一个可点击编辑的单元格（命令列 / 描述列共用）
  const renderCell = (cmd, field) => {
    const key = `${cmd.id}:${field}`;
    if (editingCell === key) {
      return (
        <input
          autoFocus
          className="cmd-cell-input"
          value={cmd[field] || ""}
          placeholder={field === "command" ? "例如：tail -f app.log" : "命令用途说明"}
          onChange={(e) => changeCell(cmd, field, e.target.value)}
          onBlur={() => setEditingCell(null)}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === "Escape") setEditingCell(null);
          }}
        />
      );
    }
    return (
      <div className="cmd-cell" title="点击编辑" onClick={() => setEditingCell(key)}>
        <span className={`cmd-cell-text${cmd[field] ? "" : " placeholder"}`}>
          {cmd[field] || (field === "command" ? "点击填写命令" : "点击填写描述")}
        </span>
      </div>
    );
  };

  // ---- 智能助手：AI 模型列表 ----
  // 接口地址按 OpenAI 兼容格式设计：云端（DeepSeek/智谱等）与本地 Ollama 共用一套配置。
  const models = Array.isArray(settings.aiModels) ? settings.aiModels : [];
  // 字段实时写入 settings（与自定义命令一致，避免失焦/删除的闭包竞态）
  const changeAiModel = (model, field, value) => {
    update({ aiModels: models.map((m) => (m.id === model.id ? { ...m, [field]: value } : m)) });
  };
  const addAiModel = () => {
    // 名称需唯一：加载时按名称去重，重名会导致后添加的模型被丢弃
    let n = models.length + 1;
    while (models.some((m) => m.name === `新模型 ${n}`)) n += 1;
    const model = {
      id: newAiModelId(),
      name: `新模型 ${n}`,
      baseUrl: "",
      apiKey: "",
      model: "",
    };
    update({
      aiModels: [...models, model],
      aiActiveModelId: settings.aiActiveModelId || model.id,
    });
  };
  const removeAiModel = (id) => {
    const next = models.filter((m) => m.id !== id);
    update({
      aiModels: next,
      // 删除当前选用项时回退到第一个，避免 aiActiveModelId 指向已删除模型（悬空 id）
      aiActiveModelId:
        settings.aiActiveModelId === id ? (next.length ? next[0].id : "") : settings.aiActiveModelId,
    });
  };
  const selectAiModel = (id) => update({ aiActiveModelId: id });

  // 下载位置展示值：用户设置优先，否则用系统默认
  const shownDir = settings.downloadDir || systemDir;

  const pickDownloadDir = async () => {
    try {
      const selected = await openDialog({ directory: true, multiple: false, title: "选择下载保存位置" });
      if (selected) update({ downloadDir: selected });
    } catch {
      // 用户取消或对话框失败，保持原值
    }
  };

  // 选择外部编辑器可执行文件；留空表示使用系统记事本
  const pickEditorPath = async () => {
    try {
      const selected = await openDialog({
        multiple: false,
        title: "选择打开远程文件的程序",
        filters: [{ name: "可执行程序", extensions: ["exe"] }],
      });
      if (selected) update({ editorPath: selected });
    } catch {
      // 用户取消或对话框失败，保持原值
    }
  };

  return (
    <div className="settings-backdrop" onClick={onClose}>
      <div className="settings-dialog" onClick={(e) => e.stopPropagation()}>
        <div className="settings-header">
          <span>设置</span>
          <button type="button" className="icon-btn" onClick={onClose} title="关闭">
            <IconClose size={16} />
          </button>
        </div>
        <div className="settings-body">
          <nav className="settings-nav">
            {SECTIONS.map(({ key, label, Icon }) => (
              <button
                key={key}
                type="button"
                className={`settings-nav-item${section === key ? " active" : ""}`}
                onClick={() => setSection(key)}
              >
                <Icon size={15} />
                <span>{label}</span>
              </button>
            ))}
          </nav>
          <div className="settings-content">
            {section === "general" && (
              <>
                <div className="settings-group-title">常规</div>

                <div className="settings-field">
                  <div className="settings-field-label">主题</div>
                  <div className="settings-field-desc">切换界面与终端的整体配色</div>
                  <div className="theme-options">
                    {[...Object.values(THEMES), {
                      id: CUSTOM_THEME_ID,
                      label: "自定义",
                      vars: customResolved.vars,
                    }].map((t) => (
                      <button
                        key={t.id}
                        type="button"
                        className={`theme-option${settings.theme === t.id ? " active" : ""}`}
                        onClick={() => update({ theme: t.id })}
                      >
                        <span className="theme-swatch">
                          <span style={{ background: t.vars["--bg-terminal"] }} />
                          <span style={{ background: t.vars["--bg-panel"] }} />
                          <span style={{ background: t.vars["--accent"] }} />
                        </span>
                        <span>{t.label}</span>
                      </button>
                    ))}
                  </div>

                  {settings.theme === CUSTOM_THEME_ID && (
                    <div className="custom-theme-editor">
                      <div className="custom-theme-row">
                        <span className="custom-theme-label">基于预设</span>
                        <select
                          className="settings-select"
                          value={customTheme.base}
                          onChange={(e) => updateCustom({ base: e.target.value })}
                        >
                          {Object.values(THEMES).map((t) => (
                            <option key={t.id} value={t.id}>{t.label}</option>
                          ))}
                        </select>
                      </div>
                      {CUSTOM_COLOR_KEYS.map(({ key, label, cssVar, xtermKey }) => {
                        const active = cssVar
                          ? customResolved.vars[cssVar]
                          : customResolved.xterm[xtermKey];
                        const overridden = Boolean(customTheme.colors?.[key]);
                        return (
                          <div className="custom-theme-row" key={key}>
                            <span className="custom-theme-label">{label}</span>
                            <input
                              type="color"
                              className="custom-theme-color"
                              value={active}
                              onChange={(e) => updateCustomColor(key, e.target.value)}
                              title={active}
                            />
                            <span className="custom-theme-hex">{active}</span>
                            {overridden && (
                              <button
                                type="button"
                                className="custom-theme-clear"
                                title="恢复为预设颜色"
                                onClick={() => clearCustomColor(key)}
                              >
                                还原
                              </button>
                            )}
                          </div>
                        );
                      })}
                      <div className="custom-theme-actions">
                        <button type="button" className="tool-btn" onClick={resetCustom}>恢复默认自定义</button>
                        <span className="custom-theme-tip">改动即时生效，未覆盖项跟随基础预设</span>
                      </div>
                    </div>
                  )}
                </div>

                <div className="settings-field">
                  <div className="settings-field-label">会话有效期</div>
                  <div className="settings-field-desc">
                    无任何按键操作超过此时长后自动断开连接（远端持续有输出不算操作；任意按键会重新计时）
                  </div>
                  <select
                    className="settings-select"
                    value={settings.sessionTimeout ?? 0}
                    onChange={(e) => update({ sessionTimeout: Number(e.target.value) })}
                  >
                    {SESSION_TIMEOUT_OPTIONS.map((o) => (
                      <option key={o.value} value={o.value}>{o.label}</option>
                    ))}
                  </select>
                </div>

                <div className="settings-field">
                  <div className="settings-field-label">文件打开方式</div>
                  <div className="settings-field-desc">
                    远程文件右键「打开」时使用的本机程序（如 Notepad++）。留空则使用系统记事本
                  </div>
                  <div className="download-dir-row">
                    <input
                      type="text"
                      className="editor-path-input"
                      value={settings.editorPath || ""}
                      placeholder="留空使用系统记事本"
                      title={settings.editorPath || ""}
                      onChange={(e) => update({ editorPath: e.target.value })}
                    />
                    <button type="button" className="tool-btn pick-dir" onClick={pickEditorPath}>
                      <IconFolder size={12} /> 选择程序
                    </button>
                    {settings.editorPath && (
                      <button
                        type="button"
                        className="tool-btn"
                        title="恢复为系统记事本"
                        onClick={() => update({ editorPath: "" })}
                      >
                        恢复默认
                      </button>
                    )}
                  </div>
                </div>

                <div className="settings-field">
                  <div className="settings-field-label">字体</div>
                  <div className="settings-field-desc">仅作用于终端文字</div>
                  <div className="settings-font-row">
                    <select
                      className="settings-select"
                      value={settings.fontFamily}
                      onChange={(e) => update({ fontFamily: e.target.value })}
                    >
                      {FONT_OPTIONS.map((f) => (
                        <option key={f.value} value={f.value}>{f.label}</option>
                      ))}
                    </select>
                    <div className="settings-size">
                      <input
                        type="number"
                        min={10}
                        max={24}
                        value={settings.fontSize}
                        onChange={(e) => {
                          const n = Number(e.target.value);
                          if (Number.isFinite(n)) {
                            update({ fontSize: Math.min(24, Math.max(10, n)) });
                          }
                        }}
                      />
                      <span>px</span>
                    </div>
                  </div>
                </div>
              </>
            )}

            {section === "assistant" && (
              <>
                <div className="settings-group-title">智能助手</div>

                <div className="settings-field">
                  <div className="settings-field-label">开启智能助手</div>
                  <div className="settings-field-desc">
                    关闭后助手入口不可用。模型可添加多个，但同一时间只能选用其中一个。
                    <br />当前仅完成配置准备，尚未接入实际调用。
                  </div>
                  <label className="settings-checkbox-row">
                    <input
                      type="checkbox"
                      checked={settings.aiEnabled}
                      onChange={(e) => update({ aiEnabled: e.target.checked })}
                    />
                    <span>启用智能助手</span>
                  </label>
                </div>

                <div className="settings-field">
                  <div className="settings-field-label">AI 模型</div>
                  <div className="settings-field-desc">
                    点击「选用」设为当前模型（单选）。接口地址填 OpenAI 兼容的 base URL，
                    例如 DeepSeek 为 https://api.deepseek.com/v1；本地 Ollama 可填 http://localhost:11434/v1。
                  </div>
                  <div className="cmd-table ai-model-table">
                    <div className="cmd-table-head ai-model-head">
                      <span>选用</span>
                      <span>名称</span>
                      <span>接口地址 (base URL)</span>
                      <span>模型 ID</span>
                      <span>API Key</span>
                      <span />
                    </div>
                    <div className="cmd-table-body">
                      {models.length === 0 ? (
                        <div className="cmd-empty">还没有 AI 模型，点击下方「添加模型」开始。</div>
                      ) : (
                        models.map((model) => (
                          <div className="cmd-table-row ai-model-row" key={model.id}>
                            <label className="ai-model-select" title="选用该模型">
                              <input
                                type="radio"
                                name="ai-active-model"
                                checked={settings.aiActiveModelId === model.id}
                                onChange={() => selectAiModel(model.id)}
                              />
                            </label>
                            <input
                              className="ai-model-cell"
                              value={model.name}
                              placeholder="模型名称"
                              onChange={(e) => changeAiModel(model, "name", e.target.value)}
                            />
                            <input
                              className="ai-model-cell"
                              value={model.baseUrl}
                              placeholder="https://api.deepseek.com/v1"
                              onChange={(e) => changeAiModel(model, "baseUrl", e.target.value)}
                            />
                            <input
                              className="ai-model-cell"
                              value={model.model}
                              placeholder="deepseek-chat"
                              onChange={(e) => changeAiModel(model, "model", e.target.value)}
                            />
                            <input
                              className="ai-model-cell"
                              type="password"
                              value={model.apiKey}
                              placeholder="本地模型可留空"
                              autoComplete="off"
                              onChange={(e) => changeAiModel(model, "apiKey", e.target.value)}
                            />
                            <button
                              type="button"
                              className="icon-btn cmd-remove"
                              title="删除该模型"
                              onClick={() => removeAiModel(model.id)}
                            >
                              <IconTrash size={13} />
                            </button>
                          </div>
                        ))
                      )}
                    </div>
                  </div>
                  <div className="cmd-table-footer">
                    <button type="button" className="tool-btn" onClick={addAiModel}>
                      <IconPlus size={13} /> 添加模型
                    </button>
                    <span className="cmd-count">共 {models.length} 个</span>
                  </div>
                </div>
              </>
            )}

            {section === "download" && (
              <>
                <div className="settings-group-title">下载</div>

                <div className="settings-field">
                  <div className="settings-field-label">下载保存位置</div>
                  <div className="settings-field-desc">
                    文件的默认下载目录{!settings.downloadDir ? "（当前使用系统默认位置）" : ""}
                  </div>
                  <div className="download-dir-row">
                    <div className="download-dir-value" title={shownDir}>
                      <IconFolder size={14} />
                      <span>{shownDir || "获取中…"}</span>
                    </div>
                    <button type="button" className="tool-btn pick-dir" onClick={pickDownloadDir}>
                      <IconFolder size={12} /> 选择位置
                    </button>
                    {settings.downloadDir && (
                      <button
                        type="button"
                        className="tool-btn"
                        title="恢复为系统默认下载位置"
                        onClick={() => update({ downloadDir: "" })}
                      >
                        恢复默认
                      </button>
                    )}
                  </div>
                </div>

                <div className="settings-field">
                  <div className="settings-field-label">下载保存提示</div>
                  <div className="settings-field-desc">
                    开启后，下载文件时会弹框确认保存位置，可临时修改后再下载
                  </div>
                  <label className="settings-checkbox-row">
                    <input
                      type="checkbox"
                      checked={settings.downloadPrompt}
                      onChange={(e) => update({ downloadPrompt: e.target.checked })}
                    />
                    <span>下载时弹框确认保存位置</span>
                  </label>
                </div>
              </>
            )}

            {section === "commands" && (
              <>
                <div className="settings-group-title">命令管理</div>
                <div className="settings-field">
                  <div className="settings-field-label">启动命令提示</div>
                  <div className="settings-field-desc">
                    开启后，终端输入时自动弹出候选（内置词库、历史与自定义命令），支持 Tab 补全、↑↓ 选择、Esc 关闭
                  </div>
                  <label className="settings-checkbox-row">
                    <input
                      type="checkbox"
                      checked={settings.completionEnabled !== false}
                      onChange={(e) => update({ completionEnabled: e.target.checked })}
                    />
                    <span>开启命令提示功能</span>
                  </label>
                </div>
                <div className="settings-field">
                  <div className="settings-field-label">启用常用命令</div>
                  <div className="settings-field-desc">
                    开启后，终端右上角显示常用命令悬浮按钮，双击列表项即可发送到命令行
                  </div>
                  <label className="settings-checkbox-row">
                    <input
                      type="checkbox"
                      checked={settings.quickCommandsEnabled !== false}
                      onChange={(e) => update({ quickCommandsEnabled: e.target.checked })}
                    />
                    <span>在终端中显示常用命令悬浮按钮</span>
                  </label>
                </div>
                <div className="settings-field">
                  <div className="settings-field-desc">
                    自定义命令会显示在终端的命令提示浮层中（标记「自定义」），优先级高于内置词库。
                    点击「命令」或「描述」单元格即可编辑，按 Enter 或点击别处结束编辑。
                  </div>
                  <div className="cmd-table">
                    <div className="cmd-table-head">
                      <span>命令</span>
                      <span>描述</span>
                      <span />
                    </div>
                    <div className="cmd-table-body">
                      {commands.length === 0 ? (
                        <div className="cmd-empty">还没有自定义命令，点击下方「添加命令」开始。</div>
                      ) : (
                        commands.map((cmd) => (
                          <div className="cmd-table-row" key={cmd.id}>
                            {renderCell(cmd, "command")}
                            {renderCell(cmd, "desc")}
                            <button
                              type="button"
                              className="icon-btn cmd-remove"
                              title="删除该命令"
                              onClick={() => removeCommand(cmd.id)}
                            >
                              <IconTrash size={13} />
                            </button>
                          </div>
                        ))
                      )}
                    </div>
                  </div>
                  <div className="cmd-table-footer">
                    <button type="button" className="tool-btn" onClick={addCommand}>
                      <IconPlus size={13} /> 添加命令
                    </button>
                    <span className="cmd-count">共 {commands.length} 条</span>
                  </div>
                </div>
              </>
            )}

            {section === "about" && (
              <>
                <div className="about-hero">
                  <div className="about-logo">m</div>
                  <div className="about-hero-text">
                    <div className="about-app-name">miao-shell</div>
                    <div className="about-slogan">轻量、专注的跨平台 SSH 终端</div>
                  </div>
                </div>

                <p className="about-intro">
                  miao-shell 基于 Tauri 2 与 React 构建，由 Rust 负责 SSH 协议与会话管理，xterm.js 渲染终端。
                  会话与设置均保存在本地，不依赖云端服务。
                </p>

                <div className="about-block-title">主要功能</div>
                <ul className="about-feature-list">
                  {ABOUT_FEATURES.map((item) => <li key={item}>{item}</li>)}
                </ul>

                <div className="about-footer">
                  <span>海内存知己，天涯若比邻</span>
                  <span>版本 {__APP_VERSION__}</span>
                </div>
              </>
            )}
          </div>
        </div>
        <div className="settings-footer">
          <button type="button" className="tool-btn" onClick={onClose}>完成</button>
        </div>
      </div>
    </div>
  );
}
