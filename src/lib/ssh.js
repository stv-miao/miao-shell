import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

/**
 * 建立 SSH 连接。
 * @param {object} cfg - { id, host, port, username, password, cols, rows }
 */
export function sshConnect(cfg) {
  return invoke("ssh_connect", cfg);
}

/**
 * 测试连接：仅做 TCP 连接 + 密码认证，不开启 shell。
 * 成功 resolve，失败 reject（错误消息为字符串）。
 */
export function sshTest(cfg) {
  return invoke("ssh_test", cfg);
}

/** 向终端写入按键数据（Uint8Array） */
export function sshWrite(id, data) {
  return invoke("ssh_write", { id, data: Array.from(data) });
}

/** 通知后端终端窗口尺寸变化 */
export function sshResize(id, cols, rows) {
  return invoke("ssh_resize", { id, cols, rows });
}

/** 通过独立 exec 通道探测交互 shell 的当前目录；探测不到返回 null */
export function sshProbeCwd(id) {
  return invoke("ssh_probe_cwd", { id });
}

/** 只读探测目标机系统环境（OS / shell / 可用工具），供 AI 助手使用 */
export function sshProbeEnv(id) {
  return invoke("ssh_probe_env", { id });
}

/** 断开会话 */
export function sshDisconnect(id) {
  return invoke("ssh_disconnect", { id });
}

/** 查询已信任指纹；无记录返回 null */
export function sshHostKeyGet(host, port) {
  return invoke("ssh_host_key_get", { host, port });
}

/**
 * 探测服务器公钥指纹（不认证、不建 shell），返回 { algorithm, fingerprint }。
 */
export function sshHostKeyProbe(host, port) {
  return invoke("ssh_host_key_probe", { host, port });
}

/** 信任主机公钥指纹，写入 known_hosts */
export function sshHostKeyTrust(host, port, algorithm, fingerprint) {
  return invoke("ssh_host_key_trust", { host, port, algorithm, fingerprint });
}

/** 取消对主机的信任，从 known_hosts 移除 */
export function sshHostKeyRemove(host, port) {
  return invoke("ssh_host_key_remove", { host, port });
}

/** 列出远程目录内容，返回 [{ name, kind, size, permissions, modified }] */
export function sftpList(id, path) {
  return invoke("sftp_list", { id, path });
}

/** 获取远程起始目录 */
export function sftpHome(id) {
  return invoke("sftp_home", { id });
}

/**
 * 批量上传本地文件/文件夹到远程目录（目录会递归上传）。
 * @param {string} id - 会话 id
 * @param {string[]} paths - 本地文件/文件夹绝对路径
 * @param {string} remoteDir - 远程目标目录
 * @returns {Promise<Array<{name:string, ok:boolean, error:string|null}>>}
 */
export function sftpUpload(id, paths, remoteDir) {
  return invoke("sftp_upload", { id, paths, remoteDir });
}

/**
 * 外部编辑器：下载远程文件到临时目录并用本机程序打开，后台自动回写保存。
 * @param {string} id 会话 id
 * @param {string} remotePath 远程文件绝对路径
 * @param {string} editorPath 打开程序路径，空串表示系统记事本
 * @returns {Promise<{id,sessionId,remotePath,localPath,paused}>} 编辑会话信息
 */
export function editorOpenFile(id, remotePath, editorPath) {
  return invoke("editor_open_file", { id, remotePath, editorPath });
}

/** 列出所有编辑中的外部编辑器会话 */
export function editorList() {
  return invoke("editor_list");
}

/** 关闭一个编辑会话（放弃回写并清理临时文件） */
export function editorClose(editId) {
  return invoke("editor_close", { editId });
}

/** 冲突决策：overwrite=true 用本地覆盖远程，false 放弃本地改动 */
export function editorResolveConflict(editId, overwrite) {
  return invoke("editor_resolve_conflict", { editId, overwrite });
}

/** 监听回写成功。payload: { id, sessionId, remotePath } */
export function onEditorSaved(handler) {
  return listen("editor://saved", (event) => handler(event.payload));
}

/** 监听冲突。payload: { id, sessionId, remotePath, localPath } */
export function onEditorConflict(handler) {
  return listen("editor://conflict", (event) => handler(event.payload));
}

/** 监听回写错误。payload: { id, error } */
export function onEditorError(handler) {
  return listen("editor://error", (event) => handler(event.payload));
}

/** 监听会话关闭（含保存后任务结束）。payload: { id, sessionId } */
export function onEditorClosed(handler) {
  return listen("editor://closed", (event) => handler(event.payload));
}

/** 重命名远程文件或目录 */
export function sftpRename(id, oldPath, newPath) {
  return invoke("sftp_rename", { id, oldPath, newPath });
}

/** 删除远程文件或空目录（isDir=true 时按目录删除） */
export function sftpRemove(id, path, isDir) {
  return invoke("sftp_remove", { id, path, isDir });
}

/**
 * 修改远程文件或目录的 Unix 权限。
 * @param {string} id 会话 id
 * @param {string} path 远程绝对路径
 * @param {number} mode 低 9 位权限值（0~0o777）
 * @param {boolean} recursive 是否递归作用于子项（仅目录有效）
 * @param {"all"|"files"|"dirs"} scope 递归范围：全部 / 仅文件 / 仅目录
 * @returns {Promise<{changed:number, failed:number, error:string|null}>}
 */
export function sftpSetPermissions(id, path, mode, recursive, scope) {
  return invoke("sftp_set_permissions", { id, path, mode, recursive, scope });
}

/**
 * 下载远程文件或目录到本地目录（目录会递归下载）。
 * @param {string} id - 会话 id
 * @param {string} remotePath - 远程文件或目录绝对路径
 * @param {string} localDir - 本地保存目录
 * @param {boolean} isDir - 目标是否为目录
 * @param {string} taskId - 任务 id，用于关联 `sftp://download-progress` 进度事件
 * @returns {Promise<Array<{name:string, ok:boolean, error:string|null}>>}
 */
export function sftpDownload(id, remotePath, localDir, isDir, taskId) {
  return invoke("sftp_download", { id, remotePath, localDir, isDir, taskId });
}

/** 监听下载进度，返回取消监听的函数。payload: { id, name, transferred, total } */
export function onDownloadProgress(handler) {
  return listen("sftp://download-progress", (event) => handler(event.payload));
}

/** 加密明文密码（后端用 MAC 作盐 + AES-GCM），返回 `v1.<base64>` 密文 */
export function cryptoEncrypt(plaintext) {
  return invoke("crypto_encrypt", { plaintext });
}

/** 解密密码密文；非密文格式原样返回（兼容历史明文） */
export function cryptoDecrypt(payload) {
  return invoke("crypto_decrypt", { payload });
}

/**
 * AI 助手：把自然语言转换成一条 shell 命令（由后端代理调用 LLM API）。
 * @param {object} cfg - { baseUrl, apiKey, model, prompt, cwd, env }
 * @returns {Promise<string>} 生成的命令文本
 */
export function aiGenerateCommand(cfg) {
  return invoke("ai_generate_command", cfg);
}

/**
 * 监听某个会话的终端输出。
 * 返回取消监听的函数。
 */
export function onOutput(id, handler) {
  return listen("ssh://output", (event) => {
    if (event.payload?.id === id && event.payload?.data) {
      handler(new Uint8Array(event.payload.data));
    }
  });
}

/** 监听某个会话的关闭事件。返回取消监听的函数。 */
export function onClosed(id, handler) {
  return listen("ssh://closed", (event) => {
    if (event.payload?.id === id) handler();
  });
}
