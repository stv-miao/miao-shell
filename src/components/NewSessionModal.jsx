import { useEffect, useState } from "react";
import { sshTest } from "../lib/ssh.js";
import { ensureHostKey, handleHostKeyChallenge, parseHostKeyError } from "../lib/hostKey.js";
import { IconClose, IconCheck, IconAlert } from "./Icons.jsx";

/**
 * 新建 / 编辑 SSH 会话弹窗。
 *
 * 除了基本表单，这里的「测试连接」有一套完整的主机密钥校验流程：
 * 首次连接先探测指纹让用户确认（TOFU），测试中若服务端密钥变更会走
 * handleHostKeyChallenge 决策重试或终止，且最多重试 2 次。
 * 所有提示经过脱敏，避免把带错误码的密钥错误原文暴露到 UI。
 *
 * @param open     弹窗是否显示
 * @param initial  待编辑会话对象；有值=编辑模式，无值=新建模式
 * @param onClose  关闭弹窗
 * @param onSave   保存会话（传出表单对象，port 已转为数字）
 */

/** 表单初始值 / 重置值 */
const EMPTY = {
  name: "",
  group: "我的服务器",
  host: "",
  port: "22",
  username: "root",
  password: "",
};

export default function NewSessionModal({ open, initial, onClose, onSave }) {
  const [form, setForm] = useState(EMPTY);
  const [error, setError] = useState("");
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState(null); // { ok, message }
  const isEdit = !!initial; // 有 initial 即编辑模式，决定标题与按钮文案

  // 编辑模式：把待编辑会话灌入表单（port 转字符串适配 input）
  useEffect(() => {
    if (!open) return;
    setForm(
      initial
        ? { ...EMPTY, ...initial, port: String(initial.port ?? 22), password: initial.password || "" }
        : { ...EMPTY }
    );
    setError("");
    setTestResult(null);
    setTesting(false);
  }, [open, initial]);

  if (!open) return null;

  /** 生成某个字段的 onChange：更新表单的同时清空上一次测试结果 */
  const update = (key) => (e) => {
    setForm((f) => ({ ...f, [key]: e.target.value }));
    setTestResult(null); // 表单变更后旧测试结果失效
  };

  const validate = () => {
    if (!form.host.trim()) return "主机地址不能为空";
    if (!form.username.trim()) return "用户名不能为空";
    return null;
  };

  const doTest = async () => {
    const err = validate();
    if (err) {
      setError(err);
      return;
    }
    setError("");
    setTesting(true);
    setTestResult(null);
    const host = form.host.trim();
    const port = Number(form.port) || 22;
    const cfg = {
      host,
      port,
      username: form.username.trim(),
      password: form.password,
    };
    try {
      // 收集失败原因，展示时只保留核心问题（如「探测超时」），
      // 去掉流程前缀与标签，避免提示冗长到需要横向滚动。
      const notices = [];
      const notice = (msg) => notices.push(msg);
      const shortReason = () => {
        if (!notices.length) return "主机密钥未确认，已取消测试";
        return notices
          .map((m) => m.replace(/^\[主机密钥\]\s*/, "").replace(/^.*?失败：/, ""))
          .join("；");
      };

      // 首次连接先确认主机密钥，未信任时弹窗让用户核对指纹
      const keyOk = await ensureHostKey(host, port, notice);
      if (!keyOk) {
        setTestResult({
          ok: false,
          message: shortReason(),
        });
        return;
      }

      // 测试重试循环：若校验中发现服务端密钥变更，handleHostKeyChallenge 会
      // 返回 "retry" 让用户确认新指纹后重试；最多 2 次，避免无限循环
      let ok = false;
      let lastErr;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          await sshTest(cfg);
          ok = true;
          break;
        } catch (e) {
          lastErr = e;
          const action = await handleHostKeyChallenge(e, host, port, notice);
          if (action === "retry") continue;
          if (action === "abort") {
            setTestResult({
              ok: false,
              message: shortReason(),
            });
            return;
          }
          throw e;
        }
      }
      if (!ok) throw lastErr;
      setTestResult({ ok: true, message: "连接成功，认证通过（主机密钥已校验）" });
    } catch (e) {
      // 不让带错误码的原始字符串泄漏到 UI：若仍是密钥错误码，给出通用提示
      const leaked = parseHostKeyError(e);
      setTestResult({
        ok: false,
        message: leaked ? "主机密钥校验失败" : typeof e === "string" ? e : String(e),
      });
    } finally {
      setTesting(false);
    }
  };

  const submit = (e) => {
    e.preventDefault();
    const err = validate();
    if (err) {
      setError(err);
      return;
    }
    // 名称留空时用 user@host 自动生成，保证列表里总有可识别的标题
    const name = form.name.trim() || `${form.username}@${form.host}`;
    onSave({ ...form, name, port: Number(form.port) || 22 });
    setForm(EMPTY);
    setError("");
    setTestResult(null);
    setTesting(false);
    onClose();
  };

  return (
    <div className="modal-backdrop">
      <form className="modal" onSubmit={submit}>
        <div className="modal-header">
          <span>{isEdit ? "编辑 SSH 会话" : "新建 SSH 会话"}</span>
          <button type="button" className="icon-btn" onClick={onClose}><IconClose size={16} /></button>
        </div>
        <div className="modal-body">
          <label>
            <span className="field-label">会话名称</span>
            <input value={form.name} onChange={update("name")} placeholder="例如：生产环境（留空自动生成）" />
          </label>
          <label>
            <span className="field-label">分组</span>
            <input value={form.group} onChange={update("group")} placeholder="我的服务器" />
          </label>
          <div className="modal-row">
            <label className="grow">
              <span className="field-label">主机地址</span>
              <input value={form.host} onChange={update("host")} placeholder="192.168.1.100" />
            </label>
            <label className="port-field">
              <span className="field-label">端口</span>
              <input value={form.port} onChange={update("port")} placeholder="22" />
            </label>
          </div>
          <label>
            <span className="field-label">用户名</span>
            <input value={form.username} onChange={update("username")} placeholder="root" />
          </label>
          <label>
            <span className="field-label">密码</span>
            <input type="password" value={form.password} onChange={update("password")} placeholder="登录密码" />
          </label>
          {/* 常驻通知位：无论是否有内容都占据固定高度，避免结果出现时撑大弹窗 */}
          <div className="modal-notice">
            {error ? (
              <div className="modal-error"><IconAlert size={13} /> {error}</div>
            ) : testResult ? (
              <div className={testResult.ok ? "modal-test-ok" : "modal-test-fail"}>
                {testResult.ok ? <IconCheck size={13} /> : <IconAlert size={13} />}
                <span>{testResult.message}</span>
              </div>
            ) : null}
          </div>
        </div>
        <div className="modal-footer">
          <button type="button" className="btn-secondary" onClick={onClose}>取消</button>
          <button type="button" className="btn-test" onClick={doTest} disabled={testing}>
            {testing ? "测试中…" : "测试连接"}
          </button>
          <button type="submit" className="btn-primary">{isEdit ? "保存修改" : "保存并连接"}</button>
        </div>
      </form>
    </div>
  );
}
