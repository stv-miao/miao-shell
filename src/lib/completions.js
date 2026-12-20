/**
 * 命令提示：静态词库 + 本地历史 + 前缀匹配。
 *
 * 设计要点：
 * - 提示只做「本地前缀匹配」，不解释 shell 语义，不接触远端状态。
 * - 词库每条命令自带中文描述 desc 与可选参数说明 args，浮层里分两行显示；
 *   历史命令若命中词库同样带描述与参数说明。
 * - 历史命令含敏感信息的可能性（如带 token 的 curl），仅在本地 localStorage，
 *   不上传、不进入会话配置；如需清理可在设置里删除（后续扩展）。
 * - 行缓冲追踪只覆盖「可打印单字符 + Backspace」，其余按键（方向键、Ctrl 组合、
 *   粘贴）一律清空缓冲，避免与远端 shell 的真实输入行失配后给出错误候选。
 */

const HISTORY_KEY = "miao-shell-command-history";
const MAX_HISTORY = 500;
const MAX_SUGGESTIONS = 8;

/**
 * 常用命令词库：value 命令串 + desc 中文描述 + args 参数说明（无参数则空串）。
 * 覆盖文件/系统/网络/压缩/文本/git/docker/k8s。
 */
const BUILTIN_COMMANDS = [
  // 文件与目录
  { value: "ls", desc: "列出目录内容", args: "" },
  { value: "ls -la", desc: "列出全部文件（含隐藏文件与权限）", args: "-l 详细列表 · -a 含隐藏文件" },
  { value: "ls -lh", desc: "以易读格式列出文件大小", args: "-l 详细列表 · -h 易读单位(KB/MB)" },
  { value: "cd", desc: "切换当前目录", args: "后跟目录路径，cd - 返回上次目录" },
  { value: "pwd", desc: "显示当前所在目录", args: "" },
  { value: "mkdir", desc: "创建目录", args: "后跟目录名" },
  { value: "mkdir -p", desc: "递归创建多级目录", args: "-p 自动创建缺失的父目录" },
  { value: "rm", desc: "删除文件", args: "后跟文件名，删除目录需 -r" },
  { value: "rm -rf", desc: "强制递归删除（慎用）", args: "-r 递归 · -f 强制无提示" },
  { value: "cp", desc: "复制文件", args: "后跟 源 目标" },
  { value: "cp -r", desc: "递归复制目录", args: "-r 递归复制整个目录树" },
  { value: "mv", desc: "移动或重命名", args: "后跟 源 目标" },
  { value: "touch", desc: "创建空文件或更新时间戳", args: "后跟文件名" },
  { value: "cat", desc: "查看文件全部内容", args: "后跟文件名" },
  { value: "less", desc: "分页查看文件", args: "后跟文件名，q 退出" },
  { value: "more", desc: "简单分页查看文件", args: "后跟文件名，空格翻页" },
  { value: "head", desc: "查看文件开头 10 行", args: "-n 指定行数，如 head -n 20" },
  { value: "tail", desc: "查看文件结尾 10 行", args: "-n 指定行数" },
  { value: "tail -f", desc: "实时跟踪文件末尾", args: "-f 跟随模式，持续输出新增内容" },
  { value: "find", desc: "按条件查找文件", args: "如 find . -name '*.log'" },
  { value: "grep", desc: "按关键词搜索文本", args: "如 grep -i 'err' file（-i 忽略大小写）" },
  { value: "grep -r", desc: "递归搜索目录内容", args: "-r 递归子目录 · -n 显示行号" },
  { value: "wc", desc: "统计行数/字数/字节数", args: "-l 行数 · -w 字数 · -c 字节数" },
  { value: "sort", desc: "排序文本行", args: "-r 逆序 · -n 按数值排序" },
  { value: "uniq", desc: "去除相邻重复行", args: "-c 统计重复次数，常配合 sort 使用" },
  { value: "diff", desc: "比较文件差异", args: "后跟两个文件，如 diff a.txt b.txt" },
  { value: "ln -s", desc: "创建符号链接", args: "-s 软链接，后跟 源 链接名" },
  { value: "chmod", desc: "修改文件权限", args: "如 chmod 755 file 或 chmod +x file" },
  { value: "chown", desc: "修改文件所有者", args: "如 chown user:group file" },
  { value: "df -h", desc: "查看磁盘剩余空间", args: "-h 以易读单位显示各分区" },
  { value: "du -sh", desc: "查看目录占用空间", args: "-s 汇总总大小 · -h 易读单位" },
  { value: "tree", desc: "以树形展示目录结构", args: "-L 限制深度，如 tree -L 2" },
  { value: "stat", desc: "查看文件详细属性", args: "后跟文件名" },
  { value: "file", desc: "识别文件类型", args: "后跟文件名" },
  { value: "realpath", desc: "显示文件绝对路径", args: "后跟路径，解析符号链接" },
  // 系统
  { value: "ps aux", desc: "查看所有进程", args: "a 所有用户 · u 详细信息 · x 含无终端进程" },
  { value: "top", desc: "实时查看进程与资源占用", args: "q 退出，P 按 CPU 排序" },
  { value: "htop", desc: "交互式进程管理器", args: "需预先安装，F10 退出" },
  { value: "free -h", desc: "查看内存使用情况", args: "-h 以易读单位显示" },
  { value: "uname -a", desc: "查看系统内核信息", args: "-a 显示全部信息" },
  { value: "uptime", desc: "查看系统运行时长与负载", args: "" },
  { value: "whoami", desc: "显示当前用户名", args: "" },
  { value: "id", desc: "显示用户与组 ID", args: "后跟用户名，默认当前用户" },
  { value: "date", desc: "显示或设置系统时间", args: "+%F 仅日期 · +%T 仅时间" },
  { value: "cal", desc: "显示日历", args: "后跟 月份 年份，如 cal 12 2026" },
  { value: "systemctl status", desc: "查看服务状态", args: "后跟服务名，如 systemctl status nginx" },
  { value: "systemctl restart", desc: "重启系统服务", args: "后跟服务名，需管理员权限" },
  { value: "systemctl stop", desc: "停止系统服务", args: "后跟服务名，需管理员权限" },
  { value: "journalctl -f", desc: "实时跟踪系统日志", args: "-f 跟随最新 · -u 指定服务" },
  { value: "kill", desc: "按 PID 终止进程", args: "后跟进程 PID" },
  { value: "kill -9", desc: "强制终止进程", args: "-9 发送 SIGKILL，不可被忽略" },
  { value: "sudo", desc: "以超级用户权限执行", args: "后跟要执行的命令" },
  { value: "reboot", desc: "重启系统", args: "需管理员权限" },
  { value: "shutdown", desc: "关闭系统", args: "如 shutdown -h now 立即关机" },
  { value: "history", desc: "查看命令历史", args: "| grep 关键词 可搜索历史" },
  { value: "alias", desc: "查看或设置命令别名", args: "如 alias ll='ls -la'" },
  { value: "export", desc: "设置环境变量", args: "后跟 KEY=VALUE" },
  { value: "env", desc: "查看环境变量", args: "| grep 关键词 可筛选" },
  { value: "which", desc: "查找命令所在路径", args: "后跟命令名" },
  { value: "whereis", desc: "查找命令与手册路径", args: "后跟命令名" },
  { value: "type", desc: "判断命令类型", args: "后跟命令名（内建/外部/别名）" },
  { value: "ulimit", desc: "查看或限制资源上限", args: "-a 查看全部限制" },
  { value: "crontab -l", desc: "列出定时任务", args: "-l 列表 · -e 编辑 · -r 删除" },
  // 网络
  { value: "ping", desc: "测试网络连通性", args: "后跟域名或 IP，-c 指定次数" },
  { value: "curl", desc: "发送 HTTP 请求", args: "-I 仅响应头 · -X 指定方法 · -d 请求体" },
  { value: "wget", desc: "下载网络文件", args: "后跟 URL，-O 指定保存名" },
  { value: "ssh", desc: "远程登录主机", args: "后跟 user@host -p 端口" },
  { value: "scp", desc: "通过 SSH 复制文件", args: "后跟 源 目标，如 scp f user@host:/path" },
  { value: "rsync", desc: "增量同步文件", args: "-a 归档 · -v 详细 · --delete 同步删除" },
  { value: "netstat", desc: "查看网络连接与端口", args: "-tlnp 监听 TCP 端口及进程" },
  { value: "ss -tlnp", desc: "查看监听端口与进程", args: "-t TCP · -l 监听 · -n 数字端口 · -p 进程" },
  { value: "ip addr", desc: "查看网络接口地址", args: "addr 子命令查看/管理网卡 IP" },
  { value: "ifconfig", desc: "查看或配置网卡（旧命令）", args: "后跟网卡名查看指定接口" },
  { value: "dig", desc: "查询 DNS 解析", args: "后跟域名，如 dig example.com" },
  { value: "nslookup", desc: "查询域名解析", args: "后跟域名" },
  { value: "traceroute", desc: "追踪网络路由路径", args: "后跟域名或 IP" },
  { value: "telnet", desc: "测试远程端口连通", args: "后跟 host port" },
  { value: "nc", desc: "网络读写工具（netcat）", args: "后跟 host port，-l 监听模式" },
  // 压缩与归档
  { value: "tar", desc: "打包/解包归档文件", args: "-c 打包 · -x 解包 · -f 指定文件" },
  { value: "tar -xzf", desc: "解压 tar.gz", args: "-x 解压 · -z gzip · -f 后跟归档文件" },
  { value: "tar -czf", desc: "压缩为 tar.gz", args: "-c 打包 · -z gzip · -f 后跟输出文件名" },
  { value: "tar -tf", desc: "列出归档内容", args: "-t 列出 · -f 后跟归档文件" },
  { value: "zip", desc: "压缩为 zip", args: "如 zip -r out.zip dir/（-r 递归）" },
  { value: "unzip", desc: "解压 zip", args: "后跟文件，-d 指定目标目录" },
  { value: "gzip", desc: "压缩为 gz", args: "后跟文件，生成 .gz 并删除原文件" },
  { value: "gunzip", desc: "解压 gz", args: "后跟 .gz 文件" },
  // 文本处理
  { value: "vim", desc: "编辑文件（Vim）", args: "后跟文件名，i 编辑 · :wq 保存退出" },
  { value: "nano", desc: "编辑文件（Nano）", args: "后跟文件名，Ctrl+O 保存 · Ctrl+X 退出" },
  { value: "sed", desc: "流式文本替换", args: "如 sed 's/old/new/g' file" },
  { value: "awk", desc: "按字段处理文本", args: "如 awk '{print $1}' file" },
  { value: "echo", desc: "输出文本", args: "-n 不换行 · -e 解析转义符" },
  { value: "printf", desc: "格式化输出", args: "如 printf '%s\\n' hello" },
  { value: "xargs", desc: "将输入转为命令参数", args: "常配合管道，如 find ... | xargs rm" },
  { value: "cut", desc: "按分隔符截取字段", args: "-d 分隔符 · -f 字段号" },
  { value: "tr", desc: "转换或删除字符", args: "如 tr 'a-z' 'A-Z' 转大写" },
  { value: "tee", desc: "输出到屏幕并写入文件", args: "-a 追加，如 cmd | tee log.txt" },
  { value: "jq", desc: "处理 JSON 数据", args: "如 jq '.name' file.json" },
  { value: "column", desc: "格式化为对齐列", args: "-t 表格 · -s 分隔符" },
  { value: "watch", desc: "周期性执行命令", args: "-n 间隔秒，如 watch -n 2 uptime" },
  // Git
  { value: "git status", desc: "查看工作区状态", args: "-s 精简输出" },
  { value: "git log", desc: "查看提交历史", args: "-n 限制条数 · --graph 图形化" },
  { value: "git log --oneline", desc: "精简提交历史", args: "--oneline 每条提交压缩为一行" },
  { value: "git add", desc: "暂存文件变更", args: "后跟文件或 . 表示全部" },
  { value: "git commit", desc: "提交暂存的变更", args: "-a 跳过 add 直接提交已跟踪文件" },
  { value: "git commit -m", desc: "带说明提交变更", args: "-m 后跟提交信息，如 -m 'fix bug'" },
  { value: "git push", desc: "推送到远程仓库", args: "后跟 远程 分支，如 origin main" },
  { value: "git pull", desc: "拉取并合并远程变更", args: "--rebase 以变基方式合并" },
  { value: "git fetch", desc: "拉取远程引用不合并", args: "--all 拉取所有远程" },
  { value: "git branch", desc: "查看或管理分支", args: "-a 含远程分支 · -d 删除分支" },
  { value: "git checkout", desc: "切换分支或恢复文件", args: "后跟分支名或文件路径" },
  { value: "git switch", desc: "切换分支（新命令）", args: "-c 新建并切换" },
  { value: "git diff", desc: "查看未暂存变更", args: "--cached 查看已暂存 · HEAD 对比最新提交" },
  { value: "git merge", desc: "合并分支", args: "后跟要合并的分支名" },
  { value: "git rebase", desc: "变基提交", args: "后跟目标分支，如 git rebase main" },
  { value: "git stash", desc: "暂存当前修改", args: "pop 恢复 · list 查看列表" },
  { value: "git remote -v", desc: "查看远程仓库地址", args: "-v 显示 fetch/push 的 URL" },
  { value: "git clone", desc: "克隆远程仓库", args: "后跟仓库 URL" },
  { value: "git init", desc: "初始化本地仓库", args: "" },
  { value: "git reset", desc: "重置暂存区或提交", args: "--hard 丢弃改动（慎用）· --soft 仅回退提交" },
  { value: "git revert", desc: "反向提交撤销变更", args: "后跟提交哈希" },
  { value: "git tag", desc: "查看或创建标签", args: "-a 创建带注释标签" },
  { value: "git show", desc: "查看提交详情", args: "后跟提交哈希，默认最新提交" },
  // Docker
  { value: "docker ps", desc: "查看运行中的容器", args: "" },
  { value: "docker ps -a", desc: "查看所有容器", args: "-a 包含已停止的容器" },
  { value: "docker images", desc: "查看本地镜像", args: "" },
  { value: "docker run", desc: "创建并启动容器", args: "-d 后台 · -p 端口映射 · --name 命名" },
  { value: "docker stop", desc: "停止容器", args: "后跟容器名或 ID" },
  { value: "docker start", desc: "启动已有容器", args: "后跟容器名或 ID" },
  { value: "docker rm", desc: "删除容器", args: "-f 强制删除运行中的容器" },
  { value: "docker rmi", desc: "删除镜像", args: "-f 强制删除" },
  { value: "docker logs", desc: "查看容器日志", args: "-f 跟随日志 · --tail 末尾行数" },
  { value: "docker exec", desc: "在容器内执行命令", args: "-it 交互模式，如 docker exec -it c bash" },
  { value: "docker inspect", desc: "查看容器详细信息", args: "后跟容器名或 ID" },
  { value: "docker compose up -d", desc: "后台启动编排服务", args: "-d 后台运行，--build 重建镜像" },
  { value: "docker compose down", desc: "停止并移除编排服务", args: "-v 同时移除数据卷" },
  // Kubernetes
  { value: "kubectl get pods", desc: "查看 Pod 列表", args: "-n 指定命名空间 · -o wide 详细信息" },
  { value: "kubectl get svc", desc: "查看服务列表", args: "-n 指定命名空间" },
  { value: "kubectl get nodes", desc: "查看节点列表", args: "-o wide 显示 IP 与系统" },
  { value: "kubectl describe pod", desc: "查看 Pod 详情", args: "后跟 Pod 名" },
  { value: "kubectl logs", desc: "查看容器日志", args: "-f 跟随 · -c 指定容器" },
  { value: "kubectl apply -f", desc: "应用 YAML 配置", args: "-f 后跟 YAML 文件或目录" },
  { value: "kubectl delete pod", desc: "删除 Pod", args: "后跟 Pod 名，--force 强制" },
  { value: "kubectl exec", desc: "在 Pod 内执行命令", args: "后跟 Pod 名，-it 进入交互" },
  // 终端自身
  { value: "clear", desc: "清空终端屏幕", args: "" },
  { value: "exit", desc: "退出当前会话", args: "" },
  { value: "logout", desc: "注销登录", args: "" },
  { value: "man", desc: "查看命令手册", args: "后跟命令名，如 man ls" },
  { value: "help", desc: "查看 shell 帮助", args: "" },
  { value: "python3", desc: "启动 Python 3", args: "-c 执行单行代码" },
  { value: "node", desc: "启动 Node.js", args: "-e 执行单行代码" },
  { value: "npm", desc: "Node 包管理器", args: "install/run test 等子命令" },
  { value: "pnpm", desc: "快速 Node 包管理器", args: "install/add 等子命令" },
  { value: "cargo", desc: "Rust 包管理器", args: "build/run/test 等子命令" },
  { value: "make", desc: "执行 Makefile 构建", args: "-j 并行数，如 make -j4" },
];

/** 命令 → { desc, args }，供历史命令命中词库时复用。 */
const BUILTIN_MAP = new Map(
  BUILTIN_COMMANDS.map((c) => [c.value, { desc: c.desc, args: c.args || "" }])
);

/** 需要拦截的按键常量（与 xterm onData 的文本一致） */
export const KEY = {
  BACKSPACE: "\x7f",
  ENTER: "\r",
  TAB: "\t",
  ESC: "\x1b",
  UP: "\x1b[A",
  DOWN: "\x1b[B",
};

/** 读取历史命令（本地 localStorage，损坏数据静默忽略）。 */
export function loadHistory() {
  try {
    const raw = localStorage.getItem(HISTORY_KEY);
    if (!raw) return [];
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return [];
    return arr
      .filter((s) => typeof s === "string" && s.length > 0 && s.length <= 500)
      .slice(0, MAX_HISTORY);
  } catch {
    return [];
  }
}

/** 提交一条命令到历史：去重、最新在前、限量。 */
export function pushHistory(command) {
  const cmd = command.trim();
  if (!cmd || cmd.length > 500) return;
  const hist = loadHistory();
  const next = [cmd, ...hist.filter((h) => h !== cmd)].slice(0, MAX_HISTORY);
  try {
    localStorage.setItem(HISTORY_KEY, JSON.stringify(next));
  } catch {
    // 存储不可用时静默忽略，不影响终端功能
  }
}

/**
 * 根据当前输入行给出候选。
 * 返回 [{ value, source, desc, args }]，
 * source 为 "custom"（用户自定义）| "history" | "builtin"，
 * desc 为中文描述、args 为参数说明（无说明时为空串）。
 * 自定义命令优先于内置词库：同名命令以用户填写的描述为准。
 */
export function getSuggestions(lineBuffer, customCommands = []) {
  const prefix = String(lineBuffer || "").trimStart();
  if (!prefix) return [];

  const hist = loadHistory();
  const customMap = new Map();
  for (const c of Array.isArray(customCommands) ? customCommands : []) {
    if (c && typeof c.command === "string" && c.command.trim()) {
      customMap.set(c.command.trim(), typeof c.desc === "string" ? c.desc.trim() : "");
    }
  }
  const pool = new Set([...BUILTIN_MAP.keys(), ...customMap.keys(), ...hist]);
  const matched = [];
  for (const value of pool) {
    if (value === prefix || !value.startsWith(prefix)) continue;
    const isCustom = customMap.has(value);
    const meta = BUILTIN_MAP.get(value);
    matched.push({
      value,
      source: isCustom ? "custom" : hist.includes(value) ? "history" : "builtin",
      desc: isCustom ? customMap.get(value) : meta?.desc || "",
      args: isCustom ? "" : meta?.args || "",
    });
  }
  // 自定义 > 历史 > 内置；同类短候选优先，其次字典序
  const rank = { custom: 0, history: 1, builtin: 2 };
  matched.sort((a, b) => {
    if (a.source !== b.source) return rank[a.source] - rank[b.source];
    return a.value.length - b.value.length || a.value.localeCompare(b.value);
  });
  return matched.slice(0, MAX_SUGGESTIONS);
}

/**
 * 追踪当前输入行缓冲：只处理可打印单字符与 Backspace，其余按键返回空串。
 * 这样能覆盖绝大多数「逐字敲命令」场景，且不会在复杂编辑键后给出错误候选。
 */
export function trackLine(buffer, data) {
  if (data === KEY.BACKSPACE) return buffer.slice(0, -1);
  if (data.length === 1 && data.charCodeAt(0) >= 0x20) return buffer + data;
  return "";
}
