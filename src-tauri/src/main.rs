#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod installer;

use installer::{ActionResult, DoctorReport, LocalProbeResult, ProgressUpdate, ReleaseInfo};
use tauri::{AppHandle, Emitter};

#[tauri::command]
async fn probe_local() -> LocalProbeResult {
    tokio::task::spawn_blocking(installer::probe_local)
        .await
        .unwrap_or_else(|_| installer::probe_local())
}

#[tauri::command]
async fn fetch_releases() -> ReleaseInfo {
    installer::fetch_releases().await
}

#[tauri::command]
async fn run_doctor() -> DoctorReport {
    tokio::task::spawn_blocking(installer::run_doctor)
        .await
        .unwrap_or_else(|_| installer::run_doctor())
}

#[tauri::command]
fn open_url(url: String) {
    installer::open_url(&url);
}

#[tauri::command]
fn open_folder(target: Option<String>) -> bool {
    installer::open_folder(target)
}

#[tauri::command]
fn cancel_install() {
    installer::cancel_active_install();
}

#[tauri::command]
async fn install(
    app: AppHandle,
    tag: String,
    ext_tag: Option<String>,
    with_llvm: bool,
) -> ActionResult {
    installer::install(tag, ext_tag, with_llvm, move |u: ProgressUpdate| {
        let _ = app.emit("progress", u);
    })
    .await
}

#[tauri::command]
async fn uninstall(app: AppHandle) -> ActionResult {
    tokio::task::spawn_blocking(move || {
        installer::uninstall(move |u: ProgressUpdate| {
            let _ = app.emit("progress", u);
        })
    })
    .await
    .unwrap_or_else(|e| ActionResult {
        ok: false,
        canceled: None,
        message: e.to_string(),
    })
}

fn cli_flag_value(args: &[String], flag: &str) -> Option<String> {
    let mut i = 0;
    while i < args.len() {
        if args[i] == flag && i + 1 < args.len() {
            return Some(args[i + 1].clone());
        }
        if let Some(rest) = args[i].strip_prefix(&format!("{flag}=")) {
            return Some(rest.to_string());
        }
        i += 1;
    }
    None
}

fn run_cli(args: &[String]) -> i32 {
    let is_uninstall = args.iter().any(|a| a == "--uninstall");
    let print_progress = |u: ProgressUpdate| {
        if let Some(st) = &u.status {
            if let Some(pct) = u.progress {
                println!("[{}%] {}", pct.round() as i32, st);
            } else {
                println!("{st}");
            }
        }
    };

    if is_uninstall {
        let res = installer::uninstall(print_progress);
        println!("{}", res.message);
        return if res.ok { 0 } else { 1 };
    }

    let tag = cli_flag_value(args, "--tag").unwrap_or_else(|| "latest".to_string());
    let ext_arg = cli_flag_value(args, "--ext");
    let ext_tag = match ext_arg.as_deref() {
        Some("none") => None,
        Some(v) => Some(v.to_string()),
        None => Some("latest".to_string()),
    };
    let with_llvm = !args.iter().any(|a| a == "--no-llvm");

    let rt = tokio::runtime::Runtime::new().expect("tokio runtime");
    let res = rt.block_on(installer::install(tag, ext_tag, with_llvm, print_progress));
    println!("{}", res.message);
    if res.ok {
        0
    } else {
        1
    }
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.iter().any(|a| a == "--silent" || a == "--uninstall") {
        std::process::exit(run_cli(&args));
    }

    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            probe_local,
            fetch_releases,
            run_doctor,
            open_url,
            open_folder,
            cancel_install,
            install,
            uninstall,
        ])
        .run(tauri::generate_context!())
        .expect("error running Lumen Installer");
}
