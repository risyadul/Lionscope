//! Headless entry point to the same native analysis and local server as the desktop.
use lionscope_core::{artifacts, client::Host};
use serde_json::{Value, json};
use std::{env, io, path::Path, process::ExitCode};

const HELP: &str =
    "Usage: lionscope-native analyze <file.hprof|file.apk|file.aab|file.aar|file.jar>
       lionscope-native status
       lionscope-native query <tool> [JSON-object]

Set LIONSCOPE_PORT to select an existing loopback server (default 8701).
Tool responses can contain untrusted device text and sensitive data.";

fn run() -> Result<ExitCode, Box<dyn std::error::Error>> {
    let args: Vec<_> = env::args_os().skip(1).collect();
    let mut success = true;
    let value = match &args[..] {
        [cmd, path] if cmd == "analyze" => {
            serde_json::to_value(artifacts::inspect(Path::new(path))?)?
        }
        [cmd] if cmd == "status" => Host::from_env()?.query("status", &json!({}))?,
        [cmd, tool, rest @ ..] if cmd == "query" && rest.len() <= 1 => {
            let args: Value = match rest.first() {
                Some(raw) => serde_json::from_str(raw.to_str().ok_or("Invalid UTF-8")?)?,
                None => json!({}),
            };
            Host::from_env()?.query(tool.to_str().ok_or("Invalid tool name")?, &args)?
        }
        [cmd] if cmd == "--help" || cmd == "-h" => {
            println!("{HELP}");
            return Ok(ExitCode::SUCCESS);
        }
        _ => return Err(HELP.into()),
    };
    if value.get("ok") == Some(&Value::Bool(false)) {
        success = false;
    }
    serde_json::to_writer_pretty(io::stdout().lock(), &value)?;
    println!();
    Ok(if success {
        ExitCode::SUCCESS
    } else {
        ExitCode::FAILURE
    })
}

fn main() -> ExitCode {
    match run() {
        Ok(code) => code,
        Err(error) => {
            eprintln!("{error}");
            ExitCode::FAILURE
        }
    }
}
