/**
 * 主机密钥确认弹窗：首次信任 / 指纹变更（疑似 MITM）两种形态。
 *
 * 采用 Promise 式确认模式：App 层发起 connects 时若遇未知/变更密钥，
 * 会创建一个带 resolve 的 request 交给本组件，并 await 用户决策。
 * 本组件只负责展示信息并收集决策——
 * - 点「信任」→ resolve(true) 继续连接（变更场景会覆盖旧指纹）
 * - 点「取消」→ resolve(false) 中止连接（fail-closed，绝不静默放行）
 * 决策后调 onDecision 让 App 清理 request。
 *
 * @param request    { info, resolve }，为 null 时不渲染
 * @param onDecision 决策完成回调（用于清除 App 层的 request 状态）
 */
import { IconAlert, IconServer } from "./Icons.jsx";

export default function HostKeyModal({ request, onDecision }) {
  if (!request) return null;
  const { info, resolve } = request;
  const isChanged = info.kind === "changed"; // changed=指纹变更警告，否则=首次信任

  const decide = (accept) => {
    resolve(accept);
    onDecision();
  };

  return (
    <div className="modal-backdrop">
      <div className="modal host-key-modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <span>{isChanged ? "⚠ 主机密钥已变更" : "首次连接：确认主机密钥"}</span>
        </div>
        <div className="modal-body">
          {isChanged ? (
            <div className="host-key-warning">
              <IconAlert size={16} />
              <span>
                该主机的密钥指纹与已保存记录<b>不一致</b>。这可能是正常的服务端重装，
                <b>也可能意味着你正在遭受中间人攻击</b>。请与服务器管理员核实后再决定是否信任。
              </span>
            </div>
          ) : (
            <div className="host-key-intro">
              <IconServer size={15} />
              <span>首次连接到此主机，请核对下方指纹是否与服务器控制台显示的一致。</span>
            </div>
          )}

          <div className="host-key-target">
            <span className="field-label">主机</span>
            <span className="host-key-value">{info.host}:{info.port}</span>
          </div>

          {isChanged && (
            <div className="host-key-fp-row">
              <span className="field-label">已保存指纹</span>
              <code className="host-key-fp old">{info.expected}</code>
            </div>
          )}

          <div className="host-key-fp-row">
            <span className="field-label">{isChanged ? "服务器新指纹" : "服务器指纹"}</span>
            <code className={`host-key-fp ${isChanged ? "new" : ""}`}>{info.fingerprint}</code>
          </div>

          <div className="host-key-fp-row">
            <span className="field-label">算法</span>
            <code className="host-key-fp alg">{info.algorithm}</code>
          </div>

          {isChanged && (
            <div className="host-key-hint">
              若确认可信，选择「信任新指纹」将覆盖旧记录并继续连接。
            </div>
          )}
        </div>
        <div className="modal-footer">
          <button type="button" className="btn-secondary" onClick={() => decide(false)}>
            取消连接
          </button>
          <button
            type="button"
            className={isChanged ? "btn-danger" : "btn-primary"}
            onClick={() => decide(true)}
          >
            {isChanged ? "信任新指纹并连接" : "信任并连接"}
          </button>
        </div>
      </div>
    </div>
  );
}
