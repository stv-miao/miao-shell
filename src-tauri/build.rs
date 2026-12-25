fn main() {
    // 确保替换图标后强制重新生成 Windows 资源（resource.lib / RT_ICON），
    // 否则 tauri-build 默认只监听 tauri.conf.json，Cargo 会继续链接旧图标。
    println!("cargo:rerun-if-changed=icons");
    tauri_build::build()
}
