/**
 * 主机密钥确认弹窗：首次信任 / 指纹变更（疑似 MITM）两种形态。
 * 受控组件：由 App 层持有 request（含 resolve），决策后回调 onDecision。
 */
import { IconAlert, IconServer } from "./Icons.jsx";

export default function HostKeyModal({ request, onDecision }) {
  if (!request) return null;
  const { info, resolve } = request;
  const isChanged = info.kind === "changed";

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
