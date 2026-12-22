# miao-shell

基于 Tauri 2 + React(JavaScript) + russh 的跨平台 SSH 终端工具。Rust 负责 SSH 协议与会话管理，前端用 xterm.js 渲染终端。

## 技术栈

- **桌面框架**：Tauri 2（系统 WebView，不打包 Chromium）
- **前端**：React 19 + JavaScript + Vite 8 + xterm.js 6（WebGL 渲染）
- **后端**：Rust + russh 0.66（ring 加密后端）+ tokio

## 目录结构

```
src/                      前端
  App.jsx                 布局编排与状态管理
  App.css                 FinalShell 风格深色主题
  components/             界面组件
    Toolbar.jsx           顶部工具栏
    SessionTree.jsx       左侧会话树（分组/双击/右键）
    TerminalArea.jsx      多标签终端容器
    TerminalTab.jsx       单个终端标签（独立 xterm 实例）
    BottomPanel.jsx       底部 SFTP / 监控面板
    StatusBar.jsx         状态栏
    NewSessionModal.jsx   新建会话弹窗
  lib/
    ssh.js                Tauri IPC 封装（invoke + event）
    sessions.js           会话列表 localStorage 持久化
src-tauri/src/
  lib.rs                  Tauri commands 与会话状态
  session.rs              SSH 连接、认证、PTY shell、读写分离
```

## 界面布局（FinalShell 风格）

```
┌──────────────────────────────────────────────┐
│ 工具栏：新建 / 连接 / 断开 / SFTP / 监控        │
├────────────┬─────────────────────────────────┤
│ 会话管理    │ 标签栏：prod ×  test ×  +        │
│ ▾ 我的服务器 │─────────────────────────────────│
│   ● 生产环境 │                               │
│   ● 测试服务器│        终端区域                │
│ ▸ 开发环境   │                               │
│            │                               │
│ ＋ 新建会话  │                               │
├────────────┴─────────────────────────────────┤
│ 底部面板：SFTP 文件管理 | 资源监控（可开关）     │
├──────────────────────────────────────────────┤
│ 状态栏：连接状态 | UTF-8 | 行列 | 版本          │
└──────────────────────────────────────────────┘
```

会话保存在浏览器 localStorage，双击会话即可在新标签打开终端，支持多个 SSH 会话并存。底部 SFTP 与资源监控为界面占位，需后端新增接口后才能实际工作。

## 拖拽上传文件

连接服务器后，可直接把本机文件从资源管理器拖进「目录结构」或「文件列表」区域上传：

- 拖到**目录节点 / 目录行** → 上传到该目录内
- 拖到**文件行** → 上传到该文件所在目录
- 拖到**面板空白处** → 上传到当前浏览目录

支持一次拖入多个文件（逐文件上传，单个失败不影响其他）。结果在右下角浮层显示。上传复用已建立的 SSH 连接（SFTP 子系统通道），不额外建连。

> 实现说明：Tauri 2 接管系统拖放并提供文件真实路径（`onDragDropEvent`），前端用鼠标物理坐标定位拖拽目标节点；后端 `sftp_upload` 用 `russh-sftp` 分块写入远程文件。

## 外部编辑器打开远程文件

在文件列表右键某个文件 →「打开文件」：后端通过 SFTP 把文件下载到**程序目录下的 `tmp/`**（按会话与时间戳隔离，集中管理），再用本机程序打开。程序路径在「设置 → 常规 → 文件打开方式」指定，留空则用系统记事本。

- **自动回写**：编辑保存后约 1 秒内自动写回远程原路径（轮询本地文件签名，连续两轮稳定才上传，避免读到半截文件）；关闭编辑器时做一次最终同步。回写会保留远程文件原有权限。
- **冲突保护**：若打开期间远程文件被他人改动，回写前会弹窗提示，由用户选择覆盖或放弃本地改动，绝不静默覆盖。
- **Notepad++ / VS Code 优化**：检测到这两个程序时自动追加 `-multiInst -nosession` / `--wait` 参数，让进程生命周期与编辑会话绑定；其它编辑器由轮询驱动回写。
- **生命周期**：断开 SSH 连接或退出应用时结束所有编辑会话并清理临时文件。

> 编码提示：Notepad++ 可能改变文件编码或添加 BOM，回写时会一并写入远程，请留意源文件的原始编码。

## 开发

环境要求：Node.js、pnpm、Rust 工具链。Windows 上使用 MSVC 工具链（已可编译，无需 NASM）。

```bash
pnpm install        # 安装前端依赖
pnpm tauri dev      # 启动开发环境（前端热更新 + Rust 后端）
```

## 构建

```bash
pnpm tauri build    # 生成安装包（msi / exe）
```

构建产物位于 `src-tauri/target/release/bundle/`。

## IPC 接口

| Command | 说明 |
|---|---|
| `ssh_connect` | 建立连接并开启交互式 shell，参数含 id/host/port/username/password/cols/rows |
| `ssh_write` | 写入按键字节 |
| `ssh_resize` | 同步终端窗口尺寸 |
| `ssh_disconnect` | 断开会话 |
| `editor_open_file` | 下载远程文件到临时副本并用本机程序打开，返回编辑会话信息 |
| `editor_list` / `editor_close` | 列出 / 关闭外部编辑器会话 |
| `editor_resolve_conflict` | 冲突决策：用本地覆盖远程，或放弃本地改动 |

事件：
- `ssh://output` — 远端输出（payload 含 `id` 与 `data` 字节数组）
- `ssh://closed` — 会话关闭（payload 含 `id`）
- `editor://saved` — 编辑保存已回写远程（payload 含 `id`、`sessionId`、`remotePath`）
- `editor://conflict` — 远程文件在编辑期间被他人改动，等待用户决策
- `editor://error` / `editor://closed` — 回写失败 / 会话结束

## 安全须知

### 主机密钥校验（已实现）

握手阶段的 `check_server_key` 会严格比对服务器公钥指纹（OpenSSH 风格 `SHA256:base64`）：

1. **首次连接**：探测服务器指纹并弹窗展示（算法 + 指纹），用户核对后选择「信任并连接」才写入信任表；拒绝则断开，不建立连接。
2. **后续连接**：从信任表读取该主机已保存的指纹作为期望值，握手时比对——不一致立即拒绝并弹出强警告（疑似中间人攻击），用户确认后可覆盖更新。
3. **持久化**：信任表存于应用数据目录的 `known_hosts.json`（`{ "host:port": "SHA256:..." }`），与系统 `~/.ssh/known_hosts` 相互独立。

信任的主机可在连接被拒时选择覆盖；如需主动移除，可在后端调用 `ssh_host_key_remove`（暂未暴露到设置界面）。

### 凭据加密（已加固）

- Windows 上密码用 **DPAPI**（`CryptProtectData`）加密，密文格式 `v2.<base64>`，密钥由 Windows 依据当前用户登录凭据派生，攻击者拿到 localStorage 也无法离线爆破。
- 历史 `v1.` 密文（MAC 盐 + SHA-256 + AES-GCM）仍可解密，加载后再次保存即自动升级为 v2；非 Windows 平台继续用 v1。换 Windows 用户/机器导致 v2 解不开时，前端置空密码让用户重输。
- 凭据以密文形式随会话配置持久化在 localStorage，内存中为明文；`crypto_decrypt` 仍作为 Tauri command 暴露给前端，同一用户进程内可调用（DPAPI 防的是离线窃取，不防本机已运行的恶意进程）。

### 下载安全（已加固）

- 单文件下载与目录打包的文件名统一经 `sanitize_remote_name` 净化：同时按 `/` 与 `\` 取最后一段，拒绝 `.`/`..`、空字节、盘符前缀及 Windows 尾部点/空格绕过，阻断服务端返回恶意文件名造成的越界写入与 Zip Slip。
- 目录打包时 ZIP 条目名对每个服务端返回项逐个净化，非法条目直接跳过，正常文件名不受影响。

### 仍需改进

- `crypto_decrypt` 作为 Tauri command 对前端完全开放；若要防本机恶意进程，需进一步收敛为「只在后端内部解密、不回传明文」。
- 连接超时当前固定为 30 秒，尚未做成可配置项。

## 后续可扩展

- 凭据进一步迁移到系统钥匙串（Windows 凭据管理器 / keyring），实现前端零密文接触（当前 DPAPI 已防离线窃取）
- 设置界面暴露信任表管理（查看 / 移除已信任主机）
- 公钥 / 键盘交互认证
- 连接超时与自动重连策略可配置（当前固定 30 秒）
