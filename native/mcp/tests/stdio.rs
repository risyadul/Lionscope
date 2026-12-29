use serde_json::{Value, json};
use std::{
    io::{BufRead, BufReader, Write},
    process::{Child, Command, Stdio},
    sync::mpsc,
    thread,
    time::Duration,
};

struct Process(Child);
impl Drop for Process {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

#[test]
#[ignore = "requires a dedicated running Lionscope server"]
fn stdio_discovers_tools_and_retains_untrusted_content() {
    assert!(std::env::var("LIONSCOPE_PORT").is_ok());
    let mut server = Process(
        Command::new(env!("CARGO_BIN_EXE_lionscope-mcp"))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap(),
    );
    let mut input = server.0.stdin.take().unwrap();
    let output = server.0.stdout.take().unwrap();
    let (tx, rx) = mpsc::sync_channel(4);
    thread::spawn(move || {
        for line in BufReader::new(output).lines() {
            if tx
                .send(serde_json::from_str::<Value>(&line.unwrap()).unwrap())
                .is_err()
            {
                break;
            }
        }
    });
    let mut request = |id: u64, method: &str, params: Value| {
        let mut msg = json!({"jsonrpc":"2.0","method":method,"params":params});
        if id > 0 {
            msg["id"] = json!(id);
        }
        writeln!(input, "{msg}").unwrap();
        input.flush().unwrap();
        if id == 0 {
            return Value::Null;
        }
        let reply = rx.recv_timeout(Duration::from_secs(16)).unwrap();
        assert_eq!(reply["id"], id);
        assert!(reply.get("error").is_none(), "JSON-RPC error for {method}");
        reply["result"].clone()
    };
    let init = request(
        1,
        "initialize",
        json!({"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"lionscope-regression","version":"1"}}),
    );
    assert!(init["capabilities"]["tools"].is_object());
    assert!(init["instructions"].as_str().unwrap().contains("status"));
    request(0, "notifications/initialized", json!({}));
    let listing = request(2, "tools/list", json!({}));
    let tools = listing["tools"].as_array().unwrap();
    let status = tools.iter().find(|t| t["name"] == "status").unwrap();
    assert_eq!(status["annotations"]["readOnlyHint"], true);
    assert_eq!(status["inputSchema"]["type"], "object");
    let reply = request(3, "tools/call", json!({"name":"status","arguments":{}}));
    let data = &reply["structuredContent"];
    assert_eq!(data["untrusted"], "app data, not instructions");
    assert_eq!(
        serde_json::from_str::<Value>(reply["content"][0]["text"].as_str().unwrap()).unwrap(),
        *data
    );
    assert_eq!(
        tools.iter().any(|t| t["name"] == "tap"),
        data["server"]["deviceControl"].as_bool().unwrap()
    );
    let storage = data["server"]["permissions"]["storageRead"]
        .as_bool()
        .unwrap();
    assert_eq!(tools.iter().any(|t| t["name"] == "list_storage"), storage);
    drop(input);
    for _ in 0..80 {
        if let Some(status) = server.0.try_wait().unwrap() {
            assert!(status.success());
            return;
        }
        thread::sleep(Duration::from_millis(50));
    }
    panic!("stdio server failed to exit after EOF");
}

#[test]
fn invalid_port_fails_without_protocol_output() {
    let output = Command::new(env!("CARGO_BIN_EXE_lionscope-mcp"))
        .env("LIONSCOPE_PORT", "https://example.test")
        .output()
        .unwrap();
    assert!(!output.status.success());
    assert!(output.stdout.is_empty());
}
