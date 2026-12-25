import { useEffect, useRef, useState } from "react";
import { IconSparkle, IconClose, IconRefresh, IconTerminal } from "./Icons.jsx";
import { aiGenerateCommand } from "../lib/ssh.js";

/**
 * 解析当前选中的 AI 模型：优先 aiActiveModelId，缺省取第一个。
 */
function activeModel(settings) {
  const models = Array.isArray(settings?.aiModels) ? settings.aiModels : [];
  if (!models.length) return null;
  return models.find((m) => m.id === settings.aiActiveModelId) || models[0];
}

/**
 * 危险命令识别：命中后要求二次确认，防止 AI 误生成破坏性命令时一键执行。
 * 只做保守匹配（宁可多提示），针对常见的高危模式。
 */
function isDangerous(cmd) {
  const s = (cmd || "").toLowerCase();
  const patterns = [
    /\brm\s+(-[a-z]*\s+)*-?[rRfF]{1,2}\b/, // rm -rf / rm -fr
    /\bmkfs\b/,
    /\bdd\s+if=/,
    /\bshred\b/,
    /\b(format|fdisk|parted)\b/,
    />\s*\/dev\/(sd|nvme|hd)/, // 直接写块设备
    /\b(chmod|chown)\s+(-r\s+)?777\s+\//,
    /:\(\)\{.*\|.*:\(\)/, // fork bomb
    /\bcurl\b[^\n]*\|\s*(ba)?sh\b/, // curl | sh
    /\bwget\b[^\n]*\|\s*(ba)?sh\b/,
  ];
  return patterns.some((p) => p.test(s));
}

/**
 * AI 助手对话框：
 * 1. 用户输入自然语言 → 后端代理 LLM 生成一条 shell 命令
 * 2. 生成结果先展示，用户可重新生成
 * 3. 「执行闸门」——绝不自动执行；用户点「发送到终端」才写入命令行，
 *    且仍不自动回车（与常用命令一致，保留编辑权）；危险命令需二次确认。
 */
export default function AiAssistantModal({ open, settings, cwd, env, onClose, onSend }) {
  const [prompt, setPrompt] = useState("");
  const [status, setStatus] = useState("idle"); // idle | loading | done | error
  const [command, setCommand] = useState("");
  const [error, setError] = useState("");
  const [dangerAck, setDangerAck] = useState(false);
  // 拖动后的位置：null 表示用默认右下角定位；{left, top} 为绝对像素位置
  const [pos, setPos] = useState(null);
  const inputRef = useRef(null);
  const busyRef = useRef(false);
  const dockRef = useRef(null);
  const dragRef = useRef(null);

  const model = activeModel(settings);
  const dangerous = isDangerous(command);

  // 打开时聚焦输入框并重置状态
  useEffect(() => {
    if (!open) return;
    setError("");
    setDangerAck(false);
    const t = setTimeout(() => inputRef.current?.focus(), 30);
    return () => clearTimeout(t);
  }, [open]);

  if (!open) return null;

  const generate = async () => {
    if (busyRef.current) return;
    if (!prompt.trim()) {
      setError("请输入你想做的事情");
      setStatus("error");
      return;
    }
    if (!model) {
      setError("未配置 AI 模型，请先到「设置 → 智能助手」添加并选择模型");
      setStatus("error");
      return;
    }
    busyRef.current = true;
    setStatus("loading");
    setError("");
    setCommand("");
    setDangerAck(false);
    try {
      const cmd = await aiGenerateCommand({
        baseUrl: model.baseUrl,
        apiKey: model.apiKey,
        model: model.model,
        prompt: prompt.trim(),
        cwd: cwd || "",
        env: env || "",
      });
      setCommand(cmd);
      setStatus("done");
    } catch (e) {
      setError(typeof e === "string" ? e : e?.message || "生成失败，请重试");
      setStatus("error");
    } finally {
      busyRef.current = false;
    }
  };

  // 用户确认后才写入终端；不自动回车，保留用户编辑与最终执行权。
  // 发送后弹框保持打开（右下角非模态浮层），方便与终端来回协作；只清空结果以便继续提问。
  const send = () => {
    if (!command || (dangerous && !dangerAck)) return;
    onSend(command);
    setPrompt("");
    setCommand("");
    setDangerAck(false);
    setError("");
    setStatus("idle");
  };

  const onKeyDown = (e) => {
    // Ctrl/Cmd + Enter 生成
    if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
      e.preventDefault();
      generate();
    }
    // 非模态浮层：不再用 ESC 关闭，避免终端里按 ESC 误伤弹框状态
  };

  // ---- 标题栏拖拽：把浮层拖到不遮挡内容的位置 ----
  const onDragStart = (e) => {
    // 忽略关闭按钮等操作控件
    if (e.target.closest("button")) return;
    const dock = dockRef.current;
    if (!dock) return;
    const rect = dock.getBoundingClientRect();
    // 首次拖动：把 right/bottom 定位固化为 left/top，避免与默认值冲突
    if (pos === null) {
      dock.style.left = `${rect.left}px`;
      dock.style.top = `${rect.top}px`;
      dock.style.right = "auto";
      dock.style.bottom = "auto";
    }
    dragRef.current = {
      startX: e.clientX,
      startY: e.clientY,
      originLeft: rect.left,
      originTop: rect.top,
    };
    e.currentTarget.setPointerCapture?.(e.pointerId);
    e.preventDefault();
  };

  const onDragMove = (e) => {
    const drag = dragRef.current;
    const dock = dockRef.current;
    if (!drag || !dock) return;
    const rect = dock.getBoundingClientRect();
    // 限制在视口内，至少保留 8px 可见边距
    const maxLeft = Math.max(8, window.innerWidth - rect.width - 8);
    const maxTop = Math.max(8, window.innerHeight - rect.height - 8);
    const nextLeft = Math.min(Math.max(8, drag.originLeft + e.clientX - drag.startX), maxLeft);
    const nextTop = Math.min(Math.max(8, drag.originTop + e.clientY - drag.startY), maxTop);
    dock.style.left = `${nextLeft}px`;
    dock.style.top = `${nextTop}px`;
  };

  const onDragEnd = (e) => {
    if (!dragRef.current) return;
    dragRef.current = null;
    e.currentTarget.releasePointerCapture?.(e.pointerId);
    // 松手后把最终位置落入 state，关闭再打开时仍保留
    const dock = dockRef.current;
    if (dock) {
      setPos({ left: dock.style.left, top: dock.style.top });
    }
  };

  return (
    <div
      className="ai-dock"
      ref={dockRef}
      style={pos ? { left: pos.left, top: pos.top, right: "auto", bottom: "auto" } : undefined}
    >
      <div className="modal ai-modal" onKeyDown={onKeyDown}>
        <div
          className="modal-header ai-drag-handle"
          onPointerDown={onDragStart}
          onPointerMove={onDragMove}
          onPointerUp={onDragEnd}
          onPointerCancel={onDragEnd}
          title="拖动标题栏可移动窗口"
        >
          <span className="ai-modal-title"><IconSparkle size={15} /> 智能助手</span>
          <button className="icon-btn" onClick={onClose} title="关闭"><IconClose size={15} /></button>
        </div>
        <div className="modal-body ai-modal-body">
          <label>
            <span className="field-label">描述你想做的事情</span>
            <textarea
              ref={inputRef}
              className="ai-prompt-input"
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              placeholder="例如：查找当前目录下所有大于 100MB 的日志文件并按大小排序"
              rows={3}
              disabled={status === "loading"}
            />
          </label>
          <div className="ai-model-line">
            <span className="ai-model-label">使用模型</span>
            <span className="ai-model-name">{model ? model.name : "未配置"}</span>
            {cwd && <span className="ai-cwd" title={cwd}>目录: {cwd}</span>}
            {env && <span className="ai-env" title={env}>系统: {env.split("；")[0]}</span>}
          </div>

          {/* 命令区常驻预留：高度固定，生成前后不撑高浮层；内容在内部滚动 */}
          <div className="ai-result-slot">
            {status === "done" ? (
              <div className="ai-result">
                <div className="ai-result-head">生成的命令 <span>（不会自动执行）</span></div>
                <pre className="ai-command">{command}</pre>
                {dangerous && (
                  <label className="ai-danger-ack">
                    <input
                      type="checkbox"
                      checked={dangerAck}
                      onChange={(e) => setDangerAck(e.target.checked)}
                    />
                    <span>该命令可能被识别为危险操作，我已确认要发送到终端</span>
                  </label>
                )}
              </div>
            ) : (
              <div className="ai-result-placeholder">
                {status === "loading" ? "正在生成命令…" : "生成的命令会显示在这里"}
              </div>
            )}
          </div>

          {/* 错误提示位于命令下方，常驻固定高度，长文本内部滚动 */}
          <div className="ai-error-slot">
            {status === "error" && <div className="modal-error">{error}</div>}
          </div>
        </div>
        <div className="modal-footer ai-modal-footer">
          <button className="btn-secondary" onClick={onClose}>取消</button>
          {status === "done" && (
            <button className="btn-secondary" onClick={generate} disabled={status === "loading"}>
              <IconRefresh size={13} /> 重新生成
            </button>
          )}
          {status === "done" ? (
            <button
              className="btn-primary"
              onClick={send}
              disabled={dangerous && !dangerAck}
              title="写入终端命令行，不自动回车"
            >
              <IconTerminal size={14} /> 发送到终端
            </button>
          ) : (
            <button className="btn-primary" onClick={generate} disabled={status === "loading"}>
              {status === "loading" ? <span className="ai-spinner" /> : <IconSparkle size={14} />}
              {status === "loading" ? "生成中…" : "生成命令"}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
