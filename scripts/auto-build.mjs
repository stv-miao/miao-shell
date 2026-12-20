#!/usr/bin/env node
/**
 * miao-shell 自动构建监听脚本
 *
 * 持续监听源码变化，防抖后自动执行 tauri build，并把产物复制到 build-release。
 * 采用轮询文件指纹（mtime + size）而非 fs.watch，跨平台更可靠，也不会被
 * 构建自身产生的 dist/、target/ 变化误触发。
 *
 * 用法：
 *   node scripts/auto-build.mjs            完整构建（exe + 安装包，默认）
 *   node scripts/auto-build.mjs --fast     快速模式（--no-bundle，只出 exe）
 *   node scripts/auto-build.mjs --once     只构建一次后退出（可用于验证）
 */

import { spawn } from "node:child_process";
import { statSync, readdirSync, existsSync, mkdirSync, cpSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SRC_TAURI = path.join(ROOT, "src-tauri");
const OUT_DIR = path.join(ROOT, "build-release");
const BUNDLE_DIR = path.join(SRC_TAURI, "target", "release", "bundle");
const EXE_PATH = path.join(SRC_TAURI, "target", "release", "miao-shell.exe");

const argv = new Set(process.argv.slice(2));
const FAST = argv.has("--fast");
const ONCE = argv.has("--once");

const POLL_MS = 1200;      // 源码扫描间隔
const DEBOUNCE_MS = 2000;  // 静默多久后触发构建

// 需要监听的源码路径（相对项目根目录）
const WATCH_PATHS = [
  "src",
  "index.html",
  "package.json",
  "vite.config.js",
  "src-tauri/src",
  "src-tauri/Cargo.toml",
  "src-tauri/Cargo.lock",
  "src-tauri/build.rs",
  "src-tauri/tauri.conf.json",
  "src-tauri/capabilities",
  "src-tauri/icons",
];

// 纳入指纹计算的文件后缀
const CODE_EXT = new Set([
  ".js", ".jsx", ".ts", ".tsx", ".css", ".html",
  ".json", ".rs", ".toml", ".lock", ".png", ".ico", ".icns", ".svg",
]);

// 构建产物的目录，扫描时跳过，避免自触发
const SKIP_DIRS = new Set(["node_modules", "dist", "target", ".git", "build-release"]);

function now() {
  return new Date().toLocaleTimeString("zh-CN", { hour12: false });
}

function log(msg) {
  console.log(`[${now()}] ${msg}`);
}

/** 递归收集源码文件指纹：相对路径 -> mtimeMs:size */
function collectFingerprints() {
  const fp = new Map();
  const scan = (rel) => {
    const abs = path.join(ROOT, rel);
    let st;
    try {
      st = statSync(abs);
    } catch {
      return;
    }
    if (st.isDirectory()) {
      let entries;
      try {
        entries = readdirSync(abs, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        if (e.isDirectory() && SKIP_DIRS.has(e.name)) continue;
        scan(path.join(rel, e.name));
      }
    } else if (st.isFile()) {
      const ext = path.extname(abs).toLowerCase();
      if (CODE_EXT.has(ext)) {
        fp.set(rel, `${st.mtimeMs}:${st.size}`);
      }
    }
  };
  for (const rel of WATCH_PATHS) scan(rel);
  return fp;
}

/** 返回相对基线发生变化的文件列表 */
function diffFingerprints(base, cur) {
  const changed = [];
  for (const [k, v] of cur) {
    if (base.get(k) !== v) changed.push(k);
  }
  for (const k of base.keys()) {
    if (!cur.has(k)) changed.push(k);
  }
  return changed;
}

function runCommand(cmd, args) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, {
      cwd: ROOT,
      shell: true, // Windows 上 pnpm 是 .cmd，需要 shell
      stdio: "inherit",
    });
    child.on("error", (err) => {
      log(`启动命令失败: ${err.message}`);
      resolve(false);
    });
    child.on("close", (code) => resolve(code === 0));
  });
}

/** 把构建产物复制到 build-release 目录 */
function copyOutputs() {
  try {
    if (FAST) {
      // 快速模式只复制裸 exe（Tauri 资源已内嵌，可双击运行）
      if (!existsSync(EXE_PATH)) {
        log(`[WARN] 未找到 exe: ${EXE_PATH}`);
        return;
      }
      mkdirSync(OUT_DIR, { recursive: true });
      const dest = path.join(OUT_DIR, path.basename(EXE_PATH));
      cpSync(EXE_PATH, dest);
      log(` exe 已复制: ${dest}`);
    } else {
      // 完整模式复制 msi / nsis 安装包
      if (!existsSync(BUNDLE_DIR)) {
        log(`[WARN] 未找到安装包目录: ${BUNDLE_DIR}`);
        return;
      }
      rmSync(OUT_DIR, { recursive: true, force: true });
      mkdirSync(OUT_DIR, { recursive: true });
      cpSync(BUNDLE_DIR, OUT_DIR, { recursive: true });
      log(` 安装包已复制到: ${OUT_DIR}`);
    }
  } catch (e) {
    log(`[WARN] 复制产物失败: ${e.message}`);
  }
}

let building = false;
let pending = false;
let timer = null;
let baseline = collectFingerprints();

async function build(reason) {
  if (building) {
    pending = true;
    return;
  }
  building = true;
  const started = Date.now();
  log(`========== 开始构建（${reason}） ==========`);

  const args = FAST ? ["tauri", "build", "--no-bundle"] : ["tauri", "build"];
  log(`> pnpm ${args.join(" ")}`);
  const ok = await runCommand("pnpm", args);

  if (ok) {
    copyOutputs();
    const secs = ((Date.now() - started) / 1000).toFixed(1);
    log(`========== 构建成功（${secs}s） ==========`);
  } else {
    log(`========== 构建失败，请查看上方日志 ==========`);
  }

  // 重建基线，避免把产物变化误判为源码变化
  baseline = collectFingerprints();
  building = false;

  if (pending) {
    pending = false;
    schedule("构建期间又有新变化");
  }
}

function schedule(reason) {
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => {
    timer = null;
    build(reason);
  }, DEBOUNCE_MS);
  log(`检测到源码变化（${reason}），${DEBOUNCE_MS / 1000}s 后构建...`);
}

function tick() {
  if (building) return;
  const current = collectFingerprints();
  const changed = diffFingerprints(baseline, current);
  if (changed.length > 0) {
    baseline = current;
    const names = changed.slice(0, 3).map((p) => path.basename(p)).join(", ");
    schedule(changed.length > 3 ? `${names} 等 ${changed.length} 个文件` : names);
  }
}

function main() {
  log("miao-shell 自动构建已启动");
  log(`模式: ${FAST ? "快速（仅 exe，跳过安装包打包）" : "完整（exe + 安装包）"}`);
  log(`扫描间隔: ${POLL_MS}ms | 防抖: ${DEBOUNCE_MS}ms`);
  log("按 Ctrl+C 停止监听");

  if (ONCE) {
    build("单次构建").then(() => process.exit(0));
    return;
  }

  // 启动时先构建一次，确保产物与当前源码一致
  build("启动初始构建");

  const interval = setInterval(tick, POLL_MS);
  const stop = () => {
    clearInterval(interval);
    if (timer) clearTimeout(timer);
    log("已停止监听");
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

main();
