use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::env;
use std::ffi::c_void;
use std::fs;
use std::io::Write;
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};
use windows_sys::Win32::Foundation::{ERROR_MORE_DATA, LPARAM, WPARAM};
use windows_sys::Win32::Networking::WinHttp::{
    WinHttpAddRequestHeaders, WinHttpCloseHandle, WinHttpConnect, WinHttpOpen, WinHttpOpenRequest,
    WinHttpQueryDataAvailable, WinHttpQueryHeaders, WinHttpReadData, WinHttpReceiveResponse,
    WinHttpSendRequest, WinHttpSetOption, WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY,
    WINHTTP_ADDREQ_FLAG_ADD, WINHTTP_ADDREQ_FLAG_REPLACE, WINHTTP_FLAG_SECURE,
    WINHTTP_OPTION_CONNECT_TIMEOUT, WINHTTP_OPTION_RECEIVE_TIMEOUT,
    WINHTTP_OPTION_REDIRECT_POLICY, WINHTTP_OPTION_REDIRECT_POLICY_ALWAYS,
    WINHTTP_QUERY_FLAG_NUMBER, WINHTTP_QUERY_STATUS_CODE,
};
use windows_sys::Win32::System::Registry::{
    RegCloseKey, RegCreateKeyW, RegOpenKeyExW, RegQueryValueExW, RegSetValueExW, HKEY,
    HKEY_CURRENT_USER, KEY_READ, REG_EXPAND_SZ, REG_SZ,
};
use windows_sys::Win32::UI::Shell::ShellExecuteW;
use windows_sys::Win32::UI::WindowsAndMessaging::{
    SendMessageTimeoutW, HWND_BROADCAST, SMTO_ABORTIFHUNG, SW_SHOWNORMAL, WM_SETTINGCHANGE,
};

const CREATE_NO_WINDOW: u32 = 0x0800_0000;

pub const LUMEN_REPO: &str = "JamesKnight0001/Lumen";
pub const EXT_REPO: &str = "JamesKnight0001/Lumen_lang";
pub const LLVM_REPO: &str = "JamesKnight0001/lumen-llvm";
pub const LLVM_TAG: &str = "llvm-21.1.6-lumen";
pub const LLVM_ASSET: &str = "lumen-llvm-x86_64-windows-gnu.zip";
pub const LOCAL_TAG: &str = "local (workspace)";

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VersionLists {
    pub lumen: Vec<String>,
    pub ext: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalWorkspaceDetails {
    pub compiler: bool,
    pub lance: bool,
    pub ext: bool,
    pub llvm: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DoctorReport {
    pub compiler_version: Option<String>,
    pub lance_present: bool,
    pub llvm_present: bool,
    pub driver_ready: bool,
    pub cuda_ready: bool,
    pub on_path: bool,
    pub has_code: bool,
    pub bin_dir: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalProbeResult {
    pub here: bool,
    pub lance_present: bool,
    pub has_code: bool,
    pub llvm_here: bool,
    pub driver_ready: bool,
    pub cuda_ready: bool,
    pub on_path: bool,
    pub installed_version: Option<String>,
    pub local_workspace: bool,
    pub local_details: LocalWorkspaceDetails,
    pub bin_dir: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReleaseInfo {
    pub versions: VersionLists,
    pub private_or_offline: bool,
    pub has_token: bool,
    pub llvm_available_remote: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProbeResult {
    pub here: bool,
    pub lance_present: bool,
    pub has_code: bool,
    pub llvm_here: bool,
    pub driver_ready: bool,
    pub cuda_ready: bool,
    pub on_path: bool,
    pub installed_version: Option<String>,
    pub local_workspace: bool,
    pub local_details: LocalWorkspaceDetails,
    pub bin_dir: String,
    pub versions: VersionLists,
    pub private_or_offline: bool,
    pub has_token: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActionResult {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub canceled: Option<bool>,
    pub message: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallStage {
    pub id: String,
    pub label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    pub status: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProgressUpdate {
    pub status: Option<String>,
    pub progress: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub speed_bps: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub downloaded_bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total_bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stages: Option<Vec<InstallStage>>,
}

#[derive(Deserialize)]
struct GithubAsset {
    name: Option<String>,
    browser_download_url: Option<String>,
    url: Option<String>,
    size: Option<u64>,
}

#[derive(Deserialize)]
struct GithubRelease {
    tag_name: Option<String>,
    assets: Option<Vec<GithubAsset>>,
}

#[derive(Default)]
pub struct ChildTracker {
    pids: Mutex<HashSet<u32>>,
}

impl ChildTracker {
    pub fn track(&self, pid: u32) {
        if let Ok(mut g) = self.pids.lock() {
            g.insert(pid);
        }
    }

    pub fn untrack(&self, pid: u32) {
        if let Ok(mut g) = self.pids.lock() {
            g.remove(&pid);
        }
    }

    pub fn kill_all(&self) {
        let pids: Vec<u32> = self
            .pids
            .lock()
            .map(|mut g| g.drain().collect())
            .unwrap_or_default();
        for pid in pids {
            kill_pid_tree(pid);
        }
    }
}

fn kill_pid_tree(pid: u32) {
    let _ = Command::new("taskkill")
        .args(["/PID", &pid.to_string(), "/T", "/F"])
        .creation_flags(CREATE_NO_WINDOW)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
}

pub fn local_app_data() -> PathBuf {
    env::var_os("LOCALAPPDATA")
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            env::var_os("USERPROFILE")
                .map(PathBuf::from)
                .unwrap_or_else(|| PathBuf::from("C:\\Users\\Default"))
                .join("AppData")
                .join("Local")
        })
}

pub fn root_dir() -> PathBuf {
    local_app_data().join("Lumen")
}

pub fn bin_dir() -> PathBuf {
    root_dir().join("bin")
}

pub fn exe_path() -> PathBuf {
    bin_dir().join("lumen.exe")
}

pub fn lance_path() -> PathBuf {
    bin_dir().join("lumenlance.exe")
}

pub fn llvm_dir() -> PathBuf {
    root_dir().join("llvm")
}

fn workspace_roots() -> Vec<PathBuf> {
    let mut cands = Vec::new();
    if let Ok(exe) = env::current_exe() {
        let mut p = exe.parent().map(Path::to_path_buf);
        for _ in 0..5 {
            if let Some(dir) = p {
                cands.push(dir.clone());
                p = dir.parent().map(Path::to_path_buf);
            }
        }
    }
    if let Ok(cwd) = env::current_dir() {
        cands.push(cwd.clone());
        if let Some(parent) = cwd.parent() {
            cands.push(parent.to_path_buf());
        }
    }
    let mut seen = HashSet::new();
    let mut valid = Vec::new();
    for c in cands {
        let norm = fs::canonicalize(&c).unwrap_or(c);
        if !seen.insert(norm.clone()) {
            continue;
        }
        if norm.join("Lumen").exists()
            || norm.join("Lumenlance").exists()
            || norm.join("Lumen_lang").exists()
        {
            valid.push(norm);
        }
    }
    valid
}

pub fn parse_vsix_version(name: &str) -> (u64, u64, u64) {
    let lower = name.to_ascii_lowercase();
    let Some(rest) = lower.strip_prefix("lumen-lang-") else {
        return (0, 0, 0);
    };
    let Some(ver) = rest.strip_suffix(".vsix") else {
        return (0, 0, 0);
    };
    let parts: Vec<u64> = ver.split('.').filter_map(|p| p.parse().ok()).collect();
    if parts.len() == 3 {
        (parts[0], parts[1], parts[2])
    } else {
        (0, 0, 0)
    }
}

pub fn local_lumen_exe() -> Option<PathBuf> {
    for root in workspace_roots() {
        for prof in ["release", "debug"] {
            let p = root
                .join("Lumen")
                .join("compiler")
                .join("target")
                .join(prof)
                .join("lumen.exe");
            if p.is_file() {
                return Some(p);
            }
        }
    }
    None
}

pub fn local_lance_exe() -> Option<PathBuf> {
    for root in workspace_roots() {
        for prof in ["release", "debug"] {
            let p = root
                .join("Lumenlance")
                .join("server")
                .join("target")
                .join(prof)
                .join("lumenlance.exe");
            if p.is_file() {
                return Some(p);
            }
        }
    }
    None
}

pub fn local_ext_vsix() -> Option<PathBuf> {
    for root in workspace_roots() {
        let dir = root.join("Lumen_lang");
        if let Ok(rd) = fs::read_dir(&dir) {
            let mut vsixes: Vec<(String, PathBuf)> = rd
                .filter_map(|e| e.ok())
                .filter_map(|e| {
                    let name = e.file_name().to_string_lossy().into_owned();
                    let lower = name.to_ascii_lowercase();
                    if lower.starts_with("lumen-lang-") && lower.ends_with(".vsix") {
                        Some((name, e.path()))
                    } else {
                        None
                    }
                })
                .collect();
            vsixes.sort_by(|a, b| {
                parse_vsix_version(&b.0)
                    .cmp(&parse_vsix_version(&a.0))
                    .then_with(|| b.0.cmp(&a.0))
            });
            if let Some((_, p)) = vsixes.into_iter().next() {
                return Some(p);
            }
        }
    }
    None
}

pub enum LocalLlvm {
    Zip(PathBuf),
    Dir(PathBuf),
}

pub fn local_llvm_source() -> Option<LocalLlvm> {
    for root in workspace_roots() {
        let zip = root.join("lumen-llvm").join("dist").join(LLVM_ASSET);
        if zip.is_file() {
            return Some(LocalLlvm::Zip(zip));
        }
        let dir = root.join("lumen-llvm").join("dist").join("lumen-llvm");
        if dir.join("bin").join("clang.exe").is_file() {
            return Some(LocalLlvm::Dir(dir));
        }
    }
    None
}

pub fn llvm_here() -> bool {
    let b = llvm_dir().join("bin");
    b.join("clang.exe").is_file()
        && (b.join("lld.exe").is_file() || b.join("ld.lld.exe").is_file())
}

pub fn driver_ready() -> bool {
    llvm_dir().join("bin").join("lld-link.exe").is_file()
}

pub fn cuda_ready() -> bool {
    let sys_root = env::var_os("SystemRoot")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("C:\\Windows"));
    sys_root.join("System32").join("nvcuda.dll").is_file()
}

pub fn find_code_cmd() -> Option<PathBuf> {
    let mut cands = Vec::new();
    let local = local_app_data();
    let pf = env::var_os("ProgramFiles")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("C:\\Program Files"));
    let pf86 = env::var_os("ProgramFiles(x86)")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("C:\\Program Files (x86)"));
    cands.push(
        local
            .join("Programs")
            .join("Microsoft VS Code")
            .join("bin")
            .join("code.cmd"),
    );
    cands.push(pf.join("Microsoft VS Code").join("bin").join("code.cmd"));
    cands.push(pf86.join("Microsoft VS Code").join("bin").join("code.cmd"));
    if let Some(path_var) = env::var_os("PATH") {
        for dir in env::split_paths(&path_var) {
            cands.push(dir.join("code.cmd"));
            cands.push(dir.join("code.exe"));
        }
    }
    cands.into_iter().find(|p| p.is_file())
}

pub fn has_code() -> bool {
    find_code_cmd().is_some()
}

pub fn to_wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

pub fn reg_read_string(root: HKEY, subkey: &str, value_name: &str) -> Option<String> {
    let subkey_w = to_wide(subkey);
    let val_w = to_wide(value_name);
    let mut hkey: HKEY = std::ptr::null_mut();
    let st = unsafe { RegOpenKeyExW(root, subkey_w.as_ptr(), 0, KEY_READ, &mut hkey) };
    if st != 0 || hkey.is_null() {
        return None;
    }
    let mut kind: u32 = 0;
    let mut byte_len: u32 = 0;
    let st1 = unsafe {
        RegQueryValueExW(
            hkey,
            val_w.as_ptr(),
            std::ptr::null_mut(),
            &mut kind,
            std::ptr::null_mut(),
            &mut byte_len,
        )
    };
    if (st1 != 0 && st1 != ERROR_MORE_DATA) || byte_len == 0 {
        unsafe {
            RegCloseKey(hkey);
        }
        return None;
    }
    let mut buf = vec![0u16; (byte_len as usize + 1) / 2];
    let mut read_len = (buf.len() * 2) as u32;
    let st2 = unsafe {
        RegQueryValueExW(
            hkey,
            val_w.as_ptr(),
            std::ptr::null_mut(),
            &mut kind,
            buf.as_mut_ptr() as *mut u8,
            &mut read_len,
        )
    };
    unsafe {
        RegCloseKey(hkey);
    }
    if st2 != 0 || (kind != REG_SZ && kind != REG_EXPAND_SZ) {
        return None;
    }
    let words = (read_len as usize / 2).min(buf.len());
    let s = String::from_utf16_lossy(&buf[..words]);
    Some(s.trim_end_matches('\0').to_string())
}

fn read_user_path() -> String {
    reg_read_string(HKEY_CURRENT_USER, "Environment", "Path")
        .unwrap_or_else(|| env::var("PATH").unwrap_or_default())
}

pub fn is_on_path() -> bool {
    let target = bin_dir().to_string_lossy().to_ascii_lowercase();
    read_user_path()
        .split(';')
        .map(|s| s.trim().to_ascii_lowercase())
        .any(|e| e == target)
}

pub fn compute_updated_path(current: &str, entry: &str, add: bool) -> Option<String> {
    let entry_norm = entry.trim();
    let entry_low = entry_norm.to_ascii_lowercase();
    let mut parts: Vec<String> = current
        .split(';')
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    if add {
        if parts.iter().any(|p| p.to_ascii_lowercase() == entry_low) {
            return None;
        }
        parts.push(entry_norm.to_string());
        Some(parts.join(";"))
    } else {
        let orig_len = parts.len();
        parts.retain(|p| p.to_ascii_lowercase() != entry_low);
        if parts.len() == orig_len {
            return None;
        }
        Some(parts.join(";"))
    }
}

fn write_user_path(next_path: &str) -> Result<(), String> {
    let subkey_w = to_wide("Environment");
    let val_w = to_wide("Path");
    let mut hkey: HKEY = std::ptr::null_mut();
    let st = unsafe { RegCreateKeyW(HKEY_CURRENT_USER, subkey_w.as_ptr(), &mut hkey) };
    if st != 0 || hkey.is_null() {
        return Err(format!("open HKCU\\Environment failed: {st}"));
    }
    let data_w = to_wide(next_path);
    let reg_ty = if next_path.contains('%') {
        REG_EXPAND_SZ
    } else {
        REG_SZ
    };
    let st2 = unsafe {
        RegSetValueExW(
            hkey,
            val_w.as_ptr(),
            0,
            reg_ty,
            data_w.as_ptr() as *const u8,
            (data_w.len() * 2) as u32,
        )
    };
    unsafe {
        RegCloseKey(hkey);
    }
    if st2 != 0 {
        return Err(format!("write User PATH failed: {st2}"));
    }

    let env_w = to_wide("Environment");
    let mut result: usize = 0;
    unsafe {
        SendMessageTimeoutW(
            HWND_BROADCAST,
            WM_SETTINGCHANGE,
            0 as WPARAM,
            env_w.as_ptr() as LPARAM,
            SMTO_ABORTIFHUNG,
            1500,
            &mut result,
        );
    }
    Ok(())
}

fn add_to_path() -> Result<(), String> {
    let cur = read_user_path();
    let target = bin_dir().to_string_lossy().into_owned();
    if let Some(next) = compute_updated_path(&cur, &target, true) {
        write_user_path(&next)?;
    }
    Ok(())
}

fn remove_from_path() -> Result<(), String> {
    let cur = read_user_path();
    let target = bin_dir().to_string_lossy().into_owned();
    if let Some(next) = compute_updated_path(&cur, &target, false) {
        write_user_path(&next)?;
    }
    Ok(())
}

fn installed_version() -> Option<String> {
    let exe = exe_path();
    if !exe.is_file() {
        return None;
    }
    let out = Command::new(exe)
        .arg("--version")
        .creation_flags(CREATE_NO_WINDOW)
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let s = String::from_utf8_lossy(&out.stdout);
    let line = s.lines().next()?.trim();
    if line.is_empty() {
        None
    } else {
        Some(line.to_string())
    }
}

fn get_github_token() -> Option<String> {
    for var in ["LUMEN_GITHUB_TOKEN", "GITHUB_TOKEN"] {
        if let Ok(v) = env::var(var) {
            let trimmed = v.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    None
}

struct HInternetGuard(*mut c_void);

impl Drop for HInternetGuard {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                WinHttpCloseHandle(self.0);
            }
        }
    }
}

fn parse_url_parts(url: &str) -> Result<(bool, String, u16, String), String> {
    let (https, rest) = if let Some(r) = url.strip_prefix("https://") {
        (true, r)
    } else if let Some(r) = url.strip_prefix("http://") {
        (false, r)
    } else {
        return Err(format!("Unsupported URL scheme: {url}"));
    };
    let (host_port, path) = match rest.find('/') {
        Some(idx) => (&rest[..idx], &rest[idx..]),
        None => (rest, "/"),
    };
    let (host, port) = match host_port.rsplit_once(':') {
        Some((h, p)) if !h.contains(']') => (
            h.to_string(),
            p.parse::<u16>().unwrap_or(if https { 443 } else { 80 }),
        ),
        _ => (host_port.to_string(), if https { 443 } else { 80 }),
    };
    Ok((https, host, port, path.to_string()))
}

fn winhttp_open_request(
    url: &str,
    accept: &str,
    timeout_ms: u32,
) -> Result<(HInternetGuard, HInternetGuard, HInternetGuard, u32), (Option<u16>, String)> {
    let (https, host, port, path) = parse_url_parts(url).map_err(|e| (None, e))?;
    let ua_w = to_wide("LumenInstaller/1.6.0");
    let h_sess = unsafe {
        WinHttpOpen(
            ua_w.as_ptr(),
            WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY,
            std::ptr::null(),
            std::ptr::null(),
            0,
        )
    };
    if h_sess.is_null() {
        return Err((None, "WinHttpOpen failed".into()));
    }
    let sess = HInternetGuard(h_sess);

    let t_ms: u32 = timeout_ms;
    unsafe {
        WinHttpSetOption(
            sess.0,
            WINHTTP_OPTION_CONNECT_TIMEOUT,
            &t_ms as *const u32 as *const c_void,
            std::mem::size_of::<u32>() as u32,
        );
        WinHttpSetOption(
            sess.0,
            WINHTTP_OPTION_RECEIVE_TIMEOUT,
            &t_ms as *const u32 as *const c_void,
            std::mem::size_of::<u32>() as u32,
        );
    }

    let host_w = to_wide(&host);
    let h_conn = unsafe { WinHttpConnect(sess.0, host_w.as_ptr(), port, 0) };
    if h_conn.is_null() {
        return Err((None, format!("WinHttpConnect failed for {host}")));
    }
    let conn = HInternetGuard(h_conn);

    let verb_w = to_wide("GET");
    let path_w = to_wide(&path);
    let flags = if https { WINHTTP_FLAG_SECURE } else { 0 };
    let h_req = unsafe {
        WinHttpOpenRequest(
            conn.0,
            verb_w.as_ptr(),
            path_w.as_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            std::ptr::null_mut(),
            flags,
        )
    };
    if h_req.is_null() {
        return Err((None, format!("WinHttpOpenRequest failed for {url}")));
    }
    let req = HInternetGuard(h_req);

    let redir: u32 = WINHTTP_OPTION_REDIRECT_POLICY_ALWAYS;
    unsafe {
        WinHttpSetOption(
            req.0,
            WINHTTP_OPTION_REDIRECT_POLICY,
            &redir as *const u32 as *const c_void,
            std::mem::size_of::<u32>() as u32,
        );
    }

    let mut hdr_text = format!("Accept: {accept}\r\n");
    if let Some(tok) = get_github_token() {
        if host.ends_with("github.com") || host.ends_with("githubusercontent.com") {
            hdr_text.push_str(&format!("Authorization: Bearer {tok}\r\n"));
        }
    }
    let hdr_w = to_wide(&hdr_text);
    unsafe {
        WinHttpAddRequestHeaders(
            req.0,
            hdr_w.as_ptr(),
            u32::MAX,
            WINHTTP_ADDREQ_FLAG_ADD | WINHTTP_ADDREQ_FLAG_REPLACE,
        );
    }

    let ok_send = unsafe { WinHttpSendRequest(req.0, std::ptr::null(), 0, std::ptr::null(), 0, 0, 0) };
    if ok_send == 0 {
        let err = unsafe { windows_sys::Win32::Foundation::GetLastError() };
        return Err((None, format!("HTTP send failed ({err}) for {url}")));
    }
    let ok_recv = unsafe { WinHttpReceiveResponse(req.0, std::ptr::null_mut()) };
    if ok_recv == 0 {
        let err = unsafe { windows_sys::Win32::Foundation::GetLastError() };
        return Err((None, format!("HTTP response failed ({err}) for {url}")));
    }

    let mut status: u32 = 0;
    let mut status_sz: u32 = std::mem::size_of::<u32>() as u32;
    let ok_st = unsafe {
        WinHttpQueryHeaders(
            req.0,
            WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER,
            std::ptr::null(),
            &mut status as *mut u32 as *mut c_void,
            &mut status_sz,
            std::ptr::null_mut(),
        )
    };
    if ok_st == 0 {
        status = 0;
    }
    Ok((sess, conn, req, status))
}

fn github_get_json<T: for<'de> Deserialize<'de>>(
    url: &str,
    timeout_ms: u32,
) -> Result<T, (Option<u16>, String)> {
    let (_s, _c, req, status) = winhttp_open_request(url, "application/vnd.github+json", timeout_ms)?;
    let mut body = Vec::new();
    let mut avail: u32 = 0;
    loop {
        if unsafe { WinHttpQueryDataAvailable(req.0, &mut avail) } == 0 || avail == 0 {
            break;
        }
        let mut chunk = vec![0u8; avail as usize];
        let mut read: u32 = 0;
        if unsafe { WinHttpReadData(req.0, chunk.as_mut_ptr() as *mut c_void, avail, &mut read) }
            == 0
            || read == 0
        {
            break;
        }
        body.extend_from_slice(&chunk[..read as usize]);
    }
    if !(200..300).contains(&status) {
        let txt = String::from_utf8_lossy(&body);
        return Err((Some(status as u16), format!("HTTP {status} for {url}: {txt}")));
    }
    serde_json::from_slice::<T>(&body).map_err(|e| (None, format!("JSON parse error: {e}")))
}

fn fetch_repo_tags(repo: &str) -> (Vec<String>, bool) {
    let url = format!("https://api.github.com/repos/{repo}/releases?per_page=15");
    match github_get_json::<Vec<GithubRelease>>(&url, 4500) {
        Ok(list) => {
            let tags = list.into_iter().filter_map(|r| r.tag_name).collect();
            (tags, false)
        }
        Err((Some(code), _)) if matches!(code, 401 | 403 | 404) => (Vec::new(), true),
        Err((Some(_), _)) => (Vec::new(), false),
        Err((None, _)) => (Vec::new(), true),
    }
}

fn check_llvm_remote() -> bool {
    let url = format!("https://api.github.com/repos/{LLVM_REPO}/releases/tags/{LLVM_TAG}");
    match github_get_json::<GithubRelease>(&url, 4500) {
        Ok(rel) => rel
            .assets
            .unwrap_or_default()
            .into_iter()
            .any(|a| a.name.as_deref() == Some(LLVM_ASSET)),
        Err(_) => false,
    }
}

pub fn probe_local() -> LocalProbeResult {
    let compiler = local_lumen_exe().is_some();
    let lance = local_lance_exe().is_some();
    let ext = local_ext_vsix().is_some();
    let llvm = local_llvm_source().is_some();

    LocalProbeResult {
        here: exe_path().is_file(),
        lance_present: lance_path().is_file(),
        has_code: has_code(),
        llvm_here: llvm_here(),
        driver_ready: driver_ready(),
        cuda_ready: cuda_ready(),
        on_path: is_on_path(),
        installed_version: installed_version(),
        local_workspace: compiler || lance || ext || llvm,
        local_details: LocalWorkspaceDetails {
            compiler,
            lance,
            ext,
            llvm,
        },
        bin_dir: bin_dir().to_string_lossy().into_owned(),
    }
}

pub fn fetch_releases() -> ReleaseInfo {
    let has_local = local_lumen_exe().is_some()
        || local_lance_exe().is_some()
        || local_ext_vsix().is_some()
        || local_llvm_source().is_some();
    let h1 = thread::spawn(|| fetch_repo_tags(LUMEN_REPO));
    let h2 = thread::spawn(|| fetch_repo_tags(EXT_REPO));
    let h3 = thread::spawn(check_llvm_remote);

    let (mut lumen_tags, lumen_priv) = h1.join().unwrap_or_else(|_| (Vec::new(), true));
    let (mut ext_tags, ext_priv) = h2.join().unwrap_or_else(|_| (Vec::new(), true));
    let llvm_remote = h3.join().unwrap_or(false);

    let private_or_offline =
        (lumen_tags.is_empty() && lumen_priv) || (ext_tags.is_empty() && ext_priv);

    if lumen_tags.is_empty() {
        lumen_tags.push("latest".to_string());
    }
    if ext_tags.is_empty() {
        ext_tags.push("latest".to_string());
    }
    if has_local {
        lumen_tags.insert(0, LOCAL_TAG.to_string());
        ext_tags.insert(0, LOCAL_TAG.to_string());
    }

    ReleaseInfo {
        versions: VersionLists {
            lumen: lumen_tags,
            ext: ext_tags,
        },
        private_or_offline,
        has_token: get_github_token().is_some(),
        llvm_available_remote: llvm_remote || local_llvm_source().is_some(),
    }
}

pub fn probe() -> ProbeResult {
    let h1 = thread::spawn(probe_local);
    let h2 = thread::spawn(fetch_releases);
    let local = h1.join().expect("probe_local");
    let rel = h2.join().expect("fetch_releases");
    ProbeResult {
        here: local.here,
        lance_present: local.lance_present,
        has_code: local.has_code,
        llvm_here: local.llvm_here,
        driver_ready: local.driver_ready,
        cuda_ready: local.cuda_ready,
        on_path: local.on_path,
        installed_version: local.installed_version,
        local_workspace: local.local_workspace,
        local_details: local.local_details,
        bin_dir: local.bin_dir,
        versions: rel.versions,
        private_or_offline: rel.private_or_offline,
        has_token: rel.has_token,
    }
}

pub fn run_doctor() -> DoctorReport {
    DoctorReport {
        compiler_version: installed_version(),
        lance_present: lance_path().is_file(),
        llvm_present: llvm_here(),
        driver_ready: driver_ready(),
        cuda_ready: cuda_ready(),
        on_path: is_on_path(),
        has_code: has_code(),
        bin_dir: bin_dir().to_string_lossy().into_owned(),
    }
}

fn is_image_running(image: &str) -> bool {
    let out = Command::new("tasklist")
        .args(["/NH", "/FI", &format!("IMAGENAME eq {image}")])
        .creation_flags(CREATE_NO_WINDOW)
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .output();
    match out {
        Ok(o) => String::from_utf8_lossy(&o.stdout)
            .to_ascii_lowercase()
            .contains(&image.to_ascii_lowercase()),
        Err(_) => false,
    }
}

/// Terminates all running `lumenlance.exe` and `lumen.exe` process trees and waits
/// until Windows releases their file locks before uninstalling or upgrading.
pub fn stop_lumen_processes() {
    for image in ["lumenlance.exe", "lumen.exe"] {
        let _ = Command::new("taskkill")
            .args(["/F", "/T", "/IM", image])
            .creation_flags(CREATE_NO_WINDOW)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
    for _ in 0..10 {
        if !is_image_running("lumen.exe") && !is_image_running("lumenlance.exe") {
            break;
        }
        thread::sleep(Duration::from_millis(150));
    }
}

fn run_hidden_with_timeout(
    cmd: &Path,
    args: &[&str],
    timeout_ms: u64,
    cancel: &AtomicBool,
    tracker: &ChildTracker,
) -> bool {
    let mut c = Command::new(cmd);
    c.args(args)
        .creation_flags(CREATE_NO_WINDOW)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    let mut child: Child = match c.spawn() {
        Ok(ch) => ch,
        Err(_) => return false,
    };
    let pid = child.id();
    tracker.track(pid);
    let start = Instant::now();
    loop {
        if cancel.load(Ordering::Relaxed) || start.elapsed() > Duration::from_millis(timeout_ms) {
            kill_pid_tree(pid);
            let _ = child.wait();
            tracker.untrack(pid);
            return false;
        }
        match child.try_wait() {
            Ok(Some(status)) => {
                tracker.untrack(pid);
                return status.success();
            }
            Ok(None) => thread::sleep(Duration::from_millis(50)),
            Err(_) => {
                tracker.untrack(pid);
                return false;
            }
        }
    }
}

#[derive(Clone)]
struct RemoteAsset {
    url: String,
    name: String,
    size: u64,
}

fn resolve_asset_url<F>(repo: &str, tag: &str, pred: F) -> Result<RemoteAsset, String>
where
    F: Fn(&str) -> bool,
{
    let endpoint = if tag == "latest" {
        format!("https://api.github.com/repos/{repo}/releases/latest")
    } else {
        format!("https://api.github.com/repos/{repo}/releases/tags/{tag}")
    };
    let rel: GithubRelease = github_get_json(&endpoint, 8000).map_err(|(code, msg)| {
        if matches!(code, Some(401 | 403 | 404)) {
            format!(
                "GitHub repository {repo} ({tag}) is private or unavailable (HTTP {}). Select \"{LOCAL_TAG}\" or set LUMEN_GITHUB_TOKEN.",
                code.unwrap_or(0)
            )
        } else {
            msg
        }
    })?;
    let has_tok = get_github_token().is_some();
    for asset in rel.assets.unwrap_or_default() {
        let Some(name) = asset.name else { continue };
        if !pred(&name) {
            continue;
        }
        let url = if has_tok {
            asset.url.or(asset.browser_download_url)
        } else {
            asset.browser_download_url.or(asset.url)
        };
        if let Some(u) = url {
            return Ok(RemoteAsset {
                url: u,
                name,
                size: asset.size.unwrap_or(0),
            });
        }
    }
    Err(format!("Asset not found in {repo} ({tag})."))
}

fn stream_download(
    url: &str,
    dest: &Path,
    cancel: &AtomicBool,
    downloaded: &AtomicU64,
    emit_tick: &(dyn Fn() + Sync + Send),
) -> Result<(), String> {
    if cancel.load(Ordering::Relaxed) {
        return Err("Installation cancelled by user.".to_string());
    }
    if let Some(p) = dest.parent() {
        fs::create_dir_all(p).map_err(|e| format!("mkdir {}: {e}", p.display()))?;
    }
    let part = dest.with_extension("part");
    let (_s, _c, req, status) =
        winhttp_open_request(url, "application/octet-stream", 30_000).map_err(|(_, e)| e)?;
    if !(200..300).contains(&status) {
        return Err(format!("Download failed (HTTP {status}) for {url}"));
    }

    let mut out = fs::File::create(&part).map_err(|e| format!("Create {}: {e}", part.display()))?;
    let mut buf = vec![0u8; 64 * 1024];
    loop {
        if cancel.load(Ordering::Relaxed) {
            drop(out);
            let _ = fs::remove_file(&part);
            return Err("Installation cancelled by user.".to_string());
        }
        let mut read: u32 = 0;
        let ok = unsafe {
            WinHttpReadData(
                req.0,
                buf.as_mut_ptr() as *mut c_void,
                buf.len() as u32,
                &mut read,
            )
        };
        if ok == 0 {
            let err = unsafe { windows_sys::Win32::Foundation::GetLastError() };
            drop(out);
            let _ = fs::remove_file(&part);
            return Err(format!("Read stream failed ({err})"));
        }
        if read == 0 {
            break;
        }
        out.write_all(&buf[..read as usize])
            .map_err(|e| format!("Write {}: {e}", part.display()))?;
        downloaded.fetch_add(read as u64, Ordering::Relaxed);
        emit_tick();
    }
    out.flush().map_err(|e| format!("Flush: {e}"))?;
    drop(out);
    if dest.exists() {
        let _ = fs::remove_file(dest);
    }
    fs::rename(&part, dest).map_err(|e| format!("Rename to {}: {e}", dest.display()))
}

fn copy_file_atomic(src: &Path, dest: &Path) -> Result<(), String> {
    if let Some(p) = dest.parent() {
        fs::create_dir_all(p).map_err(|e| format!("mkdir {}: {e}", p.display()))?;
    }
    let tmp = dest.with_extension("tmp");
    fs::copy(src, &tmp).map_err(|e| format!("Copy {} -> {}: {e}", src.display(), tmp.display()))?;
    if dest.exists() {
        let _ = fs::remove_file(dest);
    }
    fs::rename(&tmp, dest).map_err(|e| format!("Rename to {}: {e}", dest.display()))
}

fn copy_dir_recursive(src: &Path, dest: &Path, cancel: &AtomicBool) -> Result<(), String> {
    if cancel.load(Ordering::Relaxed) {
        return Err("Installation cancelled by user.".to_string());
    }
    fs::create_dir_all(dest).map_err(|e| format!("mkdir {}: {e}", dest.display()))?;
    for entry in fs::read_dir(src).map_err(|e| format!("readdir {}: {e}", src.display()))? {
        if cancel.load(Ordering::Relaxed) {
            return Err("Installation cancelled by user.".to_string());
        }
        let entry = entry.map_err(|e| e.to_string())?;
        let s = entry.path();
        let d = dest.join(entry.file_name());
        if s.is_dir() {
            copy_dir_recursive(&s, &d, cancel)?;
        } else {
            fs::copy(&s, &d).map_err(|e| format!("Copy {}: {e}", s.display()))?;
        }
    }
    Ok(())
}

fn normalize_llvm_extract(extract_stage: &Path, dest: &Path) -> Result<(), String> {
    let mut inner = extract_stage.to_path_buf();
    if !inner.join("bin").join("clang.exe").is_file() {
        if let Ok(rd) = fs::read_dir(&inner) {
            for e in rd.flatten() {
                let p = e.path();
                if p.is_dir() && p.join("bin").join("clang.exe").is_file() {
                    inner = p;
                    break;
                }
            }
        }
    }
    if dest.exists() {
        let _ = fs::remove_dir_all(dest);
    }
    if fs::rename(&inner, dest).is_err() {
        copy_dir_recursive(&inner, dest, &AtomicBool::new(false))?;
    }
    Ok(())
}

pub fn install<F>(
    tag: &str,
    ext_tag: Option<&str>,
    with_llvm: bool,
    cancel: Arc<AtomicBool>,
    tracker: Arc<ChildTracker>,
    emit: F,
) -> ActionResult
where
    F: Fn(ProgressUpdate) + Send + Sync + 'static,
{
    let stages = Arc::new(Mutex::new({
        let mut v = vec![
            InstallStage {
                id: "prep".into(),
                label: "Resolve toolchain sources".into(),
                detail: None,
                status: "active".into(),
            },
            InstallStage {
                id: "core".into(),
                label: "Lumen compiler & Lumenlance LSP".into(),
                detail: None,
                status: "pending".into(),
            },
        ];
        if with_llvm {
            v.push(InstallStage {
                id: "llvm".into(),
                label: "Native LLVM + kernel linker".into(),
                detail: None,
                status: "pending".into(),
            });
        }
        if let Some(et) = ext_tag {
            v.push(InstallStage {
                id: "ext".into(),
                label: "VS Code extension".into(),
                detail: Some(et.to_string()),
                status: "pending".into(),
            });
        }
        v.push(InstallStage {
            id: "env".into(),
            label: "Configure User PATH".into(),
            detail: None,
            status: "pending".into(),
        });
        v
    }));

    let emit = Arc::new(emit);
    let set_stage = |id: &str, status: &str, detail: Option<&str>| {
        if let Ok(mut g) = stages.lock() {
            if let Some(s) = g.iter_mut().find(|s| s.id == id) {
                s.status = status.to_string();
                if let Some(d) = detail {
                    s.detail = Some(d.to_string());
                }
            }
        }
    };

    let push_progress = |status: &str, pct: f64| {
        let st = stages.lock().map(|g| g.clone()).ok();
        emit(ProgressUpdate {
            status: Some(status.to_string()),
            progress: Some(pct),
            speed_bps: None,
            downloaded_bytes: None,
            total_bytes: None,
            stages: st,
        });
    };

    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let tmp_root = env::temp_dir().join(format!("lumen-install-{ts}"));

    let res = (|| -> Result<ActionResult, String> {
        push_progress("Preparing installation...", 4.0);
        fs::create_dir_all(bin_dir()).map_err(|e| e.to_string())?;
        fs::create_dir_all(&tmp_root).map_err(|e| e.to_string())?;
        if cancel.load(Ordering::Relaxed) {
            return Err("Installation cancelled by user.".to_string());
        }

        let use_local_core = tag == LOCAL_TAG;
        let use_local_ext = ext_tag == Some(LOCAL_TAG);

        let local_lumen = if use_local_core { local_lumen_exe() } else { None };
        let local_lance = if use_local_core { local_lance_exe() } else { None };
        let local_vsix = if use_local_ext { local_ext_vsix() } else { None };
        let local_llvm = if use_local_core { local_llvm_source() } else { None };

        if use_local_core && local_lumen.is_none() {
            return Err(
                "No local lumen.exe build found in workspace. Build Lumen or choose a GitHub tag."
                    .into(),
            );
        }
        if use_local_ext && local_vsix.is_none() {
            return Err("No local lumen-lang-*.vsix found in Lumen_lang/.".into());
        }

        let mut lumen_remote: Option<RemoteAsset> = None;
        let mut lance_remote: Option<RemoteAsset> = None;
        let mut ext_remote: Option<RemoteAsset> = None;
        let mut llvm_remote: Option<RemoteAsset> = None;
        let mut total_bytes: u64 = 0;

        if !use_local_core {
            let tag_s = tag.to_string();
            let ext_tag_s = ext_tag
                .filter(|t| *t != LOCAL_TAG)
                .unwrap_or("latest")
                .to_string();
            let h_lum = thread::spawn(move || {
                resolve_asset_url(LUMEN_REPO, &tag_s, |n| n.eq_ignore_ascii_case("lumen.exe"))
            });
            let tag_s2 = tag.to_string();
            let h_lance = thread::spawn(move || {
                resolve_asset_url(EXT_REPO, &ext_tag_s, |n| {
                    n.eq_ignore_ascii_case("lumenlance.exe")
                })
                .or_else(|_| {
                    resolve_asset_url(LUMEN_REPO, &tag_s2, |n| {
                        n.eq_ignore_ascii_case("lumenlance.exe")
                    })
                })
                .ok()
            });
            let r_lum = h_lum.join().map_err(|_| "resolve panic")??;
            total_bytes += r_lum.size;
            lumen_remote = Some(r_lum);
            if let Ok(Some(r_la)) = h_lance.join() {
                total_bytes += r_la.size;
                lance_remote = Some(r_la);
            }
        }
        if with_llvm && !(use_local_core && local_llvm.is_some()) {
            let r = resolve_asset_url(LLVM_REPO, LLVM_TAG, |n| n == LLVM_ASSET)?;
            total_bytes += r.size;
            llvm_remote = Some(r);
        }
        if let Some(et) = ext_tag {
            if !use_local_ext {
                let r = resolve_asset_url(EXT_REPO, et, |n| {
                    n.to_ascii_lowercase().ends_with(".vsix")
                })?;
                total_bytes += r.size;
                ext_remote = Some(r);
            }
        }

        set_stage(
            "prep",
            "done",
            Some(if use_local_core {
                "Workspace ready"
            } else {
                "Release resolved"
            }),
        );
        push_progress("Stopping running Lumen processes before update...", 10.0);
        stop_lumen_processes();

        set_stage("core", "active", None);
        if with_llvm {
            set_stage("llvm", "active", None);
        }
        if ext_tag.is_some() {
            set_stage("ext", "active", None);
        }
        push_progress("Streaming artifacts in parallel...", 12.0);

        let downloaded = Arc::new(AtomicU64::new(0));
        let start_t = Instant::now();
        let last_emit = Arc::new(Mutex::new(Instant::now() - Duration::from_secs(1)));

        let tick_fn: Arc<dyn Fn() + Send + Sync> = {
            let downloaded = Arc::clone(&downloaded);
            let stages = Arc::clone(&stages);
            let emit = Arc::clone(&emit);
            let last_emit = Arc::clone(&last_emit);
            Arc::new(move || {
                if let Ok(mut g) = last_emit.lock() {
                    if g.elapsed() < Duration::from_millis(80) {
                        return;
                    }
                    *g = Instant::now();
                }
                let dl = downloaded.load(Ordering::Relaxed);
                let elapsed = start_t.elapsed().as_secs_f64().max(0.05);
                let speed = (dl as f64) / elapsed;
                let ratio = if total_bytes > 0 {
                    (dl as f64 / total_bytes as f64).min(1.0)
                } else {
                    0.45
                };
                let st = stages.lock().map(|g| g.clone()).ok();
                emit(ProgressUpdate {
                    status: Some("Downloading toolchain...".to_string()),
                    progress: Some(12.0 + ratio * 58.0),
                    speed_bps: Some(speed),
                    downloaded_bytes: Some(dl),
                    total_bytes: if total_bytes > 0 {
                        Some(total_bytes)
                    } else {
                        None
                    },
                    stages: st,
                });
            })
        };

        let mut handles: Vec<thread::JoinHandle<Result<(), String>>> = Vec::new();
        let mut vsix_to_install: Option<PathBuf> = None;
        let mut llvm_zip_to_extract: Option<PathBuf> = None;

        if let Some(p) = local_lumen {
            handles.push(thread::spawn(move || copy_file_atomic(&p, &exe_path())));
        } else if let Some(r) = lumen_remote {
            let cancel = Arc::clone(&cancel);
            let dl = Arc::clone(&downloaded);
            let tick = Arc::clone(&tick_fn);
            handles.push(thread::spawn(move || {
                stream_download(&r.url, &exe_path(), &cancel, &dl, &*tick)
            }));
        }

        if let Some(p) = local_lance {
            handles.push(thread::spawn(move || copy_file_atomic(&p, &lance_path())));
        } else if let Some(r) = lance_remote {
            let cancel = Arc::clone(&cancel);
            let dl = Arc::clone(&downloaded);
            let tick = Arc::clone(&tick_fn);
            handles.push(thread::spawn(move || {
                stream_download(&r.url, &lance_path(), &cancel, &dl, &*tick)
            }));
        } else if let Some(p) = local_lance_exe() {
            handles.push(thread::spawn(move || copy_file_atomic(&p, &lance_path())));
        }

        if ext_tag.is_some() {
            if let Some(p) = local_vsix {
                vsix_to_install = Some(p);
            } else if let Some(r) = ext_remote {
                let dest = tmp_root.join(&r.name);
                vsix_to_install = Some(dest.clone());
                let cancel = Arc::clone(&cancel);
                let dl = Arc::clone(&downloaded);
                let tick = Arc::clone(&tick_fn);
                handles.push(thread::spawn(move || {
                    stream_download(&r.url, &dest, &cancel, &dl, &*tick)
                }));
            }
        }

        if with_llvm {
            if use_local_core {
                if let Some(ll) = local_llvm {
                    match ll {
                        LocalLlvm::Zip(z) => llvm_zip_to_extract = Some(z),
                        LocalLlvm::Dir(d) => {
                            let cancel = Arc::clone(&cancel);
                            handles.push(thread::spawn(move || {
                                copy_dir_recursive(&d, &llvm_dir(), &cancel)
                            }));
                        }
                    }
                }
            } else if let Some(r) = llvm_remote {
                let zip_dest = tmp_root.join(LLVM_ASSET);
                llvm_zip_to_extract = Some(zip_dest.clone());
                let cancel = Arc::clone(&cancel);
                let dl = Arc::clone(&downloaded);
                let tick = Arc::clone(&tick_fn);
                handles.push(thread::spawn(move || {
                    stream_download(&r.url, &zip_dest, &cancel, &dl, &*tick)
                }));
            }
        }

        for h in handles {
            h.join().map_err(|_| "download worker panicked".to_string())??;
        }
        if cancel.load(Ordering::Relaxed) {
            return Err("Installation cancelled by user.".to_string());
        }

        set_stage(
            "core",
            "done",
            Some(if lance_path().is_file() {
                "Compiler + LSP"
            } else {
                "Compiler"
            }),
        );
        push_progress("Extracting & integrating components...", 74.0);

        let mut post_handles: Vec<thread::JoinHandle<Result<(), String>>> = Vec::new();
        if let Some(zip_file) = llvm_zip_to_extract {
            let cancel = Arc::clone(&cancel);
            let tracker = Arc::clone(&tracker);
            let extract_stage = tmp_root.join("llvm-extract");
            set_stage("llvm", "active", Some("Extracting with bsdtar..."));
            push_progress("Extracting LLVM native backend...", 78.0);
            post_handles.push(thread::spawn(move || {
                fs::create_dir_all(&extract_stage).map_err(|e| e.to_string())?;
                let sys_root = env::var_os("SystemRoot")
                    .map(PathBuf::from)
                    .unwrap_or_else(|| PathBuf::from("C:\\Windows"));
                let tar_exe = sys_root.join("System32").join("tar.exe");
                let ok = run_hidden_with_timeout(
                    &tar_exe,
                    &[
                        "-xf",
                        &zip_file.to_string_lossy(),
                        "-C",
                        &extract_stage.to_string_lossy(),
                    ],
                    180_000,
                    &cancel,
                    &tracker,
                );
                if !ok {
                    return Err("LLVM extraction failed".into());
                }
                normalize_llvm_extract(&extract_stage, &llvm_dir())
            }));
        } else if with_llvm {
            set_stage("llvm", "done", Some("Ready"));
        }

        let ext_ok_flag = Arc::new(AtomicBool::new(false));
        if let Some(vsix_file) = vsix_to_install {
            let cancel = Arc::clone(&cancel);
            let tracker = Arc::clone(&tracker);
            let flag = Arc::clone(&ext_ok_flag);
            set_stage(
                "ext",
                "active",
                vsix_file.file_name().and_then(|s| s.to_str()),
            );
            post_handles.push(thread::spawn(move || {
                let code = find_code_cmd();
                let ok = if let Some(cmd) = code {
                    let v = vsix_file.to_string_lossy().into_owned();
                    let cmd_s = cmd.to_string_lossy().into_owned();
                    run_hidden_with_timeout(
                        Path::new("cmd.exe"),
                        &["/c", &cmd_s, "--install-extension", &v, "--force"],
                        60_000,
                        &cancel,
                        &tracker,
                    )
                } else {
                    false
                };
                flag.store(ok, Ordering::Relaxed);
                Ok(())
            }));
        }

        set_stage("env", "active", Some("Updating User PATH"));
        add_to_path()?;

        for h in post_handles {
            h.join().map_err(|_| "post step panicked".to_string())??;
        }
        if cancel.load(Ordering::Relaxed) {
            return Err("Installation cancelled by user.".to_string());
        }

        if with_llvm {
            set_stage(
                "llvm",
                "done",
                Some(if driver_ready() {
                    "clang + lld-link"
                } else {
                    "clang + ld.lld"
                }),
            );
        }
        if ext_tag.is_some() {
            if ext_ok_flag.load(Ordering::Relaxed) {
                set_stage("ext", "done", Some("Installed"));
            } else {
                set_stage("ext", "skipped", Some("VS Code CLI unavailable"));
            }
        }

        let ver = installed_version();
        set_stage("env", "done", Some(ver.as_deref().unwrap_or("Ready")));
        push_progress("Installation complete", 100.0);

        let mut items = vec![ver.unwrap_or_else(|| "Lumen compiler".into())];
        if lance_path().is_file() {
            items.push("Lumenlance LSP".into());
        }
        if with_llvm && llvm_here() {
            items.push("LLVM native backend".into());
        }
        if ext_tag.is_some() && ext_ok_flag.load(Ordering::Relaxed) {
            items.push("VS Code ext".into());
        }

        Ok(ActionResult {
            ok: true,
            canceled: None,
            message: format!(
                "Installed {} to {}. Open a new terminal to run `lumen`.",
                items.join(" · "),
                bin_dir().display()
            ),
        })
    })();

    let _ = fs::remove_dir_all(&tmp_root);
    match res {
        Ok(r) => r,
        Err(msg) => {
            if cancel.load(Ordering::Relaxed) {
                ActionResult {
                    ok: false,
                    canceled: Some(true),
                    message: "Installation cancelled.".into(),
                }
            } else {
                ActionResult {
                    ok: false,
                    canceled: None,
                    message: msg,
                }
            }
        }
    }
}

pub fn uninstall<F>(tracker: Arc<ChildTracker>, emit: F) -> ActionResult
where
    F: Fn(ProgressUpdate) + Send + Sync,
{
    let mut stages = vec![
        InstallStage {
            id: "stop".into(),
            label: "Stopping running Lumen processes".into(),
            detail: None,
            status: "active".into(),
        },
        InstallStage {
            id: "ext".into(),
            label: "Removing VS Code extension".into(),
            detail: None,
            status: "pending".into(),
        },
        InstallStage {
            id: "env".into(),
            label: "Removing from User PATH".into(),
            detail: None,
            status: "pending".into(),
        },
        InstallStage {
            id: "files".into(),
            label: "Removing Lumen toolchain files".into(),
            detail: None,
            status: "pending".into(),
        },
    ];
    emit(ProgressUpdate {
        status: Some("Stopping running Lumen & Lumenlance processes...".into()),
        progress: Some(15.0),
        speed_bps: None,
        downloaded_bytes: None,
        total_bytes: None,
        stages: Some(stages.clone()),
    });

    stop_lumen_processes();
    stages[0].status = "done".into();
    stages[1].status = "active".into();
    emit(ProgressUpdate {
        status: Some("Removing VS Code extension...".into()),
        progress: Some(35.0),
        speed_bps: None,
        downloaded_bytes: None,
        total_bytes: None,
        stages: Some(stages.clone()),
    });

    if let Some(cmd) = find_code_cmd() {
        let cancel = AtomicBool::new(false);
        let cmd_s = cmd.to_string_lossy().into_owned();
        let _ = run_hidden_with_timeout(
            Path::new("cmd.exe"),
            &[
                "/c",
                &cmd_s,
                "--uninstall-extension",
                "JamesKnight0001.lumen-lang",
            ],
            15_000,
            &cancel,
            &tracker,
        );
        stop_lumen_processes();
        stages[1].status = "done".into();
    } else {
        stages[1].status = "skipped".into();
        stages[1].detail = Some("VS Code CLI unavailable".into());
    }

    stages[2].status = "active".into();
    emit(ProgressUpdate {
        status: Some("Cleaning User PATH...".into()),
        progress: Some(58.0),
        speed_bps: None,
        downloaded_bytes: None,
        total_bytes: None,
        stages: Some(stages.clone()),
    });
    if let Err(e) = remove_from_path() {
        return ActionResult {
            ok: false,
            canceled: None,
            message: e,
        };
    }
    stages[2].status = "done".into();
    stages[3].status = "active".into();
    emit(ProgressUpdate {
        status: Some("Removing files from %LOCALAPPDATA%\\Lumen...".into()),
        progress: Some(80.0),
        speed_bps: None,
        downloaded_bytes: None,
        total_bytes: None,
        stages: Some(stages.clone()),
    });

    let rd = root_dir();
    let mut rm_err = None;
    for _ in 0..8 {
        if !rd.exists() {
            rm_err = None;
            break;
        }
        match fs::remove_dir_all(&rd) {
            Ok(()) => {
                rm_err = None;
                break;
            }
            Err(e) => {
                rm_err = Some(e);
                stop_lumen_processes();
                thread::sleep(Duration::from_millis(250));
            }
        }
    }
    if let Some(e) = rm_err {
        return ActionResult {
            ok: false,
            canceled: None,
            message: format!("Could not fully remove {}: {e}", rd.display()),
        };
    }

    stages[3].status = "done".into();
    emit(ProgressUpdate {
        status: Some("Uninstall complete".into()),
        progress: Some(100.0),
        speed_bps: None,
        downloaded_bytes: None,
        total_bytes: None,
        stages: Some(stages),
    });

    ActionResult {
        ok: true,
        canceled: None,
        message: format!(
            "Stopped all Lumen processes, removed {}, and cleaned your User PATH.",
            rd.display()
        ),
    }
}

pub fn open_url(url: &str) {
    if !(url.starts_with("https://") || url.starts_with("http://")) {
        return;
    }
    let wurl = to_wide(url);
    let wop = to_wide("open");
    unsafe {
        ShellExecuteW(
            std::ptr::null_mut(),
            wop.as_ptr(),
            wurl.as_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            SW_SHOWNORMAL,
        );
    }
}

pub fn open_folder(target: Option<&str>) -> bool {
    let dir = target
        .map(PathBuf::from)
        .filter(|p| p.exists())
        .or_else(|| {
            let b = bin_dir();
            if b.exists() {
                Some(b)
            } else {
                Some(local_app_data())
            }
        })
        .unwrap_or_else(local_app_data);

    let wdir = to_wide(&dir.to_string_lossy());
    let wop = to_wide("open");
    let res = unsafe {
        ShellExecuteW(
            std::ptr::null_mut(),
            wop.as_ptr(),
            wdir.as_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            SW_SHOWNORMAL,
        )
    };
    (res as usize) > 32
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn path_add_and_remove_case_insensitive_no_duplicates() {
        let base = "C:\\Windows\\System32;C:\\Users\\Me\\AppData\\Local\\Lumen\\bin";
        assert_eq!(
            compute_updated_path(base, "c:\\users\\me\\appdata\\local\\lumen\\bin", true),
            None
        );
        let added = compute_updated_path("C:\\Tools", "C:\\Lumen\\bin", true).unwrap();
        assert_eq!(added, "C:\\Tools;C:\\Lumen\\bin");
        let removed = compute_updated_path(&added, "c:\\lumen\\bin", false).unwrap();
        assert_eq!(removed, "C:\\Tools");
    }

    #[test]
    fn vsix_version_orders_highest_semver() {
        let a = parse_vsix_version("lumen-lang-0.21.0.vsix");
        let b = parse_vsix_version("lumen-lang-0.22.0.vsix");
        assert!(b > a);
    }

    #[test]
    fn json_serialization_matches_camel_case_contract() {
        let res = ActionResult {
            ok: true,
            canceled: None,
            message: "ok".into(),
        };
        let s = serde_json::to_string(&res).unwrap();
        assert!(!s.contains("canceled"));
        assert!(s.contains("\"ok\":true"));

        let doc = run_doctor();
        let js = serde_json::to_value(&doc).unwrap();
        assert!(js.get("compilerVersion").is_some());
        assert!(js.get("lancePresent").is_some());
        assert!(js.get("onPath").is_some());
        assert!(js.get("binDir").is_some());
    }

    #[test]
    fn stop_lumen_processes_does_not_fail_when_none_running() {
        stop_lumen_processes();
        assert!(!is_image_running("lumenlance.exe"));
    }
}
