import { useEffect, useRef, useState } from "react";
import { IconPlus, IconFolder, IconChevronDown, IconChevronRight, IconServer, IconPlay, IconClose, IconEdit } from "./Icons.jsx";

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

  // 按 group 分组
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
