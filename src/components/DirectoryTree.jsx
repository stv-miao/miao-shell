import { useCallback, useEffect, useState } from "react";
import { sftpList } from "../lib/ssh.js";
import { IconFolder, IconChevronRight, IconChevronDown, IconRefresh } from "./Icons.jsx";

/**
 * 目录结构树：从根目录 "/" 开始，按层级懒加载子目录。
 *
 * 核心行为：
 * - 点击箭头展开/折叠；展开时才请求子目录，避免一次性拉取整棵树的开销。
 * - cwd（终端当前工作目录）变化时，自动展开其所有祖先节点并高亮，
 *   实现"目录结构跟随用户命令位置"的效果。
 * - 点击节点会把该路径作为浏览目标通知父组件（更新文件列表）。
 * - 每个节点带 data-drop-* 属性，供拖放文件上传定位目标目录（见 useFileDrop）。
 *
 * 性能设计：childrenCache 缓存已加载目录，重复展开不再请求；
 * 所有异步结果用 cancelled 标志防护会话切换导致的竞态。
 */

/** 拼接远程路径：根目录下直接拼，其余用 / 分隔 */
function joinPath(parent, name) {
  if (parent === "/") return `/${name}`;
  return `${parent}/${name}`;
}

/** 返回从根到目标路径的每一级路径，如 /a/b/c -> ['/','/a','/a/b','/a/b/c'] */
function ancestorsOf(path) {
  if (!path || !path.startsWith("/")) return [];
  const parts = path.split("/").filter(Boolean);
  const result = ["/"];
  let cur = "";
  for (const p of parts) {
    cur += `/${p}`;
    result.push(cur);
  }
  return result;
}

function TreeNode({ node, depth, expanded, onToggle, onSelect, cwd }) {
  const hasChildren = node.kind === "dir";
  const isExpanded = expanded.has(node.path);
  // 三种高亮态：当前所在目录、当前目录的祖先（用路径前缀判断）、普通节点
  const isCurrent = cwd === node.path;
  const isAncestor = cwd && cwd.startsWith(node.path + "/");

  return (
    <>
      <div
        className={`dir-node ${isCurrent ? "current" : ""} ${isAncestor ? "ancestor" : ""}`}
        style={{ paddingLeft: 8 + depth * 14 }}
        onClick={() => onSelect(node)}
        title={`${node.path}（拖入文件可上传到此处）`}
        data-drop-path={node.path}
        data-drop-kind="dir"
      >
        <span
          className={`dir-caret ${hasChildren ? "" : "placeholder"}`}
          onClick={(e) => {
            if (!hasChildren) return;
            // 阻止冒泡：箭头点击只负责展开/折叠，不应触发节点整体的 onSelect
            e.stopPropagation();
            onToggle(node);
          }}
        >
          {hasChildren ? (isExpanded ? <IconChevronDown size={12} /> : <IconChevronRight size={12} />) : null}
        </span>
        <span className="dir-icon"><IconFolder size={14} /></span>
        <span className="dir-name">{node.name}</span>
      </div>
      {isExpanded && (
        <div className="dir-children">
          {(node.children || []).map((child) => (
            <TreeNode
              key={child.path}
              node={child}
              depth={depth + 1}
              expanded={expanded}
              onToggle={onToggle}
              onSelect={onSelect}
              cwd={cwd}
            />
          ))}
        </div>
      )}
    </>
  );
}

export default function DirectoryTree({ sessionId, connected, cwd, onNavigate }) {
  const [root, setRoot] = useState({ name: "/", path: "/", kind: "dir", children: [] });
  // expanded 存已展开节点的 path 集合；childrenCache 存已加载目录的子目录列表，避免重复请求
  const [expanded, setExpanded] = useState(() => new Set(["/"]));
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  const [childrenCache, setChildrenCache] = useState(() => new Map());

  // 加载某个路径的直接子目录
  const loadChildren = useCallback(
    async (path) => {
      if (!sessionId || !connected) return [];
      const list = await sftpList(sessionId, path);
      return list
        .filter((e) => e.kind === "dir")
        .map((e) => ({ name: e.name, path: joinPath(path, e.name), kind: "dir", children: [] }));
    },
    [sessionId, connected]
  );

  // 会话变化时重置整棵树
  useEffect(() => {
    setExpanded(new Set(["/"]));
    setChildrenCache(new Map());
    setError("");
    if (!sessionId || !connected) {
      setRoot({ name: "/", path: "/", kind: "dir", children: [] });
      return;
    }
    let cancelled = false;
    (async () => {
      setLoading(true);
      try {
        const dirs = await loadChildren("/");
        if (cancelled) return;
        setChildrenCache(new Map([["/", dirs]]));
        setRoot({ name: "/", path: "/", kind: "dir", children: dirs });
      } catch (e) {
        if (!cancelled) setError(typeof e === "string" ? e : String(e));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [sessionId, connected, loadChildren]);

  // 展开节点：首次展开时懒加载子目录
  const toggleNode = useCallback(
    async (node) => {
      if (expanded.has(node.path)) {
        setExpanded((prev) => {
          const next = new Set(prev);
          next.delete(node.path);
          return next;
        });
        return;
      }
      setExpanded((prev) => new Set(prev).add(node.path));
      if (childrenCache.has(node.path)) return;
      try {
        const dirs = await loadChildren(node.path);
        // 同时更新缓存和树：缓存供后续展开复用，树用于实际渲染
        setChildrenCache((prev) => new Map(prev).set(node.path, dirs));
        setRoot((prev) => attachChildren(prev, node.path, dirs));
      } catch (e) {
        setError(typeof e === "string" ? e : String(e));
      }
    },
    [expanded, childrenCache, loadChildren]
  );

  // cwd 变化时自动展开祖先路径，并按需加载沿途未缓存的子目录
  useEffect(() => {
    if (!cwd || !sessionId || !connected) return;
    const chain = ancestorsOf(cwd);
    if (chain.length <= 1) return; // 仅 "/" 无需处理
    let cancelled = false;
    (async () => {
      // 只加载祖先链上尚未缓存的目录，已缓存的直接复用
      const newPaths = chain.filter((p) => !childrenCache.has(p));
      if (newPaths.length) {
        try {
          const pairs = await Promise.all(newPaths.map(async (p) => [p, await loadChildren(p)]));
          if (cancelled) return;
          setChildrenCache((prev) => {
            const next = new Map(prev);
            pairs.forEach(([p, dirs]) => next.set(p, dirs));
            return next;
          });
          setRoot((prev) => {
            let tree = prev;
            for (const [p, dirs] of pairs) tree = attachChildren(tree, p, dirs);
            return tree;
          });
        } catch {
          // 静默：不阻塞自动展开
        }
      }
      if (!cancelled) setExpanded((prev) => new Set([...prev, ...chain]));
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cwd, sessionId, connected, loadChildren]);

  const refreshRoot = async () => {
    if (!sessionId || !connected) return;
    setLoading(true);
    setError("");
    try {
      const dirs = await loadChildren("/");
      setChildrenCache(new Map([["/", dirs]]));
      setRoot({ name: "/", path: "/", kind: "dir", children: dirs });
    } catch (e) {
      setError(typeof e === "string" ? e : String(e));
    } finally {
      setLoading(false);
    }
  };

  return (
    <section className="dir-tree-panel">
      <div className="panel-title">
        <span>目录结构</span>
        <button className="icon-btn" onClick={refreshRoot} title="刷新" disabled={!connected || loading}>
          <IconRefresh size={13} />
        </button>
      </div>
      <div
        className="dir-tree-scroll"
        data-drop-path={cwd || "/"}
        data-drop-kind="dir"
      >
        {!connected ? (
          <div className="tree-empty">连接后显示远程目录</div>
        ) : error ? (
          <div className="tree-empty error">{error}</div>
        ) : (
          <TreeNode
            node={root}
            depth={0}
            expanded={expanded}
            onToggle={toggleNode}
            onSelect={(node) => onNavigate?.(node.path)}
            cwd={cwd}
          />
        )}
      </div>
    </section>
  );
}

/** 在树中定位 path 并挂上 children，返回新树（不可变） */
function attachChildren(node, path, children) {
  if (node.path === path) return { ...node, children };
  if (!node.children || node.children.length === 0) return node;
  let changed = false;
  const nextChildren = node.children.map((c) => {
    const updated = attachChildren(c, path, children);
    if (updated !== c) changed = true;
    return updated;
  });
  return changed ? { ...node, children: nextChildren } : node;
}
