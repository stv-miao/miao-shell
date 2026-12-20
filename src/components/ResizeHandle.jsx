import { useEffect, useRef, useState } from "react";

/**
 * 通用拖动分隔条。
 * direction: "vertical"  -> 竖直条，左右拖动，改变宽度（col-resize）
 *            "horizontal" -> 水平条，上下拖动，改变高度（row-resize）
 * value   : 当前被控制的尺寸（px）
 * onChange: (nextValue) => void
 * invert  : true 表示向左/向上拖动时尺寸增大（用于底部/右侧面板）
 * min/max : 尺寸边界（px）
 */
export default function ResizeHandle({
  direction = "vertical",
  value,
  onChange,
  invert = false,
  min = 0,
  max = Infinity,
}) {
  const startRef = useRef(null);
  const [dragging, setDragging] = useState(false);
  const isVertical = direction === "vertical";

  useEffect(() => {
    if (!dragging) return;

    const onMove = (ev) => {
      const s = startRef.current;
      if (!s) return;
      const pos = s.axis === "x" ? ev.clientX : ev.clientY;
      const delta = (pos - s.pos) * (invert ? -1 : 1);
      const next = Math.min(max, Math.max(min, s.value + delta));
      onChange(next);
    };
    const onUp = () => {
      startRef.current = null;
      setDragging(false);
      document.body.style.userSelect = "";
      document.body.style.cursor = "";
    };

    document.body.style.userSelect = "none";
    document.body.style.cursor = isVertical ? "col-resize" : "row-resize";
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    return () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      document.body.style.userSelect = "";
      document.body.style.cursor = "";
    };
  }, [dragging, invert, isVertical, min, max, onChange]);

  const handleDown = (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    startRef.current = {
      axis: isVertical ? "x" : "y",
      pos: isVertical ? e.clientX : e.clientY,
      value,
    };
    setDragging(true);
  };

  // 键盘可访问性：方向键微调
  const handleKeyDown = (e) => {
    const step = 16;
    if (isVertical && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
      e.preventDefault();
      const d = e.key === "ArrowRight" ? step : -step;
      onChange(Math.min(max, Math.max(min, value + d)));
    } else if (!isVertical && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
      e.preventDefault();
      const d = invert
        ? e.key === "ArrowUp"
          ? step
          : -step
        : e.key === "ArrowDown"
          ? step
          : -step;
      onChange(Math.min(max, Math.max(min, value + d)));
    }
  };

  return (
    <div
      className={`resize-handle resize-${direction}${dragging ? " dragging" : ""}`}
      onMouseDown={handleDown}
      onKeyDown={handleKeyDown}
      role="separator"
      aria-orientation={isVertical ? "vertical" : "horizontal"}
      tabIndex={0}
      title={isVertical ? "拖动调整宽度" : "拖动调整高度"}
    />
  );
}
