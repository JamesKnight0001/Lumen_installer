use std::env;
use std::fs;
use std::path::Path;
use std::process::Command;

fn main() {
    if env::var("CARGO_CFG_TARGET_OS").unwrap_or_default() != "windows" {
        return;
    }
    let manifest_dir = env::var("CARGO_MANIFEST_DIR").unwrap_or_else(|_| ".".into());
    let icon = Path::new(&manifest_dir)
        .join("..")
        .join("build")
        .join("icon.ico");
    println!("cargo:rerun-if-changed=build.rs");
    if !icon.exists() {
        return;
    }
    println!("cargo:rerun-if-changed={}", icon.display());

    let out_dir = env::var("OUT_DIR").unwrap();
    let rc = Path::new(&out_dir).join("installer_icon.rc");
    let res = Path::new(&out_dir).join("installer_icon.res");
    let icon_escaped = icon.to_string_lossy().replace('\\', "/");
    fs::write(&rc, format!("1 ICON \"{icon_escaped}\"\n")).expect("write .rc");

    let status = Command::new("windres")
        .arg(&rc)
        .arg("-O")
        .arg("coff")
        .arg("-o")
        .arg(&res)
        .status();
    if let Ok(st) = status {
        if st.success() {
            println!("cargo:rustc-link-arg={}", res.display());
        }
    }
}
