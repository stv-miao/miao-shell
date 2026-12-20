import { useCallback, useEffect, useRef, useState } from "react";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { sftpUpload } from "./ssh.js";

/**
 * 全局文件拖放上传。
 *
 * Tauri 2 默认接管系统拖放（dragDropEnabled = true），HTML5 的 drop 事件不会触发，
 * 但原生事件会给出拖拽文件的绝对路径与鼠标位置——这正是上传所需要的。
 *
 * 目标识别：拖拽移动时把物理像素坐标换算成 CSS 坐标，用 document.elementFromPoint
 * 找到光标下的元素，再向上查找最近的 [data-drop-path] 节点并高亮；松开时读取该
 * 节点的 data-drop-path 作为上传目标目录。
 *
 * 目录节点 / 目录行：data-drop-path = 该目录本身
 * 文件行：data-drop-path = 该文件所在目录（父目录）
 */
export function useFileDrop({ sessionId, connected, onUploaded }) {
  const [dragging, setDragging] = useState(false);
  const [upload, setUpload] = useState(null); // { phase, total, ok, fail, error, results }
  const highlightRef = useRef(null);
  const targetRef = useRef(null);
  const pathsRef = useRef([]);
  // 用 ref 保存最新回调，避免事件监听闭包捕获旧值
  const ctxRef = useRef({ sessionId, connected, onUploaded });
  ctxRef.current = { sessionId, connected, onUploaded };

  const clearHighlight = useCallback(() => {
    highlightRef.current?.classList.remove("drop-target");
    highlightRef.current = null;
    targetRef.current = null;
  }, []);

  useEffect(() => {
    let cancelled = false;
    let unlisten = null;

    // 按 Tauri 事件的物理像素坐标定位光标下的目标元素
    const locate = (position) => {
      if (!position) return null;
      const ratio = window.devicePixelRatio || 1;
      const el = document.elementFromPoint(
        position.x / ratio,
        position.y / ratio
      );
      return el?.closest?.("[data-drop-path]") ?? null;
    };

    (async () => {
      unlisten = await getCurrentWebview().onDragDropEvent((event) => {
        if (cancelled) return;
        const p = event.payload;

        if (p.type === "enter") {
          setDragging(true);
          pathsRef.current = p.paths || [];
        } else if (p.type === "over") {
          const el = locate(p.position);
          if (el !== highlightRef.current) {
            highlightRef.current?.classList.remove("drop-target");
            highlightRef.current = el;
            el?.classList.add("drop-target");
          }
          targetRef.current = el
            ? { path: el.dataset.dropPath, kind: el.dataset.dropKind || "dir" }
            : null;
        } else if (p.type === "drop") {
          const el = locate(p.position);
          const target = el?.dataset?.dropPath
            ? { path: el.dataset.dropPath }
            : targetRef.current;
          clearHighlight();
          setDragging(false);

          const paths = p.paths?.length ? p.paths : pathsRef.current;
          pathsRef.current = [];
          const { sessionId: sid, connected: conn, onUploaded: cb } = ctxRef.current;
          if (!sid || !conn || !target?.path || !paths.length) return;

          setUpload({ phase: "uploading", total: paths.length });
          sftpUpload(sid, paths, target.path)
            .then((results) => {
              const ok = results.filter((r) => r.ok).length;
              const fail = results.length - ok;
              setUpload({ phase: "done", total: results.length, ok, fail, results });
              if (ok > 0) cb?.();
            })
            .catch((e) => {
              setUpload({
                phase: "done",
                total: paths.length,
                ok: 0,
                fail: paths.length,
                error: String(e),
              });
            });
        } else if (p.type === "leave") {
          clearHighlight();
          setDragging(false);
        }
      });
    })();

    return () => {
      cancelled = true;
      clearHighlight();
      unlisten?.();
    };
  }, [clearHighlight]);

  const dismissUpload = useCallback(() => setUpload(null), []);

  return { dragging, upload, dismissUpload };
}
