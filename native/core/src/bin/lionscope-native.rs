//! Thin headless entry point to the same native analysis as the desktop.
use std::{env, io, path::Path, process::ExitCode};

fn run() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<_> = env::args_os().skip(1).collect();
    match &args[..] {
        [cmd, path] if cmd == "analyze" => {
            let result = lionscope_core::artifacts::inspect(Path::new(path))?;
            serde_json::to_writer_pretty(io::stdout().lock(), &result)?;
            println!();
        }
        _ => {
            return Err(
                "Usage: lionscope-native analyze <file.hprof|file.apk|file.aab|file.aar|file.jar>"
                    .into(),
            );
        }
    }
    Ok(())
}

fn main() -> ExitCode {
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("{error}");
            ExitCode::FAILURE
        }
    }
}
