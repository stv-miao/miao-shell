import { useEffect, useRef, useState } from "react";
import { IconPlus, IconFolder, IconChevronDown, IconChevronRight, IconServer, IconPlay, IconClose, IconEdit } from "./Icons.jsx";

/**
 * 左侧会话管理树：按 group 分组展示所有已保存的 SSH 会话。
 *
 * 交互：
 * - 双击会话 → 连接；单击分组标题 → 折叠/展开。
 * - 右键会话 → 弹出上下文菜单（连接 / 编辑 / 删除），菜单会钳制在视口内。
 * - 菜单在点击别处或按 Esc 时关闭（见下方 effect）。
 *
 * @param sessions         会话数组，每项含 { id, name, group, username, host, ... }
 * @param activeId         当前激活会话 id（用于高亮）
 * @param onConnectSession 连接指定会话
 * @param onEdit           编辑指定会话
 * @param onDelete         删除指定会话（传 id）
 * @param onNew            新建会话
 */
export default function SessionTree({ sessions, activeId, onConnectSession, onEdit, onDelete, onNew }) {
  const [collapsed, setCollapsed] = useState({});
  const [menu, setMenu] = useState(null);
  const menuRef = useRef(null);

  // 右键菜单在面板外点击时也应关闭
  useEffect(() => {
    if (!menu) return;
    const close = (e) => {
      if (!menuRef.current?.contains(e.target)) setMenu(null);
    };
    const onKey = (e) => {
      if (e.key === "Escape") setMenu(null);
    };
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", onKey);
    };
  }, [menu]);

  // 按 group 字段把会话归入各组，缺省归入「未分组」
  const groups = sessions.reduce((acc, s) => {
    const g = s.group || "未分组";
    (acc[g] ||= []).push(s);
    return acc;
  }, {});

  const toggleGroup = (g) => setCollapsed((c) => ({ ...c, [g]: !c[g] }));

  // 菜单宽 140px、高约 112px，钳制在视口内，避免靠边时跑出屏幕
  const menuStyle = menu
    ? {
        left: Math.max(4, Math.min(menu.x, window.innerWidth - 150)),
        top: Math.max(4, Math.min(menu.y, window.innerHeight - 122)),
      }
    : undefined;

  // 菜单操作时按 id 找回对应会话，避免闭包捕获到过期的会话对象
  const menuSession = menu ? sessions.find((s) => s.id === menu.id) : null;

  return (
    <aside className="session-panel">
      <div className="panel-title">
        <span>会话管理</span>
        <button className="icon-btn" onClick={onNew} title="新建会话"><IconPlus size={15} /></button>
      </div>
      <div className="session-tree">
        {Object.entries(groups).map(([group, items]) => (
          <div key={group} className="tree-group">
            <div className="tree-group-label" onClick={() => toggleGroup(group)}>
              <span className="caret">
                {collapsed[group] ? <IconChevronRight size={12} /> : <IconChevronDown size={12} />}
              </span>
              <span className="folder"><IconFolder size={15} /></span>
              <span className="group-name">{group}</span>
              <span className="count">{items.length}</span>
            </div>
            {!collapsed[group] &&
              items.map((s) => (
                <div
                  key={s.id}
                  className={`tree-item ${activeId === s.id ? "selected" : ""}`}
                  onDoubleClick={() => onConnectSession(s)}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    setMenu({ id: s.id, x: e.clientX, y: e.clientY });
                  }}
                  title="双击连接 / 右键更多"
                >
                  <span className="node-icon"><IconServer size={13} /></span>
                  <span className="tree-item-text">
                    <span className="tree-item-name">{s.name}</span>
                    <span className="tree-item-host">{s.username}@{s.host}</span>
                  </span>
                </div>
              ))}
          </div>
        ))}
        {sessions.length === 0 && (
          <div className="tree-empty">暂无会话，点击 ＋ 新建</div>
        )}
      </div>
      <div className="panel-footer" onClick={onNew}>
        <IconPlus size={14} /> <span>新建会话</span>
      </div>

      {menu && (
        <div ref={menuRef} className="context-menu" style={menuStyle}>
          <button onClick={() => { if (menuSession) onConnectSession(menuSession); setMenu(null); }}>
            <IconPlay size={12} /> 连接
          </button>
          <button onClick={() => { if (menuSession) onEdit(menuSession); setMenu(null); }}>
            <IconEdit size={12} /> 编辑
          </button>
          <div className="context-divider" />
          <button className="danger" onClick={() => { onDelete(menu.id); setMenu(null); }}>
            <IconClose size={13} /> 删除会话
          </button>
        </div>
      )}
    </aside>
  );
}
