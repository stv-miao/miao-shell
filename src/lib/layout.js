const LAYOUT_KEY = "miaoshell.layout";

/** 读取面板尺寸；损坏或缺失时返回 null 交给调用方用默认值。 */
export function loadLayout() {
  try {
    const raw = localStorage.getItem(LAYOUT_KEY);
    if (!raw) return {};
    const data = JSON.parse(raw);
    return {
      leftWidth: Number.isFinite(data.leftWidth) ? data.leftWidth : undefined,
      fileHeight: Number.isFinite(data.fileHeight) ? data.fileHeight : undefined,
    };
  } catch {
    return {};
  }
}

/** 保存面板尺寸。 */
export function saveLayout(layout) {
  try {
    localStorage.setItem(LAYOUT_KEY, JSON.stringify(layout));
  } catch {
    // 存储不可用（隐私模式等）时静默忽略，不影响功能
  }
}
