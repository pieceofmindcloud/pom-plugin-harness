//! The plugin's MCP tools (`tools` in `release/manifest.json`).
//!
//! The node calls a tool as the `rpc.tools.call` query; each tool maps to one
//! loopback route of the launcher (`runtime/agents-api.mjs`), called with the
//! plugin token like the node's proxy does. The launcher's JSON reply becomes
//! one MCP text block; an HTTP error status sets `is_error`.
//!
//! The node also hands the operator's answer to a notice to the plugin
//! (`notification.answer`); [`forward_answer`] passes it on to the launcher,
//! where an agent's `ask_user` waits for it.

use serde_json::{json, Value};
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::time::Duration;

/// The node gives one tool call 10 s (the plugin host serves one IPC request
/// at a time); the launcher keeps every tool route under about 8 s.
const CALL_TIMEOUT: Duration = Duration::from_secs(9);
/// The node takes at most 1 MiB of result.
const MAX_REPLY_BYTES: usize = 1 << 20;

fn encode_segment(value: &str) -> String {
    value
        .bytes()
        .map(|byte| {
            if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.') {
                (byte as char).to_string()
            } else {
                format!("%{byte:02X}")
            }
        })
        .collect()
}

/// The launcher route for one tool: `(method, path, body)`.
pub fn route(
    name: &str,
    arguments: &Value,
) -> Result<(&'static str, String, Option<Value>), String> {
    let agent = || {
        arguments["agent"]
            .as_str()
            .filter(|agent| !agent.is_empty())
            .map(encode_segment)
            .ok_or_else(|| "agent is required".to_owned())
    };
    let command = || {
        arguments["id"]
            .as_str()
            .filter(|id| !id.is_empty())
            .map(encode_segment)
            .ok_or_else(|| "id is required".to_owned())
    };
    Ok(match name {
        "list_agents" => ("GET", "/tools/agents".into(), None),
        "start_agent" => ("POST", "/tools/agents".into(), Some(arguments.clone())),
        "send_message" => (
            "POST",
            format!("/tools/agents/{}/message", agent()?),
            Some(json!({"text": arguments["text"]})),
        ),
        "read_agent" => {
            let since = arguments["since"]
                .as_u64()
                .map(|since| format!("?since={since}"))
                .unwrap_or_default();
            (
                "GET",
                format!("/tools/agents/{}/output{since}", agent()?),
                None,
            )
        }
        "open_herdr_tab" => ("POST", format!("/tools/agents/{}/focus", agent()?), None),
        "stop_agent" => ("DELETE", format!("/tools/agents/{}", agent()?), None),
        "set_model" => (
            "POST",
            format!("/tools/agents/{}/model", agent()?),
            Some(json!({"model": arguments["model"]})),
        ),
        "run_command" => ("POST", "/tools/commands".into(), Some(arguments.clone())),
        "read_command" => {
            let since = arguments["since"]
                .as_u64()
                .map(|since| format!("?since={since}"))
                .unwrap_or_default();
            (
                "GET",
                format!("/tools/commands/{}{since}", command()?),
                None,
            )
        }
        "stop_command" => ("DELETE", format!("/tools/commands/{}", command()?), None),
        _ => return Err(format!("unknown tool: {name}")),
    })
}

/// One HTTP/1.1 request to the launcher on loopback; `(status, body)`.
pub fn http(
    port: u16,
    token: &str,
    method: &str,
    path: &str,
    body: Option<&Value>,
) -> Result<(u16, String), String> {
    let address = SocketAddr::from(([127, 0, 0, 1], port));
    let mut stream = TcpStream::connect_timeout(&address, Duration::from_secs(5))
        .map_err(|error| format!("the harness launcher is not reachable: {error}"))?;
    stream
        .set_read_timeout(Some(CALL_TIMEOUT))
        .and_then(|()| stream.set_write_timeout(Some(Duration::from_secs(10))))
        .map_err(|error| error.to_string())?;
    let payload = body.map(Value::to_string).unwrap_or_default();
    let request = format!(
        "{method} {path} HTTP/1.1\r\nhost: 127.0.0.1:{port}\r\nx-pom-plugin-token: {token}\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{payload}",
        payload.len()
    );
    stream
        .write_all(request.as_bytes())
        .map_err(|error| error.to_string())?;
    let mut raw = Vec::new();
    stream
        .take((MAX_REPLY_BYTES + 64 * 1024) as u64)
        .read_to_end(&mut raw)
        .map_err(|error| format!("the harness launcher did not answer: {error}"))?;
    let text = String::from_utf8_lossy(&raw);
    let (head, body) = text
        .split_once("\r\n\r\n")
        .ok_or("the harness launcher sent no HTTP reply")?;
    let status = head
        .split_whitespace()
        .nth(1)
        .and_then(|code| code.parse::<u16>().ok())
        .ok_or("the harness launcher sent no HTTP status")?;
    let chunked = head.lines().any(|line| {
        line.to_ascii_lowercase().starts_with("transfer-encoding:")
            && line.to_ascii_lowercase().contains("chunked")
    });
    let body = if chunked {
        dechunk(body)
    } else {
        body.to_owned()
    };
    Ok((status, body))
}

fn dechunk(body: &str) -> String {
    let mut output = String::new();
    let mut rest = body;
    while let Some((size, after)) = rest.split_once("\r\n") {
        let Ok(size) = usize::from_str_radix(size.trim(), 16) else {
            break;
        };
        if size == 0 || after.len() < size {
            break;
        }
        output.push_str(&after[..size]);
        rest = after[size..].trim_start_matches("\r\n");
    }
    output
}

/// One MCP text block, cut until the serialized result fits the node's 1 MiB
/// (JSON escaping can grow the text up to six times).
fn text_result(text: String, is_error: bool) -> Value {
    let build = |text: &str| {
        let mut result = json!({"content": [{"type": "text", "text": text}]});
        if is_error {
            result["is_error"] = json!(true);
        }
        result
    };
    let mut text = text;
    loop {
        let result = build(&text);
        let size = result.to_string().len();
        if size <= MAX_REPLY_BYTES - 1024 {
            return result;
        }
        // Shrink in proportion to the overshoot; escaping is roughly uniform.
        let mut cut =
            (text.len() as u128 * (MAX_REPLY_BYTES - 1024) as u128 / size as u128) as usize;
        cut = cut.min(text.len() * 9 / 10);
        while !text.is_char_boundary(cut) {
            cut -= 1;
        }
        text.truncate(cut);
    }
}

/// `rpc.tools.call {params: {name, arguments}}` against the launcher on `port`.
pub fn call(port: u16, token: &str, request: &Value) -> Value {
    let params = &request["params"];
    let name = params["name"].as_str().unwrap_or_default();
    let arguments = if params["arguments"].is_object() {
        params["arguments"].clone()
    } else {
        json!({})
    };
    let (method, path, body) = match route(name, &arguments) {
        Ok(route) => route,
        Err(error) => return text_result(error, true),
    };
    match http(port, token, method, &path, body.as_ref()) {
        Ok((status, body)) => text_result(body, status >= 400),
        Err(error) => text_result(error, true),
    }
}

/// Hands `notification.answer`'s payload to the launcher, off the query thread.
pub fn forward_answer(port: u16, token: String, payload: Value) {
    std::thread::spawn(move || {
        let _ = http(
            port,
            &token,
            "POST",
            "/notifications/answer",
            Some(&payload),
        );
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader};
    use std::net::TcpListener;

    /// A launcher stand-in that records one request and answers `reply`.
    fn fake_launcher(status: u16, reply: &'static str) -> (u16, std::thread::JoinHandle<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let handle = std::thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let mut head = String::new();
            let mut length = 0;
            loop {
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                if let Some(value) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                    length = value.trim().parse().unwrap();
                }
                if line == "\r\n" {
                    break;
                }
                head.push_str(&line);
            }
            let mut body = vec![0; length];
            reader.read_exact(&mut body).unwrap();
            let mut stream = stream;
            write!(
                stream,
                "HTTP/1.1 {status} X\r\ncontent-type: application/json\r\ncontent-length: {}\r\n\r\n{reply}",
                reply.len()
            )
            .unwrap();
            format!("{head}\n{}", String::from_utf8(body).unwrap())
        });
        (port, handle)
    }

    #[test]
    fn tools_call_forwards_to_the_launcher_and_wraps_text() {
        let (port, seen) = fake_launcher(200, r#"{"id":"pi-1","status":"working"}"#);
        let result = call(
            port,
            "tok",
            &json!({"params": {"name": "start_agent", "arguments": {"kind": "pi", "task": "fix"}}, "profile": "admin"}),
        );
        assert_eq!(
            result,
            json!({"content": [{"type": "text", "text": r#"{"id":"pi-1","status":"working"}"#}]})
        );
        let seen = seen.join().unwrap();
        assert!(seen.starts_with("POST /tools/agents HTTP/1.1"), "{seen}");
        assert!(seen.contains("x-pom-plugin-token: tok"));
        assert!(seen.ends_with(r#"{"kind":"pi","task":"fix"}"#), "{seen}");
    }

    #[test]
    fn an_error_status_marks_the_result_as_an_error() {
        let (port, seen) = fake_launcher(404, r#"{"error":"no agent x"}"#);
        let result = call(
            port,
            "tok",
            &json!({"params": {"name": "read_agent", "arguments": {"agent": "x y", "since": 3}}}),
        );
        assert_eq!(result["is_error"], true);
        assert!(seen
            .join()
            .unwrap()
            .starts_with("GET /tools/agents/x%20y/output?since=3 "));
    }

    #[test]
    fn each_manifest_tool_has_a_route() {
        let manifest: Value =
            serde_json::from_str(include_str!("../release/manifest.json")).unwrap();
        let tools = manifest["tools"]["list"].as_array().unwrap();
        assert_eq!(tools.len(), 10);
        for tool in tools {
            let name = tool["name"].as_str().unwrap();
            route(
                name,
                &json!({"agent": "pi-1", "text": "x", "command": "ls", "id": "cmd-1"}),
            )
            .unwrap();
            assert!(tool["input_schema"].is_object());
        }
        assert!(route("nope", &json!({})).is_err());
        assert!(route("stop_agent", &json!({})).is_err());
        assert_eq!(
            route(
                "set_model",
                &json!({"agent": "pi 1", "model": "m@deepseek"})
            )
            .unwrap(),
            (
                "POST",
                "/tools/agents/pi%201/model".to_owned(),
                Some(json!({"model": "m@deepseek"}))
            )
        );
        assert!(route("read_command", &json!({})).is_err());
    }

    #[test]
    fn command_tools_map_to_the_command_routes() {
        let (method, path, body) = route(
            "run_command",
            &json!({"command": "git status", "cwd": "pom"}),
        )
        .unwrap();
        assert_eq!((method, path.as_str()), ("POST", "/tools/commands"));
        assert_eq!(body.unwrap()["command"], "git status");
        let (method, path, _) =
            route("read_command", &json!({"id": "cmd-3", "since": 120})).unwrap();
        assert_eq!(
            (method, path.as_str()),
            ("GET", "/tools/commands/cmd-3?since=120")
        );
        let (method, path, _) = route("stop_command", &json!({"id": "cmd/3"})).unwrap();
        assert_eq!(
            (method, path.as_str()),
            ("DELETE", "/tools/commands/cmd%2F3")
        );
    }

    #[test]
    fn the_result_fits_one_mib_after_json_escaping() {
        let result = text_result("\u{1}".repeat(400_000), false);
        assert!(result.to_string().len() <= MAX_REPLY_BYTES);
        assert!(!result["content"][0]["text"].as_str().unwrap().is_empty());
    }

    #[test]
    fn an_unreachable_launcher_is_an_error_result() {
        let port = TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap()
            .port();
        let result = call(port, "t", &json!({"params": {"name": "list_agents"}}));
        assert_eq!(result["is_error"], true);
    }
}
