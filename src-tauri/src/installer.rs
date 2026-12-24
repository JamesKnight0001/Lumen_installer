use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::env;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

pub const LUMEN_REPO: &str = "JamesKnight0001/Lumen";
pub const EXT_REPO: &str = "JamesKnight0001/Lumen_lang";
pub const LLVM_REPO: &str = "JamesKnight0001/lumen-llvm";
pub const LOCAL_TAG: &str = "local (workspace)";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VersionLists {
    pub lumen: Vec<String>,
    pub ext: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalWorkspaceDetails {
    pub compiler: bool,
    pub lance: bool,
    pub ext: bool,
    pub llvm: bool,
}

#[derive(Debug, Clone, Serialize)]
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

#[derive(Debug, Clone, Serialize)]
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
    pub platform: String,
    pub arch: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReleaseInfo {
    pub versions: VersionLists,
    pub private_or_offline: bool,
    pub has_token: bool,
    pub llvm_available_remote: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ActionResult {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub canceled: Option<bool>,
    pub message: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallStage {
    pub id: String,
    pub label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    pub status: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProgressUpdate {
    pub status: Option<String>,
    pub progress: Option<f64>,
    pub speed_bps: Option<u64>,
    pub downloaded_bytes: Option<u64>,
    pub total_bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stages: Option<Vec<InstallStage>>,
}

#[derive(Debug, Deserialize)]
struct GithubAsset {
    name: Option<String>,
    browser_download_url: Option<String>,
    url: Option<String>,
    size: Option<u64>,
}

#[derive(Debug, Deserialize)]
struct GithubRelease {
    tag_name: Option<String>,
    assets: Option<Vec<GithubAsset>>,
}

#[derive(Debug, Clone)]
struct ResolvedAsset {
    url: String,
    name: String,
    size: Option<u64>,
    expected_sha256: Option<String>,
}

#[derive(Debug, Clone)]
enum LocalLlvm {
    Archive(PathBuf),
    Dir(PathBuf),
}

static CANCEL_FLAG: OnceLock<Arc<AtomicBool>> = OnceLock::new();

fn cancel_flag() -> &'static Arc<AtomicBool> {
    CANCEL_FLAG.get_or_init(|| Arc::new(AtomicBool::new(false)))
}

pub fn cancel_active_install() {
    cancel_flag().store(true, Ordering::SeqCst);
}

fn check_canceled() -> Result<(), String> {
    if cancel_flag().load(Ordering::SeqCst) {
        Err("__CANCELED__".to_string())
    } else {
        Ok(())
    }
}

fn node_platform() -> &'static str {
    if cfg!(windows) {
        "win32"
    } else if cfg!(target_os = "macos") {
        "darwin"
    } else {
        "linux"
    }
}

fn exe_ext(name: &str) -> String {
    if cfg!(windows) {
        format!("{name}.exe")
    } else {
        name.to_string()
    }
}

pub fn llvm_asset_name() -> &'static str {
    if cfg!(windows) {
        "lumen-llvm-x86_64-windows-gnu.zip"
    } else if cfg!(target_os = "macos") {
        if cfg!(target_arch = "aarch64") {
            "lumen-llvm-aarch64-darwin.tar.gz"
        } else {
            "lumen-llvm-x86_64-darwin.tar.gz"
        }
    } else if cfg!(target_arch = "aarch64") {
        "lumen-llvm-aarch64-linux-gnu.tar.gz"
    } else {
        "lumen-llvm-x86_64-linux-gnu.tar.gz"
    }
}

fn local_app_data() -> PathBuf {
    if let Ok(v) = env::var("LOCALAPPDATA") {
        if !v.trim().is_empty() {
            return PathBuf::from(v);
        }
    }
    dirs::home_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join("AppData")
        .join("Local")
}

pub fn root_dir() -> PathBuf {
    if cfg!(windows) {
        local_app_data().join("Lumen")
    } else {
        let base = env::var("XDG_DATA_HOME")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| {
                dirs::home_dir()
                    .unwrap_or_else(|| PathBuf::from("."))
                    .join(".local")
                    .join("share")
            });
        base.join("lumen")
    }
}

pub fn bin_dir() -> PathBuf {
    root_dir().join("bin")
}

pub fn exe_path() -> PathBuf {
    bin_dir().join(exe_ext("lumen"))
}

pub fn lance_path() -> PathBuf {
    bin_dir().join(exe_ext("lumenlance"))
}

pub fn llvm_dir() -> PathBuf {
    root_dir().join("llvm")
}

fn local_bin_dir() -> PathBuf {
    dirs::home_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join(".local")
        .join("bin")
}

fn github_token() -> Option<String> {
    env::var("LUMEN_GITHUB_TOKEN")
        .ok()
        .or_else(|| env::var("GITHUB_TOKEN").ok())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

fn workspace_roots() -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    if let Ok(cwd) = env::current_dir() {
        candidates.push(cwd.clone());
        if let Some(p) = cwd.parent() {
            candidates.push(p.to_path_buf());
        }
    }
    if let Ok(exe) = env::current_exe() {
        let mut cur = exe.parent().map(|p| p.to_path_buf());
        for _ in 0..5 {
            if let Some(dir) = cur {
                candidates.push(dir.clone());
                cur = dir.parent().map(|p| p.to_path_buf());
            }
        }
    }

    let mut seen = Vec::new();
    let mut out = Vec::new();
    for c in candidates {
        let norm = fs::canonicalize(&c).unwrap_or(c);
        if seen.contains(&norm) {
            continue;
        }
        seen.push(norm.clone());
        if norm.join("Lumen").is_dir()
            || norm.join("Lumenlance").is_dir()
            || norm.join("Lumen_lang").is_dir()
        {
            out.push(norm);
        }
    }
    out
}

fn local_lumen_exe() -> Option<PathBuf> {
    let name = exe_ext("lumen");
    for root in workspace_roots() {
        for prof in ["release", "debug"] {
            let p = root.join("Lumen").join("compiler").join("target").join(prof).join(&name);
            if p.is_file() {
                return Some(p);
            }
        }
    }
    None
}

fn local_lance_exe() -> Option<PathBuf> {
    let name = exe_ext("lumenlance");
    for root in workspace_roots() {
        for prof in ["release", "debug"] {
            let p = root
                .join("Lumenlance")
                .join("server")
                .join("target")
                .join(prof)
                .join(&name);
            if p.is_file() {
                return Some(p);
            }
        }
    }
    None
}

fn parse_vsix_ver(name: &str) -> (u32, u32, u32) {
    let lower = name.to_lowercase();
    let Some(rest) = lower.strip_prefix("lumen-lang-") else {
        return (0, 0, 0);
    };
    let Some(ver) = rest.strip_suffix(".vsix") else {
        return (0, 0, 0);
    };
    let nums: Vec<u32> = ver.split('.').filter_map(|s| s.parse::<u32>().ok()).collect();
    if nums.len() >= 3 {
        (nums[0], nums[1], nums[2])
    } else {
        (0, 0, 0)
    }
}

fn local_ext_vsix() -> Option<PathBuf> {
    for root in workspace_roots() {
        let dir = root.join("Lumen_lang");
        if let Ok(rd) = fs::read_dir(&dir) {
            let mut vsixes: Vec<String> = rd
                .flatten()
                .filter_map(|e| e.file_name().into_string().ok())
                .filter(|n| n.to_lowercase().starts_with("lumen-lang-") && n.to_lowercase().ends_with(".vsix"))
                .collect();
            vsixes.sort_by(|a, b| parse_vsix_ver(b).cmp(&parse_vsix_ver(a)).then_with(|| b.cmp(a)));
            if let Some(first) = vsixes.first() {
                return Some(dir.join(first));
            }
        }
    }
    None
}

fn local_llvm_source() -> Option<LocalLlvm> {
    let clang = exe_ext("clang");
    let asset = llvm_asset_name();
    for root in workspace_roots() {
        let arc = root.join("lumen-llvm").join("dist").join(asset);
        if arc.is_file() {
            return Some(LocalLlvm::Archive(arc));
        }
        let dir = root.join("lumen-llvm").join("dist").join("lumen-llvm");
        if dir.join("bin").join(&clang).is_file() {
            return Some(LocalLlvm::Dir(dir));
        }
    }
    None
}

fn find_posix_tool(names: &[&str]) -> Option<PathBuf> {
    if cfg!(windows) {
        return None;
    }
    let path_var = env::var("PATH").unwrap_or_default();
    for name in names {
        for dir in env::split_paths(&path_var) {
            let cand = dir.join(name);
            if cand.is_file() {
                return Some(cand);
            }
        }
    }
    None
}

fn find_system_clang() -> Option<PathBuf> {
    if cfg!(windows) {
        return None;
    }
    if let Some(p) = find_posix_tool(&[
        "clang", "clang-21", "clang-20", "clang-19", "clang-18", "clang-17", "clang-16",
    ]) {
        return Some(p);
    }
    for ver in ["21", "20", "19", "18", "17", "16"] {
        let cand = PathBuf::from(format!("/usr/lib/llvm-{ver}/bin/clang"));
        if cand.is_file() {
            return Some(cand);
        }
    }
    None
}

fn find_system_lld() -> Option<PathBuf> {
    if cfg!(windows) {
        return None;
    }
    if let Some(p) = find_posix_tool(&["ld.lld", "lld", "ld"]) {
        return Some(p);
    }
    for ver in ["21", "20", "19", "18", "17", "16"] {
        let cand = PathBuf::from(format!("/usr/lib/llvm-{ver}/bin/ld.lld"));
        if cand.is_file() {
            return Some(cand);
        }
    }
    None
}

fn llvm_here() -> bool {
    let b = llvm_dir().join("bin");
    if cfg!(windows) {
        b.join("clang.exe").is_file()
            && (b.join("lld.exe").is_file() || b.join("ld.lld.exe").is_file())
    } else {
        b.join("clang").is_file() || find_system_clang().is_some()
    }
}

fn driver_ready() -> bool {
    let b = llvm_dir().join("bin");
    if cfg!(windows) {
        b.join("lld-link.exe").is_file()
    } else {
        b.join("ld.lld").is_file() || b.join("lld").is_file() || find_system_lld().is_some()
    }
}

fn cuda_ready() -> bool {
    if cfg!(windows) {
        let sys_root = env::var("SystemRoot").unwrap_or_else(|_| "C:\\Windows".to_string());
        PathBuf::from(sys_root).join("System32").join("nvcuda.dll").is_file()
    } else {
        [
            "/usr/lib/x86_64-linux-gnu/libcuda.so.1",
            "/usr/lib/aarch64-linux-gnu/libcuda.so.1",
            "/usr/lib64/libcuda.so.1",
            "/usr/lib/libcuda.so.1",
        ]
        .iter()
        .any(|p| Path::new(p).is_file())
    }
}

fn find_code_cmd() -> Option<String> {
    if cfg!(windows) {
        let local = local_app_data();
        let pf = env::var("ProgramFiles").unwrap_or_else(|_| "C:\\Program Files".to_string());
        let pf86 =
            env::var("ProgramFiles(x86)").unwrap_or_else(|_| "C:\\Program Files (x86)".to_string());
        let mut cands = vec![
            local.join("Programs").join("Microsoft VS Code").join("bin").join("code.cmd"),
            PathBuf::from(&pf).join("Microsoft VS Code").join("bin").join("code.cmd"),
            PathBuf::from(&pf86).join("Microsoft VS Code").join("bin").join("code.cmd"),
        ];
        if let Ok(pv) = env::var("PATH") {
            for d in env::split_paths(&pv) {
                cands.push(d.join("code.cmd"));
                cands.push(d.join("code.exe"));
            }
        }
        cands.into_iter().find(|p| p.is_file()).map(|p| p.to_string_lossy().to_string())
    } else {
        let mut cands = vec![
            PathBuf::from("/usr/bin/code"),
            PathBuf::from("/usr/local/bin/code"),
            PathBuf::from("/snap/bin/code"),
        ];
        if let Ok(pv) = env::var("PATH") {
            for d in env::split_paths(&pv) {
                cands.push(d.join("code"));
            }
        }
        cands.into_iter().find(|p| p.is_file()).map(|p| p.to_string_lossy().to_string())
    }
}

fn hidden_cmd(program: &str) -> Command {
    let mut cmd = Command::new(program);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    cmd
}

fn has_code() -> bool {
    if find_code_cmd().is_some() {
        return true;
    }
    if cfg!(windows) {
        hidden_cmd("cmd.exe")
            .args(["/c", "code", "--version"])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .map(|s| s.success())
            .unwrap_or(false)
    } else {
        Command::new("code")
            .arg("--version")
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .map(|s| s.success())
            .unwrap_or(false)
    }
}

fn installed_version() -> Option<String> {
    let exe = exe_path();
    if !exe.is_file() {
        return None;
    }
    let out = hidden_cmd(&exe.to_string_lossy())
        .arg("--version")
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let line = String::from_utf8_lossy(&out.stdout)
        .lines()
        .next()?
        .trim()
        .to_string();
    if line.is_empty() {
        None
    } else {
        Some(line)
    }
}

fn read_user_path_win() -> String {
    let out = hidden_cmd("reg")
        .args(["query", "HKCU\\Environment", "/v", "Path"])
        .output();
    if let Ok(o) = out {
        let s = String::from_utf8_lossy(&o.stdout);
        for line in s.lines() {
            if let Some(idx) = line.find("REG_EXPAND_SZ") {
                return line[idx + 13..].trim().to_string();
            }
            if let Some(idx) = line.find("REG_SZ") {
                return line[idx + 6..].trim().to_string();
            }
        }
    }
    env::var("PATH").unwrap_or_default()
}

fn is_on_path() -> bool {
    if cfg!(windows) {
        let target = bin_dir().to_string_lossy().to_lowercase();
        read_user_path_win()
            .split(';')
            .map(|s| s.trim().to_lowercase())
            .any(|s| s == target)
    } else {
        let b = bin_dir();
        let lb = local_bin_dir();
        let pv = env::var("PATH").unwrap_or_default();
        env::split_paths(&pv).any(|p| p == b || p == lb)
    }
}

pub fn probe_local() -> LocalProbeResult {
    let details = LocalWorkspaceDetails {
        compiler: local_lumen_exe().is_some(),
        lance: local_lance_exe().is_some(),
        ext: local_ext_vsix().is_some(),
        llvm: local_llvm_source().is_some(),
    };
    let local_workspace = details.compiler || details.lance || details.ext || details.llvm;
    LocalProbeResult {
        here: exe_path().is_file(),
        lance_present: lance_path().is_file(),
        has_code: has_code(),
        llvm_here: llvm_here(),
        driver_ready: driver_ready(),
        cuda_ready: cuda_ready(),
        on_path: is_on_path(),
        installed_version: installed_version(),
        local_workspace,
        local_details: details,
        bin_dir: bin_dir().to_string_lossy().to_string(),
        platform: node_platform().to_string(),
        arch: if cfg!(target_arch = "aarch64") {
            "aarch64".to_string()
        } else {
            "x86_64".to_string()
        },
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
        bin_dir: bin_dir().to_string_lossy().to_string(),
    }
}

fn build_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .user_agent(concat!("LumenInstaller/", env!("CARGO_PKG_VERSION")))
        .connect_timeout(Duration::from_secs(10))
        .build()
        .map_err(|e| e.to_string())
}

fn apply_github_headers(
    req: reqwest::RequestBuilder,
    url: &str,
    accept: &str,
) -> reqwest::RequestBuilder {
    let mut b = req.header("Accept", accept);
    let lower = url.to_lowercase();
    if lower.starts_with("https://api.github.com/")
        || lower.starts_with("https://github.com/")
        || lower.starts_with("https://objects.githubusercontent.com/")
    {
        if let Some(tok) = github_token() {
            b = b.header("Authorization", format!("Bearer {tok}"));
        }
    }
    b
}

async fn fetch_repo_tags(client: &reqwest::Client, repo: &str) -> (Vec<String>, bool) {
    let url = format!("https://api.github.com/repos/{repo}/releases?per_page=15");
    let resp = apply_github_headers(client.get(&url), &url, "application/vnd.github+json")
        .timeout(Duration::from_secs(6))
        .send()
        .await;
    match resp {
        Ok(r) if r.status().is_success() => {
            if let Ok(list) = r.json::<Vec<GithubRelease>>().await {
                let tags = list.into_iter().filter_map(|x| x.tag_name).collect();
                (tags, false)
            } else {
                (Vec::new(), true)
            }
        }
        _ => (Vec::new(), true),
    }
}

async fn check_llvm_remote(client: &reqwest::Client) -> bool {
    let url = format!("https://api.github.com/repos/{LLVM_REPO}/releases/latest");
    let resp = apply_github_headers(client.get(&url), &url, "application/vnd.github+json")
        .timeout(Duration::from_secs(6))
        .send()
        .await;
    if let Ok(r) = resp {
        if r.status().is_success() {
            if let Ok(rel) = r.json::<GithubRelease>().await {
                let want = llvm_asset_name();
                return rel
                    .assets
                    .unwrap_or_default()
                    .iter()
                    .any(|a| a.name.as_deref() == Some(want));
            }
        }
    }
    false
}

pub async fn fetch_releases() -> ReleaseInfo {
    let has_local = {
        let p = probe_local();
        p.local_workspace
    };
    let client = match build_client() {
        Ok(c) => c,
        Err(_) => {
            return ReleaseInfo {
                versions: VersionLists {
                    lumen: vec![if has_local { LOCAL_TAG.into() } else { "latest".into() }],
                    ext: vec![if has_local { LOCAL_TAG.into() } else { "latest".into() }],
                },
                private_or_offline: true,
                has_token: github_token().is_some(),
                llvm_available_remote: local_llvm_source().is_some(),
            };
        }
    };

    let ((mut l_tags, l_priv), (mut e_tags, e_priv), llvm_ok) = tokio::join!(
        fetch_repo_tags(&client, LUMEN_REPO),
        fetch_repo_tags(&client, EXT_REPO),
        check_llvm_remote(&client)
    );

    let private_or_offline = (l_tags.is_empty() && l_priv) || (e_tags.is_empty() && e_priv);
    if l_tags.is_empty() {
        l_tags.push("latest".to_string());
    }
    if e_tags.is_empty() {
        e_tags.push("latest".to_string());
    }
    if has_local {
        l_tags.insert(0, LOCAL_TAG.to_string());
        e_tags.insert(0, LOCAL_TAG.to_string());
    }

    ReleaseInfo {
        versions: VersionLists {
            lumen: l_tags,
            ext: e_tags,
        },
        private_or_offline,
        has_token: github_token().is_some(),
        llvm_available_remote: llvm_ok || local_llvm_source().is_some(),
    }
}

fn parse_sha256_sums(body: &str) -> HashMap<String, String> {
    let mut map = HashMap::new();
    for line in body.lines() {
        let parts: Vec<&str> = line.split_whitespace().collect();
        if parts.len() >= 2 && parts[0].len() == 64 && parts[0].chars().all(|c| c.is_ascii_hexdigit()) {
            let file = parts[1].trim_start_matches('*');
            let base = Path::new(file)
                .file_name()
                .map(|s| s.to_string_lossy().to_lowercase())
                .unwrap_or_else(|| file.to_lowercase());
            map.insert(base, parts[0].to_lowercase());
        }
    }
    map
}

async fn resolve_asset_url<F>(
    client: &reqwest::Client,
    repo: &str,
    tag: &str,
    matcher: F,
) -> Result<ResolvedAsset, String>
where
    F: Fn(&str) -> bool,
{
    let url = if tag == "latest" {
        format!("https://api.github.com/repos/{repo}/releases/latest")
    } else {
        format!("https://api.github.com/repos/{repo}/releases/tags/{tag}")
    };

    let resp = apply_github_headers(client.get(&url), &url, "application/vnd.github+json")
        .timeout(Duration::from_secs(8))
        .send()
        .await
        .map_err(|e| format!("Failed querying {repo} ({tag}): {e}"))?;

    if !resp.status().is_success() {
        return Err(format!(
            "GitHub repository {repo} ({tag}) unavailable (HTTP {}). Select \"{LOCAL_TAG}\" or set LUMEN_GITHUB_TOKEN.",
            resp.status().as_u16()
        ));
    }

    let rel: GithubRelease = resp
        .json()
        .await
        .map_err(|e| format!("Invalid GitHub JSON for {repo} ({tag}): {e}"))?;
    let assets = rel.assets.unwrap_or_default();

    let target = assets
        .iter()
        .find(|a| a.name.as_deref().map(&matcher).unwrap_or(false))
        .ok_or_else(|| format!("Asset not found in {repo} ({tag})."))?;

    let asset_name = target.name.clone().unwrap_or_default();
    let use_api_url = github_token().is_some();
    let dl_url = if use_api_url {
        target
            .url
            .clone()
            .or_else(|| target.browser_download_url.clone())
    } else {
        target
            .browser_download_url
            .clone()
            .or_else(|| target.url.clone())
    }
    .ok_or_else(|| format!("No download URL for {asset_name} in {repo}"))?;

    let mut expected_sha256 = None;
    let sums_asset = assets.iter().find(|a| {
        a.name
            .as_deref()
            .map(|n| n.eq_ignore_ascii_case("sha256sums") || n.eq_ignore_ascii_case("sha256sums.txt"))
            .unwrap_or(false)
    });
    if let Some(sa) = sums_asset {
        if let Some(surl) = if use_api_url {
            sa.url.as_ref().or(sa.browser_download_url.as_ref())
        } else {
            sa.browser_download_url.as_ref().or(sa.url.as_ref())
        } {
            if let Ok(r) = apply_github_headers(client.get(surl), surl, "application/octet-stream")
                .timeout(Duration::from_secs(6))
                .send()
                .await
            {
                if let Ok(txt) = r.text().await {
                    expected_sha256 = parse_sha256_sums(&txt).get(&asset_name.to_lowercase()).cloned();
                }
            }
        }
    }

    if expected_sha256.is_none() {
        let sidecar_name = format!("{asset_name}.sha256");
        if let Some(sc) = assets
            .iter()
            .find(|a| a.name.as_deref().map(|n| n.eq_ignore_ascii_case(&sidecar_name)).unwrap_or(false))
        {
            if let Some(surl) = if use_api_url {
                sc.url.as_ref().or(sc.browser_download_url.as_ref())
            } else {
                sc.browser_download_url.as_ref().or(sc.url.as_ref())
            } {
                if let Ok(r) =
                    apply_github_headers(client.get(surl), surl, "application/octet-stream")
                        .timeout(Duration::from_secs(6))
                        .send()
                        .await
                {
                    if let Ok(txt) = r.text().await {
                        expected_sha256 =
                            parse_sha256_sums(&txt).get(&asset_name.to_lowercase()).cloned();
                    }
                }
            }
        }
    }

    Ok(ResolvedAsset {
        url: dl_url,
        name: asset_name,
        size: target.size,
        expected_sha256,
    })
}

fn rename_replacing_with_retry(src: &Path, dest: &Path) -> Result<(), String> {
    let mut last_err = String::new();
    for attempt in 0..4 {
        let _ = fs::remove_file(dest);
        match fs::rename(src, dest) {
            Ok(()) => return Ok(()),
            Err(e) => {
                last_err = e.to_string();
                if attempt < 3 {
                    std::thread::sleep(Duration::from_millis(120 * (attempt as u64 + 1)));
                }
            }
        }
    }
    Err(last_err)
}

async fn stream_download(
    client: &reqwest::Client,
    asset: &ResolvedAsset,
    dest: &Path,
    downloaded_acc: Arc<AtomicU64>,
    on_tick: Arc<dyn Fn() + Send + Sync>,
) -> Result<(), String> {
    check_canceled()?;
    if let Some(parent) = dest.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let tmp = dest.with_extension("part");
    let resp = apply_github_headers(client.get(&asset.url), &asset.url, "application/octet-stream")
        .timeout(Duration::from_secs(300))
        .send()
        .await
        .map_err(|e| format!("Download failed for {}: {e}", asset.name))?;

    if !resp.status().is_success() {
        return Err(format!(
            "HTTP {} downloading {}",
            resp.status().as_u16(),
            asset.name
        ));
    }

    let mut file = fs::File::create(&tmp).map_err(|e| e.to_string())?;
    let mut hasher = Sha256::new();
    let mut stream = resp.bytes_stream();

    while let Some(item) = stream.next().await {
        if let Err(e) = check_canceled() {
            drop(file);
            let _ = fs::remove_file(&tmp);
            return Err(e);
        }
        let chunk = match item {
            Ok(c) => c,
            Err(e) => {
                drop(file);
                let _ = fs::remove_file(&tmp);
                return Err(format!("Stream error for {}: {e}", asset.name));
            }
        };
        if let Err(e) = file.write_all(&chunk) {
            drop(file);
            let _ = fs::remove_file(&tmp);
            return Err(e.to_string());
        }
        hasher.update(&chunk);
        downloaded_acc.fetch_add(chunk.len() as u64, Ordering::Relaxed);
        on_tick();
    }
    if let Err(e) = file.flush() {
        drop(file);
        let _ = fs::remove_file(&tmp);
        return Err(e.to_string());
    }
    drop(file);

    if let Some(expected) = &asset.expected_sha256 {
        let actual = hex::encode(hasher.finalize());
        if !actual.eq_ignore_ascii_case(expected) {
            let _ = fs::remove_file(&tmp);
            return Err(format!(
                "SHA-256 verification failed for {} (expected {expected}, got {actual})",
                asset.name
            ));
        }
    }

    if let Err(e) = rename_replacing_with_retry(&tmp, dest) {
        let _ = fs::remove_file(&tmp);
        return Err(e);
    }
    Ok(())
}

fn copy_file_atomic(src: &Path, dest: &Path) -> Result<(), String> {
    check_canceled()?;
    if let Some(parent) = dest.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let tmp = dest.with_extension("tmp");
    if let Err(e) = fs::copy(src, &tmp) {
        let _ = fs::remove_file(&tmp);
        return Err(e.to_string());
    }
    if let Err(e) = rename_replacing_with_retry(&tmp, dest) {
        let _ = fs::remove_file(&tmp);
        return Err(e);
    }
    Ok(())
}

fn copy_dir_recursive(src: &Path, dest: &Path) -> Result<(), String> {
    check_canceled()?;
    fs::create_dir_all(dest).map_err(|e| e.to_string())?;
    for entry in fs::read_dir(src).map_err(|e| e.to_string())? {
        check_canceled()?;
        let entry = entry.map_err(|e| e.to_string())?;
        let s = entry.path();
        let d = dest.join(entry.file_name());
        if entry.file_type().map(|t| t.is_dir()).unwrap_or(false) {
            copy_dir_recursive(&s, &d)?;
        } else {
            fs::copy(&s, &d).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

#[cfg(unix)]
fn set_exec(path: &Path) {
    use std::os::unix::fs::PermissionsExt;
    if let Ok(meta) = fs::metadata(path) {
        let mut perms = meta.permissions();
        perms.set_mode(0o755);
        let _ = fs::set_permissions(path, perms);
    }
}

#[cfg(not(unix))]
fn set_exec(_path: &Path) {}

fn extract_archive_fast(archive_path: &Path, stage_dir: &Path) -> Result<(), String> {
    check_canceled()?;
    fs::create_dir_all(stage_dir).map_err(|e| e.to_string())?;
    let lower = archive_path.to_string_lossy().to_lowercase();
    if lower.ends_with(".zip") {
        let f = fs::File::open(archive_path).map_err(|e| e.to_string())?;
        let mut zip = zip::ZipArchive::new(f).map_err(|e| format!("Invalid zip archive: {e}"))?;
        for i in 0..zip.len() {
            check_canceled()?;
            let mut file = zip.by_index(i).map_err(|e| e.to_string())?;
            let Some(rel) = file.enclosed_name().map(|p| p.to_path_buf()) else {
                continue;
            };
            let out = stage_dir.join(rel);
            if file.is_dir() {
                fs::create_dir_all(&out).map_err(|e| e.to_string())?;
            } else {
                if let Some(p) = out.parent() {
                    fs::create_dir_all(p).map_err(|e| e.to_string())?;
                }
                let mut dst = fs::File::create(&out).map_err(|e| e.to_string())?;
                std::io::copy(&mut file, &mut dst).map_err(|e| e.to_string())?;
            }
        }
    } else {
        let f = fs::File::open(archive_path).map_err(|e| e.to_string())?;
        let gz = flate2::read::GzDecoder::new(f);
        let mut tar = tar::Archive::new(gz);
        tar.unpack(stage_dir)
            .map_err(|e| format!("Failed extracting tar.gz: {e}"))?;
    }
    Ok(())
}

fn normalize_llvm_extract(stage_dir: &Path, target_dir: &Path) -> Result<(), String> {
    check_canceled()?;
    let clang_name = exe_ext("clang");
    let mut source_root = stage_dir.to_path_buf();
    if !source_root.join("bin").join(&clang_name).exists() {
        if let Ok(rd) = fs::read_dir(stage_dir) {
            for e in rd.flatten() {
                let p = e.path();
                if p.is_dir() && p.join("bin").join(&clang_name).exists() {
                    source_root = p;
                    break;
                }
            }
        }
    }
    let _ = fs::remove_dir_all(target_dir);
    if let Some(p) = target_dir.parent() {
        fs::create_dir_all(p).map_err(|e| e.to_string())?;
    }
    if fs::rename(&source_root, target_dir).is_err() {
        copy_dir_recursive(&source_root, target_dir)?;
    }
    Ok(())
}

pub fn stop_lumen_processes() {
    let root = root_dir();
    if cfg!(windows) {
        let ps = r#"
$root = [System.IO.Path]::GetFullPath($env:LUMEN_STOP_ROOT).TrimEnd('\') + '\'
Get-CimInstance Win32_Process -Filter "Name='lumen.exe' OR Name='lumenlance.exe' OR Name='clang.exe'" |
  Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($root, [System.StringComparison]::OrdinalIgnoreCase) } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
"#;
        let _ = hidden_cmd("powershell")
            .args(["-NoProfile", "-NonInteractive", "-Command", ps])
            .env("LUMEN_STOP_ROOT", root.to_string_lossy().as_ref())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    } else if let Ok(out) = Command::new("ps").args(["-eo", "pid=,args="]).output() {
        let norm_root = fs::canonicalize(&root).unwrap_or(root);
        let root_str = norm_root.to_string_lossy();
        let my_pid = std::process::id();
        for line in String::from_utf8_lossy(&out.stdout).lines() {
            let trimmed = line.trim();
            if let Some((pid_s, cmd)) = trimmed.split_once(char::is_whitespace) {
                if let Ok(pid) = pid_s.trim().parse::<u32>() {
                    if pid != my_pid && cmd.contains(root_str.as_ref()) {
                        let _ = Command::new("kill")
                            .args(["-TERM", &pid.to_string()])
                            .stdout(Stdio::null())
                            .stderr(Stdio::null())
                            .status();
                    }
                }
            }
        }
    }
}

fn posix_profiles() -> Vec<PathBuf> {
    let home = dirs::home_dir().unwrap_or_else(|| PathBuf::from("."));
    vec![home.join(".profile"), home.join(".bashrc"), home.join(".zshrc")]
}

fn add_to_path() -> Result<(), String> {
    let target = bin_dir().to_string_lossy().to_string();
    if cfg!(windows) {
        let cur = read_user_path_win();
        let mut entries: Vec<String> = cur
            .split(';')
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect();
        if !entries.iter().any(|e| e.eq_ignore_ascii_case(&target)) {
            entries.push(target);
            let next = entries.join(";");
            let ps = r#"
[Environment]::SetEnvironmentVariable('Path', $env:LUMEN_NEW_PATH, 'User')
Add-Type -Namespace Win32 -Name Native -MemberDefinition '[DllImport("user32.dll", SetLastError=true, CharSet=CharSet.Auto)] public static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint Msg, UIntPtr wParam, string lParam, uint fuFlags, uint uTimeout, out UIntPtr lpdwResult);'
$r = [UIntPtr]::Zero
[Win32.Native]::SendMessageTimeout([IntPtr]0xffff, 0x001A, [UIntPtr]::Zero, 'Environment', 2, 2000, [ref]$r) | Out-Null
"#;
            let st = hidden_cmd("powershell")
                .args(["-NoProfile", "-NonInteractive", "-Command", ps])
                .env("LUMEN_NEW_PATH", next)
                .status()
                .map_err(|e| e.to_string())?;
            if !st.success() {
                return Err(format!("PATH update failed ({st})"));
            }
        }
    } else {
        let line = format!("export PATH=\"{target}:$PATH\"");
        let marker = "# Added by Lumen installer";
        for rc in posix_profiles() {
            let cur = match fs::read_to_string(&rc) {
                Ok(s) => s,
                Err(_) if rc.ends_with(".profile") => String::new(),
                Err(_) => continue,
            };
            if !cur.contains(&target) {
                let sep = if !cur.is_empty() && !cur.ends_with('\n') { "\n" } else { "" };
                let updated = format!("{cur}{sep}{marker}\n{line}\n");
                let _ = fs::write(&rc, updated);
            }
        }
    }
    Ok(())
}

fn remove_from_path() -> Result<(), String> {
    let target = bin_dir().to_string_lossy().to_string();
    if cfg!(windows) {
        let cur = read_user_path_win();
        let entries: Vec<String> = cur
            .split(';')
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case(&target))
            .collect();
        let next = entries.join(";");
        let ps = r#"[Environment]::SetEnvironmentVariable('Path', $env:LUMEN_NEW_PATH, 'User')"#;
        let _ = hidden_cmd("powershell")
            .args(["-NoProfile", "-NonInteractive", "-Command", ps])
            .env("LUMEN_NEW_PATH", next)
            .status();
    } else {
        for rc in posix_profiles() {
            if let Ok(cur) = fs::read_to_string(&rc) {
                if cur.contains(&target) {
                    let next: Vec<&str> = cur
                        .lines()
                        .filter(|l| !l.contains(&target) && l.trim() != "# Added by Lumen installer")
                        .collect();
                    let _ = fs::write(&rc, next.join("\n"));
                }
            }
        }
    }
    Ok(())
}

#[cfg(unix)]
fn sync_posix_symlinks() {
    let link_dir = local_bin_dir();
    let _ = fs::create_dir_all(&link_dir);
    for target in [exe_path(), lance_path()] {
        if !target.is_file() {
            continue;
        }
        if let Some(name) = target.file_name() {
            let lp = link_dir.join(name);
            let _ = fs::remove_file(&lp);
            let _ = std::os::unix::fs::symlink(&target, &lp);
        }
    }
}

#[cfg(not(unix))]
fn sync_posix_symlinks() {}

#[cfg(unix)]
fn remove_posix_symlinks() {
    let link_dir = local_bin_dir();
    for name in ["lumen", "lumenlance"] {
        let lp = link_dir.join(name);
        if let Ok(meta) = fs::symlink_metadata(&lp) {
            if meta.file_type().is_symlink() {
                let _ = fs::remove_file(&lp);
            }
        }
    }
}

#[cfg(not(unix))]
fn remove_posix_symlinks() {}

pub fn open_url(url: &str) {
    let lower = url.to_lowercase();
    if !lower.starts_with("https://") && !lower.starts_with("http://") {
        return;
    }
    if cfg!(windows) {
        let _ = hidden_cmd("cmd.exe").args(["/c", "start", "", url]).spawn();
    } else if cfg!(target_os = "macos") {
        let _ = Command::new("open").arg(url).spawn();
    } else {
        let _ = Command::new("xdg-open").arg(url).spawn();
    }
}

pub fn open_folder(target: Option<String>) -> bool {
    let dir = target
        .map(PathBuf::from)
        .filter(|p| p.exists())
        .unwrap_or_else(bin_dir);
    let final_dir = if dir.exists() { dir } else { root_dir() };
    let _ = fs::create_dir_all(&final_dir);
    let s = final_dir.to_string_lossy().to_string();
    if cfg!(windows) {
        hidden_cmd("explorer").arg(&s).spawn().is_ok()
    } else if cfg!(target_os = "macos") {
        Command::new("open").arg(&s).spawn().is_ok()
    } else {
        Command::new("xdg-open").arg(&s).spawn().is_ok()
    }
}

pub async fn install<F>(
    tag: String,
    ext_tag: Option<String>,
    with_llvm: bool,
    emit: F,
) -> ActionResult
where
    F: Fn(ProgressUpdate) + Send + Sync + 'static,
{
    cancel_flag().store(false, Ordering::SeqCst);
    let emit = Arc::new(emit);

    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis();
    let tmp_root = env::temp_dir().join(format!("lumen-install-{now_ms}"));
    let use_local_core = tag == LOCAL_TAG;
    let use_local_ext = ext_tag.as_deref() == Some(LOCAL_TAG);

    let mut initial_stages = vec![
        InstallStage {
            id: "prep".into(),
            label: "Resolving artifacts".into(),
            detail: None,
            status: "active".into(),
        },
        InstallStage {
            id: "core".into(),
            label: if use_local_core {
                "Staging local Compiler & LSP".into()
            } else {
                "Downloading Compiler & LSP".into()
            },
            detail: None,
            status: "pending".into(),
        },
    ];
    if with_llvm {
        initial_stages.push(InstallStage {
            id: "llvm".into(),
            label: "Installing LLVM native toolchain".into(),
            detail: None,
            status: "pending".into(),
        });
    }
    if ext_tag.is_some() {
        initial_stages.push(InstallStage {
            id: "ext".into(),
            label: "Installing VS Code extension".into(),
            detail: None,
            status: "pending".into(),
        });
    }
    initial_stages.push(InstallStage {
        id: "env".into(),
        label: "Registering PATH & verifying".into(),
        detail: None,
        status: "pending".into(),
    });

    let stages = Arc::new(Mutex::new(initial_stages));
    let downloaded_acc = Arc::new(AtomicU64::new(0));
    let total_acc = Arc::new(AtomicU64::new(0));
    let start_time = Instant::now();
    let last_emit = Arc::new(Mutex::new(Instant::now() - Duration::from_secs(1)));

    let set_stage = {
        let stages = stages.clone();
        move |id: &str, status: &str, detail: Option<String>| {
            if let Ok(mut g) = stages.lock() {
                if let Some(s) = g.iter_mut().find(|x| x.id == id) {
                    s.status = status.to_string();
                    if detail.is_some() {
                        s.detail = detail;
                    }
                }
            }
        }
    };

    let push_progress = {
        let stages = stages.clone();
        let downloaded_acc = downloaded_acc.clone();
        let total_acc = total_acc.clone();
        let last_emit = last_emit.clone();
        let emit = emit.clone();
        move |status: &str, pct: f64, force: bool| {
            let now = Instant::now();
            if !force {
                if let Ok(mut g) = last_emit.lock() {
                    if now.duration_since(*g) < Duration::from_millis(85) {
                        return;
                    }
                    *g = now;
                }
            } else if let Ok(mut g) = last_emit.lock() {
                *g = now;
            }
            let dl = downloaded_acc.load(Ordering::Relaxed);
            let tot = total_acc.load(Ordering::Relaxed);
            let elapsed = start_time.elapsed().as_secs_f64().max(0.25);
            let speed = if dl > 0 {
                Some((dl as f64 / elapsed) as u64)
            } else {
                None
            };
            let st_snap = stages.lock().ok().map(|g| g.clone());
            emit(ProgressUpdate {
                status: Some(status.to_string()),
                progress: Some(pct.clamp(0.0, 100.0)),
                speed_bps: speed,
                downloaded_bytes: if dl > 0 { Some(dl) } else { None },
                total_bytes: if tot > 0 { Some(tot) } else { None },
                stages: st_snap,
            });
        }
    };

    let result: Result<String, String> = (async {
        push_progress("Preparing installation...", 4.0, true);
        fs::create_dir_all(bin_dir()).map_err(|e| e.to_string())?;
        fs::create_dir_all(&tmp_root).map_err(|e| e.to_string())?;
        check_canceled()?;

        let client = build_client()?;
        let local_lumen = if use_local_core { local_lumen_exe() } else { None };
        let local_lance = if use_local_core { local_lance_exe() } else { None };
        let local_vsix = if use_local_ext { local_ext_vsix() } else { None };
        let local_llvm = if use_local_core { local_llvm_source() } else { None };

        if use_local_core && local_lumen.is_none() {
            return Err("No local lumen build found in workspace. Build Lumen or choose a GitHub tag.".into());
        }
        if use_local_ext && local_vsix.is_none() {
            return Err("No local lumen-lang-*.vsix found in Lumen_lang/.".into());
        }

        let arch_suffix = if cfg!(target_arch = "aarch64") {
            "aarch64"
        } else {
            "x86_64"
        };

        let mut lumen_remote: Option<ResolvedAsset> = None;
        let mut lance_remote: Option<ResolvedAsset> = None;
        let mut ext_remote: Option<ResolvedAsset> = None;
        let mut llvm_remote: Option<ResolvedAsset> = None;
        let mut llvm_fallback_reason: Option<String> = None;
        let mut used_system_llvm = false;

        if !use_local_core {
            let r = resolve_asset_url(&client, LUMEN_REPO, &tag, |n| {
                let l = n.to_lowercase();
                if cfg!(windows) {
                    l == "lumen.exe" || l == "lumen-windows-x86_64.exe"
                } else if cfg!(target_os = "macos") {
                    l == "lumen-macos-universal" || l == "lumen"
                } else {
                    l == format!("lumen-linux-{arch_suffix}") || l == "lumen"
                }
            })
            .await?;
            if let Some(sz) = r.size {
                total_acc.fetch_add(sz, Ordering::Relaxed);
            }
            lumen_remote = Some(r);

            let lance_tag = ext_tag
                .as_deref()
                .filter(|t| *t != LOCAL_TAG)
                .unwrap_or("latest");
            let lance_match = |n: &str| {
                let l = n.to_lowercase();
                if cfg!(windows) {
                    l == "lumenlance.exe"
                } else if cfg!(target_os = "macos") {
                    l == "lumenlance-macos-universal" || l == "lumenlance"
                } else {
                    l == format!("lumenlance-linux-{arch_suffix}") || l == "lumenlance"
                }
            };
            // Check EXT_REPO first (authoritative SHA256SUMS for lumenlance.exe); only query LUMEN_REPO lazily if missing.
            let lance_res = match resolve_asset_url(&client, EXT_REPO, lance_tag, lance_match).await {
                Ok(r) => Ok(r),
                Err(_) => resolve_asset_url(&client, LUMEN_REPO, &tag, lance_match).await,
            };
            if let Ok(r) = lance_res {
                if let Some(sz) = r.size {
                    total_acc.fetch_add(sz, Ordering::Relaxed);
                }
                lance_remote = Some(r);
            }
        }

        if with_llvm && !(use_local_core && local_llvm.is_some()) {
            let want = llvm_asset_name();
            match resolve_asset_url(&client, LLVM_REPO, "latest", |n| n == want).await {
                Ok(r) => {
                    if let Some(sz) = r.size {
                        total_acc.fetch_add(sz, Ordering::Relaxed);
                    }
                    llvm_remote = Some(r);
                }
                Err(e) => {
                    if cfg!(windows) {
                        return Err(e);
                    }
                    if let Some(sys_clang) = find_system_clang() {
                        used_system_llvm = true;
                        let bn = sys_clang
                            .file_name()
                            .map(|s| s.to_string_lossy().to_string())
                            .unwrap_or_else(|| "clang".into());
                        llvm_fallback_reason = Some(format!("Using system {bn}"));
                    } else {
                        llvm_fallback_reason = Some("Bundle unavailable (install clang + lld)".into());
                    }
                }
            }
        }

        if let Some(et) = ext_tag.as_deref() {
            if !use_local_ext {
                let r = resolve_asset_url(&client, EXT_REPO, et, |n| {
                    n.to_lowercase().ends_with(".vsix")
                })
                .await?;
                if let Some(sz) = r.size {
                    total_acc.fetch_add(sz, Ordering::Relaxed);
                }
                ext_remote = Some(r);
            }
        }

        check_canceled()?;
        set_stage(
            "prep",
            "done",
            Some(if use_local_core {
                "Workspace ready".into()
            } else {
                "Release resolved".into()
            }),
        );
        stop_lumen_processes();
        set_stage("core", "active", None);
        if with_llvm {
            set_stage("llvm", "active", None);
        }
        if ext_tag.is_some() {
            set_stage("ext", "active", None);
        }
        push_progress("Streaming artifacts in parallel...", 12.0, true);

        let on_tick: Arc<dyn Fn() + Send + Sync> = {
            let push_progress = push_progress.clone();
            let downloaded_acc = downloaded_acc.clone();
            let total_acc = total_acc.clone();
            Arc::new(move || {
                let dl = downloaded_acc.load(Ordering::Relaxed);
                let tot = total_acc.load(Ordering::Relaxed);
                let ratio = if tot > 0 {
                    (dl as f64 / tot as f64).min(1.0)
                } else {
                    0.45
                };
                push_progress("Downloading toolchain...", 12.0 + ratio * 58.0, false);
            })
        };

        // Download / stage compiler, lumenlance, extension, and LLVM concurrently.
        let lumen_fut = async {
            if let Some(src) = &local_lumen {
                let s = src.clone();
                tokio::task::spawn_blocking(move || {
                    copy_file_atomic(&s, &exe_path())?;
                    set_exec(&exe_path());
                    Ok::<(), String>(())
                })
                .await
                .map_err(|e| e.to_string())??;
            } else if let Some(r) = &lumen_remote {
                stream_download(&client, r, &exe_path(), downloaded_acc.clone(), on_tick.clone()).await?;
                set_exec(&exe_path());
            }
            Ok::<(), String>(())
        };

        let lance_fut = async {
            // Only use local_lance when installing from local workspace (never mix into remote tag installs).
            if let Some(src) = &local_lance {
                let s = src.clone();
                tokio::task::spawn_blocking(move || {
                    copy_file_atomic(&s, &lance_path())?;
                    set_exec(&lance_path());
                    Ok::<(), String>(())
                })
                .await
                .map_err(|e| e.to_string())??;
            } else if let Some(r) = &lance_remote {
                stream_download(&client, r, &lance_path(), downloaded_acc.clone(), on_tick.clone()).await?;
                set_exec(&lance_path());
            }
            Ok::<(), String>(())
        };

        let ext_fut = async {
            if ext_tag.is_some() {
                if let Some(v) = &local_vsix {
                    return Ok::<Option<PathBuf>, String>(Some(v.clone()));
                } else if let Some(r) = &ext_remote {
                    let dest = tmp_root.join(&r.name);
                    stream_download(&client, r, &dest, downloaded_acc.clone(), on_tick.clone()).await?;
                    return Ok(Some(dest));
                }
            }
            Ok(None)
        };

        let llvm_fut = async {
            if with_llvm {
                if let Some(LocalLlvm::Archive(p)) = &local_llvm {
                    return Ok::<(Option<PathBuf>, bool, bool, Option<String>), String>((
                        Some(p.clone()),
                        false,
                        false,
                        None,
                    ));
                } else if let Some(LocalLlvm::Dir(d)) = &local_llvm {
                    let src_d = d.clone();
                    tokio::task::spawn_blocking(move || copy_dir_recursive(&src_d, &llvm_dir()))
                        .await
                        .map_err(|e| e.to_string())??;
                    return Ok((None, true, false, None));
                } else if let Some(r) = &llvm_remote {
                    let dest = tmp_root.join(llvm_asset_name());
                    match stream_download(&client, r, &dest, downloaded_acc.clone(), on_tick.clone()).await {
                        Ok(()) => return Ok((Some(dest), false, false, None)),
                        Err(e) => {
                            if cfg!(windows) || e == "__CANCELED__" {
                                return Err(e);
                            }
                            let _ = fs::remove_file(&dest);
                            if let Some(sys_clang) = find_system_clang() {
                                let bn = sys_clang
                                    .file_name()
                                    .map(|s| s.to_string_lossy().to_string())
                                    .unwrap_or_else(|| "clang".into());
                                return Ok((None, false, true, Some(format!("Using system {bn}"))));
                            }
                            return Ok((
                                None,
                                false,
                                false,
                                Some("Download failed (install clang + lld)".into()),
                            ));
                        }
                    }
                }
            }
            Ok((None, false, false, None))
        };

        let (lumen_res, lance_res, ext_res, llvm_res) = tokio::join!(lumen_fut, lance_fut, ext_fut, llvm_fut);
        lumen_res?;
        lance_res?;
        let vsix_to_install = ext_res?;
        let (llvm_archive, llvm_local_dir_copied, llvm_dl_sys, llvm_dl_reason) = llvm_res?;
        if llvm_local_dir_copied {
            set_stage("llvm", "done", Some("Local directory copied".into()));
        }
        if llvm_dl_sys {
            used_system_llvm = true;
        }
        if llvm_dl_reason.is_some() {
            llvm_fallback_reason = llvm_dl_reason;
        }

        check_canceled()?;
        set_stage(
            "core",
            "done",
            Some(if lance_path().is_file() {
                "Compiler + LSP".into()
            } else {
                "Compiler".into()
            }),
        );
        push_progress("Extracting & integrating components...", 74.0, true);

        if with_llvm {
            if let Some(arc) = llvm_archive {
                let extract_stage = tmp_root.join("llvm-extract");
                set_stage(
                    "llvm",
                    "active",
                    Some(if cfg!(windows) {
                        "Extracting zip archive...".into()
                    } else {
                        "Extracting tar.gz archive...".into()
                    }),
                );
                push_progress("Extracting LLVM native backend...", 78.0, true);
                match extract_archive_fast(&arc, &extract_stage)
                    .and_then(|_| normalize_llvm_extract(&extract_stage, &llvm_dir()))
                {
                    Ok(()) => {
                        let lbl = if cfg!(windows) && driver_ready() {
                            "clang + lld-link"
                        } else {
                            "clang + ld.lld"
                        };
                        set_stage("llvm", "done", Some(lbl.into()));
                    }
                    Err(e) => {
                        if cfg!(windows) || e == "__CANCELED__" {
                            return Err(e);
                        }
                        if let Some(sys_clang) = find_system_clang() {
                            used_system_llvm = true;
                            let bn = sys_clang
                                .file_name()
                                .map(|s| s.to_string_lossy().to_string())
                                .unwrap_or_else(|| "clang".into());
                            llvm_fallback_reason = Some(format!("Using system {bn}"));
                            set_stage("llvm", "done", llvm_fallback_reason.clone());
                        } else {
                            llvm_fallback_reason = Some("Extract failed (install clang + lld)".into());
                            set_stage("llvm", "skipped", llvm_fallback_reason.clone());
                        }
                    }
                }
            } else if !(use_local_core && local_llvm.is_some()) {
                if used_system_llvm {
                    set_stage(
                        "llvm",
                        "done",
                        Some(llvm_fallback_reason.clone().unwrap_or_else(|| "Using system clang".into())),
                    );
                } else if let Some(reason) = &llvm_fallback_reason {
                    set_stage("llvm", "skipped", Some(reason.clone()));
                } else {
                    set_stage("llvm", "done", None);
                }
            }
        }

        if let Some(vsix) = vsix_to_install {
            let bn = vsix
                .file_name()
                .map(|s| s.to_string_lossy().to_string())
                .unwrap_or_else(|| "extension.vsix".into());
            set_stage("ext", "active", Some(bn.clone()));
            let code_bin = find_code_cmd().unwrap_or_else(|| "code".to_string());
            let vsix_str = vsix.to_string_lossy().to_string();
            let ok = if cfg!(windows) {
                hidden_cmd("cmd.exe")
                    .args(["/c", &code_bin, "--install-extension", &vsix_str, "--force"])
                    .status()
                    .map(|s| s.success())
                    .unwrap_or(false)
            } else {
                Command::new(&code_bin)
                    .args(["--install-extension", &vsix_str, "--force"])
                    .status()
                    .map(|s| s.success())
                    .unwrap_or(false)
            };
            if ok {
                set_stage("ext", "done", Some(bn));
            } else {
                set_stage("ext", "skipped", Some("VS Code CLI unavailable".into()));
            }
        }

        set_stage("env", "active", Some("Updating User PATH".into()));
        add_to_path()?;
        sync_posix_symlinks();

        let ver = installed_version();
        set_stage("env", "done", Some(ver.clone().unwrap_or_else(|| "Ready".into())));
        push_progress("Installation complete", 100.0, true);

        let mut items = Vec::new();
        items.push(ver.unwrap_or_else(|| "Lumen compiler".into()));
        if lance_path().is_file() {
            items.push("Lumenlance LSP".into());
        }
        if with_llvm && llvm_here() {
            items.push(if used_system_llvm {
                "system LLVM".into()
            } else {
                "LLVM native backend".into()
            });
        }
        if ext_tag.is_some() {
            items.push("VS Code ext".into());
        }
        let note = if with_llvm && llvm_fallback_reason.is_some() && !used_system_llvm {
            " Note: bundled LLVM was unavailable; install clang & lld via your package manager for native builds."
        } else {
            ""
        };
        Ok(format!(
            "Installed {} to {}. Open a new terminal to run `lumen`.{note}",
            items.join(" · "),
            bin_dir().display()
        ))
    })
    .await;

    let _ = fs::remove_dir_all(&tmp_root);

    match result {
        Ok(msg) => ActionResult {
            ok: true,
            canceled: None,
            message: msg,
        },
        Err(e) if e == "__CANCELED__" => ActionResult {
            ok: false,
            canceled: Some(true),
            message: "Installation cancelled.".into(),
        },
        Err(e) => ActionResult {
            ok: false,
            canceled: None,
            message: e,
        },
    }
}

pub fn uninstall<F>(emit: F) -> ActionResult
where
    F: Fn(ProgressUpdate),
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
        status: Some("Stopping Lumen & Lumenlance processes...".into()),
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
        status: Some("Uninstalling VS Code extension...".into()),
        progress: Some(35.0),
        speed_bps: None,
        downloaded_bytes: None,
        total_bytes: None,
        stages: Some(stages.clone()),
    });

    if let Some(code_bin) = find_code_cmd() {
        let _ = if cfg!(windows) {
            hidden_cmd("cmd.exe")
                .args(["/c", &code_bin, "--uninstall-extension", "JamesKnight0001.lumen-lang"])
                .status()
        } else {
            Command::new(&code_bin)
                .args(["--uninstall-extension", "JamesKnight0001.lumen-lang"])
                .status()
        };
        stop_lumen_processes();
        stages[1].status = "done".into();
    } else {
        stages[1].status = "skipped".into();
        stages[1].detail = Some("VS Code CLI unavailable".into());
    }

    stages[2].status = "active".into();
    emit(ProgressUpdate {
        status: Some("Cleaning User PATH...".into()),
        progress: Some(55.0),
        speed_bps: None,
        downloaded_bytes: None,
        total_bytes: None,
        stages: Some(stages.clone()),
    });
    let _ = remove_from_path();
    remove_posix_symlinks();
    stages[2].status = "done".into();
    stages[3].status = "active".into();
    emit(ProgressUpdate {
        status: Some(format!("Removing files from {}...", root_dir().display())),
        progress: Some(78.0),
        speed_bps: None,
        downloaded_bytes: None,
        total_bytes: None,
        stages: Some(stages.clone()),
    });

    let remove_err = if root_dir().exists() {
        fs::remove_dir_all(root_dir()).err()
    } else {
        None
    };
    if root_dir().exists() {
        stages[3].status = "error".into();
        let detail = remove_err
            .map(|e| e.to_string())
            .unwrap_or_else(|| "Files still in use".into());
        stages[3].detail = Some(detail.clone());
        emit(ProgressUpdate {
            status: Some("Uninstall incomplete".into()),
            progress: Some(100.0),
            speed_bps: None,
            downloaded_bytes: None,
            total_bytes: None,
            stages: Some(stages),
        });
        return ActionResult {
            ok: false,
            canceled: None,
            message: format!(
                "Cleaned User PATH, but some files remain in {} ({detail}). Close running terminals or editors and retry.",
                root_dir().display()
            ),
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
            "Stopped running Lumen processes, removed {}, and cleaned your User PATH.",
            root_dir().display()
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let d = env::temp_dir().join(format!("lumen-installer-test-{name}-{nanos}"));
        fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn parse_sha256_sums_handles_binary_marker_and_paths() {
        let h1 = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
        let h2 = "ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789";
        let raw = format!("{h1}  lumen.exe\n{h2} *dir/lumenlance.exe\ninvalid line\n");
        let parsed = parse_sha256_sums(&raw);
        assert_eq!(parsed.get("lumen.exe").map(String::as_str), Some(h1));
        assert_eq!(
            parsed.get("lumenlance.exe").map(String::as_str),
            Some(h2.to_lowercase().as_str())
        );
        assert_eq!(parsed.len(), 2);
    }

    #[test]
    fn parse_vsix_ver_extracts_semver_tuple() {
        assert_eq!(parse_vsix_ver("lumen-lang-0.27.0.vsix"), (0, 27, 0));
        assert_eq!(parse_vsix_ver("LUMEN-LANG-1.2.3.VSIX"), (1, 2, 3));
        assert_eq!(parse_vsix_ver("other-1.2.3.vsix"), (0, 0, 0));
        assert_eq!(parse_vsix_ver("lumen-lang-bad.vsix"), (0, 0, 0));
    }

    #[test]
    fn copy_file_atomic_replaces_existing_file() {
        let dir = temp_dir("atomic");
        let src = dir.join("src.bin");
        let dst = dir.join("dst.bin");
        fs::write(&src, b"new-bytes").unwrap();
        fs::write(&dst, b"old-bytes").unwrap();
        copy_file_atomic(&src, &dst).unwrap();
        assert_eq!(fs::read(&dst).unwrap(), b"new-bytes");
        assert!(!dst.with_extension("tmp").exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn normalize_llvm_extract_unwraps_nested_root() {
        let dir = temp_dir("llvm-norm");
        let stage = dir.join("stage");
        let nested_bin = stage.join("lumen-llvm-pkg").join("bin");
        fs::create_dir_all(&nested_bin).unwrap();
        let clang = exe_ext("clang");
        fs::write(nested_bin.join(&clang), b"stub").unwrap();
        let target = dir.join("out");
        normalize_llvm_extract(&stage, &target).unwrap();
        assert!(target.join("bin").join(&clang).is_file());
        let _ = fs::remove_dir_all(&dir);
    }
}
