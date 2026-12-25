//! AI 助手：调用 OpenAI 兼容的 Chat Completions API，把自然语言转换成一条 shell 命令。
//!
//! 前端 CSP 只放行 ipc:，无法直连外部 LLM，因此由本模块代发请求。
//! API Key 由前端从设置传入，仅在本进程中用于这一次请求，不落盘、不回传。

use std::sync::{Arc, OnceLock};
use std::time::Duration;

use serde_json::json;

/// 系统提示词：约束模型只输出一条可直接执行的命令，不夹带解释或 Markdown。
const SYSTEM_PROMPT: &str = "\
你是一个终端命令生成助手。根据用户需求和目标机环境，生成一条最合适的 shell 命令。\
严格要求：\
1. 只输出命令本身，不要任何解释、注释、标题或 Markdown 代码块。\
2. 只输出单行命令；如需组合操作用 && 或 ; 连接。\
3. 严格针对给定的目标机系统与交互 shell 生成命令：只使用其中已确认可用的工具；\
不要输出 macOS/BSD 或 Ubuntu 等其它系统专属的参数与命令（除非目标机就是该系统）。\
4. 路径或参数含空格、中文、特殊字符时用单引号正确包裹；需要特权时显式使用 sudo。\
5. 优先使用 POSIX 通用命令；除非用户明确指定，不要使用交互式程序。\
6. 如果用户需求无法用一条命令完成，输出一条最接近的、安全的命令。\
不要输出除命令以外的任何内容。";

/// 截断错误响应体，避免把整页 HTML 塞进提示。
fn brief(s: &str, max: usize) -> String {
    let s = s.trim();
    if s.chars().count() <= max {
        return s.to_string();
    }
    s.chars().take(max).collect::<String>() + "…"
}

/// 从 OpenAI 兼容错误响应中提取可读文案（如 {"error":{"message":"..."}}），
/// 避免把整段 JSON 原文塞给用户——那既冗长又容易把前端提示位撑破。
fn api_error_message(body: &str) -> String {
    if let Ok(v) = serde_json::from_str::<serde_json::Value>(body) {
        let msg = v
            .get("error")
            .and_then(|e| e.get("message").or_else(|| e.get("msg")))
            .or_else(|| v.get("message"))
            .and_then(|m| m.as_str());
        if let Some(msg) = msg {
            let msg = msg.trim();
            if !msg.is_empty() {
                return brief(msg, 60);
            }
        }
    }
    brief(body, 60)
}

/// 清洗模型输出：去掉 Markdown 代码围栏、只保留首行命令。
fn clean_command(raw: &str) -> String {
    let mut s = raw.trim();
    // 去掉 ```sh / ```bash / ``` 围栏
    if s.starts_with("```") {
        if let Some(nl) = s.find('\n') {
            s = &s[nl + 1..];
        }
        if let Some(pos) = s.find("```") {
            s = &s[..pos];
        }
        s = s.trim();
    }
    // 只取第一行，去掉行首提示符
    let first = s.lines().next().unwrap_or("").trim();
    let first = first.strip_prefix("$ ").unwrap_or(first).trim();
    first.to_string()
}

/// 进程内共享的 HTTP Agent：TLS 后端（Windows schannel）初始化较慢，
/// 每次请求重建会让点击「生成」后出现明显卡顿；缓存后只初始化一次。
fn shared_agent() -> Result<&'static ureq::Agent, String> {
    static AGENT: OnceLock<Result<ureq::Agent, String>> = OnceLock::new();
    AGENT
        .get_or_init(|| {
            let tls = ureq::native_tls::TlsConnector::new()
                .map_err(|e| format!("初始化 TLS 失败：{e}"))?;
            Ok(ureq::AgentBuilder::new().tls_connector(Arc::new(tls)).build())
        })
        .as_ref()
        .map_err(|e| e.clone())
}

/// 生成命令。同步阻塞：Tauri 会把 #[tauri::command] 的同步函数放到阻塞线程池，
/// 不会卡住异步运行时。
pub fn generate_command(
    base_url: &str,
    api_key: &str,
    model: &str,
    prompt: &str,
    cwd: &str,
    env: &str,
) -> Result<String, String> {
    let base_url = base_url.trim().trim_end_matches('/');
    if base_url.is_empty() {
        return Err("未配置接口地址，请到「设置 → 智能助手」填写模型接口地址".into());
    }
    if api_key.trim().is_empty() {
        return Err("未配置 API Key，请到「设置 → 智能助手」填写 API Key".into());
    }
    if model.trim().is_empty() {
        return Err("未配置模型 ID，请到「设置 → 智能助手」填写模型 ID".into());
    }
    if prompt.trim().is_empty() {
        return Err("请输入你想要做的事情".into());
    }

    // OpenAI 兼容端点：base URL 通常到 /v4 或 /v1，补上 /chat/completions
    let url = if base_url.ends_with("/chat/completions") {
        base_url.to_string()
    } else {
        format!("{base_url}/chat/completions")
    };

    let mut user_content = String::new();
    if !env.trim().is_empty() {
        user_content.push_str(env.trim());
        user_content.push('\n');
    }
    if !cwd.trim().is_empty() {
        user_content.push_str(&format!("当前工作目录：{}\n", cwd.trim()));
    }
    user_content.push_str(&format!("用户需求：{}", prompt.trim()));

    crate::logger::log(
        "INFO",
        "ai",
        &format!(
            "generate model={} cwd={} env={} prompt={}",
            model.trim(),
            cwd.trim(),
            env.trim(),
            brief(prompt, 120)
        ),
    );

    // ureq 2.x 的 native-tls feature 仅提供适配器，需显式构造 Agent 注册 TLS 后端；
    // crate 级的 ureq::post() 不会自动启用它，否则 HTTPS 报 "no TLS backend configured"。
    // Agent 进程内复用（见 shared_agent），避免每次点击都重新初始化 TLS 造成卡顿。
    let agent = shared_agent()?;

    let payload = json!({
        "model": model.trim(),
        "messages": [
            { "role": "system", "content": SYSTEM_PROMPT },
            { "role": "user", "content": user_content }
        ],
        "temperature": 0.0,
        "stream": false
    });

    // 免费模型常因并发触发 429（访问量过大）。对 429/5xx 做有限重试 + 短退避，
    // 显著提升可用性；其余错误立即返回并给出中文提示。
    let max_attempts = 3;
    let mut last_error = String::new();
    let mut response = None;
    for attempt in 0..max_attempts {
        match agent
            .post(&url)
            .set("Authorization", &format!("Bearer {}", api_key.trim()))
            .set("Content-Type", "application/json")
            .timeout(Duration::from_secs(45))
            .send_json(payload.clone())
        {
            Ok(resp) => {
                response = Some(resp);
                break;
            }
            Err(ureq::Error::Status(code, resp)) => {
                let body = resp.into_string().unwrap_or_default();
                let retryable = code == 429 || code >= 500;
                // 429 固定为一句简洁提示，不再拼 JSON 原文；其余错误只取 message 字段。
                last_error = if code == 429 {
                    "模型繁忙，请稍后再试".into()
                } else {
                    format!("模型服务返回 HTTP {code}：{}", api_error_message(&body))
                };
                if !retryable || attempt + 1 >= max_attempts {
                    return Err(last_error);
                }
                std::thread::sleep(Duration::from_millis(600 * (attempt as u64 + 1)));
            }
            Err(ureq::Error::Transport(t)) => {
                return Err(format!("网络请求失败：{t}"));
            }
        }
    }
    let response = response.ok_or_else(|| last_error)?;

    let value: serde_json::Value = response
        .into_json()
        .map_err(|e| format!("解析模型响应失败：{e}"))?;

    let content = value["choices"][0]["message"]["content"]
        .as_str()
        .ok_or_else(|| format!("模型响应中没有命令内容：{}", api_error_message(&value.to_string())))?;

    let command = clean_command(content);
    if command.is_empty() {
        return Err("模型返回了空命令，请换个说法重试".into());
    }
    crate::logger::log(
        "DEBUG",
        "ai",
        &format!("raw={} command={}", brief(content, 240), brief(&command, 240)),
    );
    Ok(command)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tls_backend_initializes() {
        // 回归测试：native-tls 必须能构造出 TLS 后端，否则 HTTPS 请求会报
        // "no TLS backend is configured"。
        let tls = ureq::native_tls::TlsConnector::new().expect("TLS 后端初始化失败");
        let agent = ureq::AgentBuilder::new()
            .tls_connector(Arc::new(tls))
            .build();
        // Agent 构造成功即说明 TLS 后端已注册（不发起真实网络请求）
        let _ = agent;
    }

    #[test]
    fn empty_config_rejected() {
        assert!(generate_command("", "key", "model", "hi", "", "").is_err());
        assert!(generate_command("https://x", "", "model", "hi", "", "").is_err());
        assert!(generate_command("https://x", "key", "", "hi", "", "").is_err());
        assert!(generate_command("https://x", "key", "model", "", "", "").is_err());
    }

    #[test]
    fn api_error_message_extracts_only_message() {
        let body = r#"{"error":{"code":"1305","message":"该模型当前访问量过大，请您稍后再试"}}"#;
        assert_eq!(api_error_message(body), "该模型当前访问量过大，请您稍后再试");
        // 纯文本兜底也要限制长度
        let long = "x".repeat(120);
        assert_eq!(api_error_message(&long).chars().count(), 61); // 60 + "…"
    }

    #[test]
    fn clean_command_strips_fences_and_extra_lines() {
        assert_eq!(clean_command("```bash\nls -la\n```"), "ls -la");
        assert_eq!(clean_command("$ ls -la"), "ls -la");
        assert_eq!(clean_command("ls -la\n解释：列出文件"), "ls -la");
        assert_eq!(clean_command("   pwd   \n"), "pwd");
    }

    /// 真实链路验证（默认跳过）。用 `cargo test -- --ignored` 且设置环境变量后运行：
    ///   MIAO_AI_KEY / MIAO_AI_URL / MIAO_AI_MODEL
    #[test]
    #[ignore = "需要真实 API Key 与网络，手动运行"]
    fn live_api_smoke() {
        let key = std::env::var("MIAO_AI_KEY").expect("请设置 MIAO_AI_KEY");
        let url = std::env::var("MIAO_AI_URL").unwrap_or_else(|_| "https://open.bigmodel.cn/api/paas/v4".into());
        let model = std::env::var("MIAO_AI_MODEL").unwrap_or_else(|_| "glm-4.7-flash".into());
        let cmd = generate_command(&url, &key, &model, "列出当前目录下的所有文件", "/tmp", "")
            .expect("真实 API 调用失败");
        assert!(!cmd.is_empty(), "返回了空命令");
        eprintln!("生成的命令: {cmd}");
    }
}
