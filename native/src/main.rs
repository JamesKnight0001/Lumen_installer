#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

#[cfg(windows)]
mod backend;
#[cfg(windows)]
mod webview;

#[cfg(windows)]
mod win_installer {
use crate::backend::{
    fetch_releases, install, local_app_data, open_folder, open_url, probe, probe_local,
    run_doctor, to_wide, uninstall, ChildTracker,
};
use crate::webview::WebViewHost;
use serde::Deserialize;
use std::cell::RefCell;
use std::collections::VecDeque;
use std::fs;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use windows_sys::Win32::Foundation::{
    CloseHandle, GetLastError, ERROR_ALREADY_EXISTS, HWND, LPARAM, LRESULT, RECT, WPARAM,
};
use windows_sys::Win32::Graphics::Dwm::DwmSetWindowAttribute;
use windows_sys::Win32::Graphics::Gdi::{CreateSolidBrush, DeleteObject};
use windows_sys::Win32::System::Com::{CoInitializeEx, CoUninitialize, COINIT_APARTMENTTHREADED};
use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
use windows_sys::Win32::System::Threading::CreateMutexW;
use windows_sys::Win32::UI::Input::KeyboardAndMouse::ReleaseCapture;
use windows_sys::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, FindWindowW, GetClientRect,
    GetMessageW, GetSystemMetrics, LoadCursorW, LoadIconW, PostMessageW, PostQuitMessage,
    RegisterClassExW, SendMessageW, SetForegroundWindow, ShowWindow, TranslateMessage,
    CW_USEDEFAULT, HTCAPTION, IDC_ARROW, MSG, SM_CXSCREEN, SM_CYSCREEN, SW_MINIMIZE, SW_RESTORE,
    WM_APP, WM_CLOSE, WM_DESTROY, WM_MOVE, WM_NCLBUTTONDOWN, WM_SIZE, WNDCLASSEXW,
    WS_CLIPCHILDREN, WS_MINIMIZEBOX, WS_POPUP, WS_SYSMENU,
};

const WM_APP_EVAL_JS: u32 = WM_APP + 1;
const WM_APP_WIN_CMD: u32 = WM_APP + 2;

const CMD_MINIMIZE: usize = 1;
const CMD_CLOSE: usize = 2;
const CMD_DRAG: usize = 3;

const INDEX_HTML: &str = include_str!("../../app/renderer/index.html");
const STYLES_CSS: &str = include_str!("../../app/renderer/styles.css");
const RENDERER_JS: &str = include_str!("../../app/renderer/renderer.js");

const IPC_BRIDGE_JS: &str = r#"
(function() {
  var pending = new Map();
  var progressListeners = new Set();
  var nextId = 1;

  window.__lumenResolve = function(id, ok, payload) {
    var entry = pending.get(id);
    if (!entry) return;
    pending.delete(id);
    if (ok) entry.resolve(payload);
    else entry.reject(new Error(typeof payload === 'string' ? payload : 'IPC error'));
  };

  window.__lumenProgress = function(u) {
    progressListeners.forEach(function(cb) {
      try { cb(u); } catch (e) {}
    });
  };

  function postMsg(obj) {
    var txt = JSON.stringify(obj);
    if (window.chrome && window.chrome.webview) {
      window.chrome.webview.postMessage(txt);
    }
  }

  function call(cmd, args) {
    return new Promise(function(resolve, reject) {
      var id = nextId++;
      pending.set(id, { resolve: resolve, reject: reject });
      postMsg({ id: id, cmd: cmd, args: args || null });
    });
  }

  function send(cmd, args) {
    postMsg({ id: 0, cmd: cmd, args: args || null });
  }

  window.lumen = {
    minimize: function() { send('win:min'); },
    close: function() { send('win:close'); },
    startDrag: function() { send('win:drag'); },
    probeLocal: function() { return call('env:probeLocal'); },
    fetchReleases: function() { return call('env:fetchReleases'); },
    probe: function() { return call('env:probe'); },
    doctor: function() { return call('env:doctor'); },
    openUrl: function(url) { send('open:url', { url: url }); },
    openFolder: function(target) { return call('open:folder', { target: target || null }); },
    install: function(tag, extTag, withLlvm) {
      return call('action:install', { tag: tag, extTag: extTag, withLlvm: !!withLlvm });
    },
    cancel: function() { return call('action:cancel'); },
    uninstall: function() { return call('action:uninstall'); },
    onProgress: function(cb) {
      progressListeners.add(cb);
      return function() { progressListeners.delete(cb); };
    }
  };
})();
"#;

fn build_html() -> String {
    let mut html = INDEX_HTML.replace(
        "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'\" />",
        "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'self' 'unsafe-inline'; img-src 'self' data:; style-src 'self' 'unsafe-inline'\" />",
    );
    html = html.replace(
        "<link rel=\"stylesheet\" href=\"styles.css\" />",
        &format!("<style>{STYLES_CSS}</style>"),
    );
    html = html.replace(
        "<script src=\"renderer.js\"></script>",
        &format!("<script>{IPC_BRIDGE_JS}\n{RENDERER_JS}</script>"),
    );
    html
}

#[derive(Deserialize)]
struct IpcEnvelope {
    id: u64,
    cmd: String,
    args: Option<serde_json::Value>,
}

#[derive(Clone)]
struct Dispatcher {
    hwnd_raw: isize,
    js_queue: Arc<Mutex<VecDeque<String>>>,
    active_cancel: Arc<Mutex<Option<Arc<AtomicBool>>>>,
    tracker: Arc<ChildTracker>,
}

impl Dispatcher {
    fn hwnd(&self) -> HWND {
        self.hwnd_raw as HWND
    }

    fn push_js(&self, script: String) {
        if let Ok(mut q) = self.js_queue.lock() {
            q.push_back(script);
        }
        unsafe {
            PostMessageW(self.hwnd(), WM_APP_EVAL_JS, 0, 0);
        }
    }
}

struct UiState {
    webview: Option<WebViewHost>,
    dispatcher: Option<Dispatcher>,
}

thread_local! {
    static UI_STATE: RefCell<UiState> = RefCell::new(UiState {
        webview: None,
        dispatcher: None,
    });
}

fn acquire_single_instance_event() -> Option<windows_sys::Win32::Foundation::HANDLE> {
    let name = to_wide("Local\\LumenInstallerSingleInstance");
    let h = unsafe { CreateMutexW(std::ptr::null(), 0, name.as_ptr()) };
    if h.is_null() {
        return None;
    }
    if unsafe { GetLastError() } == ERROR_ALREADY_EXISTS {
        let title = to_wide("Lumen Installer");
        let hwnd = unsafe { FindWindowW(std::ptr::null(), title.as_ptr()) };
        if !hwnd.is_null() {
            unsafe {
                ShowWindow(hwnd, SW_RESTORE);
                SetForegroundWindow(hwnd);
            }
        }
        unsafe {
            CloseHandle(h);
        }
        return None;
    }
    Some(h)
}

unsafe extern "system" fn wnd_proc(hwnd: HWND, msg: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    match msg {
        WM_SIZE => {
            UI_STATE.with(|st| {
                if let Some(wv) = &st.borrow().webview {
                    let mut rc = RECT {
                        left: 0,
                        top: 0,
                        right: 560,
                        bottom: 700,
                    };
                    GetClientRect(hwnd, &mut rc);
                    wv.resize(rc);
                }
            });
            0
        }
        WM_MOVE => {
            UI_STATE.with(|st| {
                if let Some(wv) = &st.borrow().webview {
                    wv.notify_moved();
                }
            });
            0
        }
        WM_APP_EVAL_JS => {
            let scripts: Vec<String> = UI_STATE.with(|st| {
                if let Some(d) = &st.borrow().dispatcher {
                    d.js_queue
                        .lock()
                        .map(|mut q| q.drain(..).collect())
                        .unwrap_or_default()
                } else {
                    Vec::new()
                }
            });
            UI_STATE.with(|st| {
                if let Some(wv) = &st.borrow().webview {
                    for s in scripts {
                        wv.eval_js(&s);
                    }
                }
            });
            0
        }
        WM_APP_WIN_CMD => {
            match wparam {
                CMD_MINIMIZE => {
                    ShowWindow(hwnd, SW_MINIMIZE);
                }
                CMD_CLOSE => {
                    PostMessageW(hwnd, WM_CLOSE, 0, 0);
                }
                CMD_DRAG => {
                    ReleaseCapture();
                    SendMessageW(hwnd, WM_NCLBUTTONDOWN, HTCAPTION as usize, 0);
                }
                _ => {}
            }
            0
        }
        WM_CLOSE => {
            UI_STATE.with(|st| {
                let mut b = st.borrow_mut();
                if let Some(d) = &b.dispatcher {
                    if let Ok(cg) = d.active_cancel.lock() {
                        if let Some(f) = cg.as_ref() {
                            f.store(true, Ordering::Relaxed);
                        }
                    }
                    d.tracker.kill_all();
                }
                if let Some(wv) = &b.webview {
                    wv.close();
                }
                b.webview = None;
            });
            DestroyWindow(hwnd);
            0
        }
        WM_DESTROY => {
            PostQuitMessage(0);
            0
        }
        _ => DefWindowProcW(hwnd, msg, wparam, lparam),
    }
}

pub fn run() {
    if std::env::args().any(|a| a == "--probe-json") {
        let out = serde_json::to_string_pretty(&probe()).unwrap_or_else(|_| "{}".into());
        println!("{out}");
        return;
    }

    let instance_handle = acquire_single_instance_event();
    if instance_handle.is_none() {
        return;
    }

    unsafe {
        CoInitializeEx(std::ptr::null(), COINIT_APARTMENTTHREADED as u32);
    }

    let hinst = unsafe { GetModuleHandleW(std::ptr::null()) };
    let class_name = to_wide("LumenInstallerWindow");
    let bg_brush = unsafe { CreateSolidBrush(0x0008_0A07) };
    let icon = unsafe { LoadIconW(hinst, 1usize as *const u16) };
    let cursor = unsafe { LoadCursorW(std::ptr::null_mut(), IDC_ARROW) };

    let wc = WNDCLASSEXW {
        cbSize: std::mem::size_of::<WNDCLASSEXW>() as u32,
        style: 0,
        lpfnWndProc: Some(wnd_proc),
        cbClsExtra: 0,
        cbWndExtra: 0,
        hInstance: hinst,
        hIcon: icon,
        hCursor: cursor,
        hbrBackground: bg_brush,
        lpszMenuName: std::ptr::null(),
        lpszClassName: class_name.as_ptr(),
        hIconSm: icon,
    };
    unsafe {
        RegisterClassExW(&wc);
    }

    let w = 560;
    let h = 700;
    let sx = unsafe { GetSystemMetrics(SM_CXSCREEN) };
    let sy = unsafe { GetSystemMetrics(SM_CYSCREEN) };
    let x = if sx > w { (sx - w) / 2 } else { CW_USEDEFAULT };
    let y = if sy > h { (sy - h) / 2 } else { CW_USEDEFAULT };

    let title = to_wide("Lumen Installer");
    let hwnd = unsafe {
        CreateWindowExW(
            0,
            class_name.as_ptr(),
            title.as_ptr(),
            WS_POPUP | WS_MINIMIZEBOX | WS_SYSMENU | WS_CLIPCHILDREN,
            x,
            y,
            w,
            h,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            hinst,
            std::ptr::null(),
        )
    };
    if hwnd.is_null() {
        return;
    }

    let dark: i32 = 1;
    let round: i32 = 2;
    unsafe {
        DwmSetWindowAttribute(
            hwnd,
            20,
            &dark as *const i32 as *const _,
            std::mem::size_of::<i32>() as u32,
        );
        DwmSetWindowAttribute(
            hwnd,
            33,
            &round as *const i32 as *const _,
            std::mem::size_of::<i32>() as u32,
        );
    }

    let dispatcher = Dispatcher {
        hwnd_raw: hwnd as isize,
        js_queue: Arc::new(Mutex::new(VecDeque::new())),
        active_cancel: Arc::new(Mutex::new(None)),
        tracker: Arc::new(ChildTracker::default()),
    };

    let user_data_dir = local_app_data().join("LumenInstaller").join("WebView2");
    let _ = fs::create_dir_all(&user_data_dir);
    let html = build_html();

    let d_ipc = dispatcher.clone();
    let wv = WebViewHost::create(
        hwnd,
        &user_data_dir,
        html,
        Box::new(move |raw| {
            let Ok(msg) = serde_json::from_str::<IpcEnvelope>(&raw) else {
                return;
            };
            let id = msg.id;
            let cmd = msg.cmd;
            let args = msg.args.unwrap_or(serde_json::Value::Null);

            match cmd.as_str() {
                "win:min" => unsafe {
                    PostMessageW(d_ipc.hwnd(), WM_APP_WIN_CMD, CMD_MINIMIZE, 0);
                },
                "win:close" => unsafe {
                    PostMessageW(d_ipc.hwnd(), WM_APP_WIN_CMD, CMD_CLOSE, 0);
                },
                "win:drag" => unsafe {
                    PostMessageW(d_ipc.hwnd(), WM_APP_WIN_CMD, CMD_DRAG, 0);
                },
                "open:url" => {
                    if let Some(u) = args.get("url").and_then(|v| v.as_str()) {
                        open_url(u);
                    }
                }
                "action:cancel" => {
                    if let Ok(g) = d_ipc.active_cancel.lock() {
                        if let Some(flag) = g.as_ref() {
                            flag.store(true, Ordering::Relaxed);
                        }
                    }
                    d_ipc.tracker.kill_all();
                    d_ipc.push_js(format!("window.__lumenResolve({id}, true, null);"));
                }
                "env:probeLocal" => {
                    let d = d_ipc.clone();
                    thread::spawn(move || {
                        let res = probe_local();
                        let json = serde_json::to_string(&res).unwrap_or_else(|_| "null".into());
                        d.push_js(format!("window.__lumenResolve({id}, true, {json});"));
                    });
                }
                "env:fetchReleases" => {
                    let d = d_ipc.clone();
                    thread::spawn(move || {
                        let res = fetch_releases();
                        let json = serde_json::to_string(&res).unwrap_or_else(|_| "null".into());
                        d.push_js(format!("window.__lumenResolve({id}, true, {json});"));
                    });
                }
                "env:probe" => {
                    let d = d_ipc.clone();
                    thread::spawn(move || {
                        let res = probe();
                        let json = serde_json::to_string(&res).unwrap_or_else(|_| "null".into());
                        d.push_js(format!("window.__lumenResolve({id}, true, {json});"));
                    });
                }
                "env:doctor" => {
                    let d = d_ipc.clone();
                    thread::spawn(move || {
                        let res = run_doctor();
                        let json = serde_json::to_string(&res).unwrap_or_else(|_| "null".into());
                        d.push_js(format!("window.__lumenResolve({id}, true, {json});"));
                    });
                }
                "open:folder" => {
                    let t = args
                        .get("target")
                        .and_then(|v| v.as_str())
                        .map(str::to_string);
                    let ok = open_folder(t.as_deref());
                    d_ipc.push_js(format!("window.__lumenResolve({id}, true, {ok});"));
                }
                "action:install" => {
                    let tag = args
                        .get("tag")
                        .and_then(|v| v.as_str())
                        .unwrap_or("latest")
                        .to_string();
                    let ext_tag = args
                        .get("extTag")
                        .and_then(|v| v.as_str())
                        .map(str::to_string);
                    let with_llvm = args
                        .get("withLlvm")
                        .and_then(|v| v.as_bool())
                        .unwrap_or(false);

                    let cancel = Arc::new(AtomicBool::new(false));
                    if let Ok(mut g) = d_ipc.active_cancel.lock() {
                        *g = Some(Arc::clone(&cancel));
                    }
                    let d = d_ipc.clone();
                    thread::spawn(move || {
                        let d_prog = d.clone();
                        let tr = Arc::clone(&d.tracker);
                        let res =
                            install(&tag, ext_tag.as_deref(), with_llvm, cancel, tr, move |u| {
                                if let Ok(js) = serde_json::to_string(&u) {
                                    d_prog.push_js(format!("window.__lumenProgress({js});"));
                                }
                            });
                        if let Ok(mut g) = d.active_cancel.lock() {
                            *g = None;
                        }
                        let json = serde_json::to_string(&res).unwrap_or_else(|_| "null".into());
                        d.push_js(format!("window.__lumenResolve({id}, true, {json});"));
                    });
                }
                "action:uninstall" => {
                    let d = d_ipc.clone();
                    thread::spawn(move || {
                        let d_prog = d.clone();
                        let tr = Arc::clone(&d.tracker);
                        let res = uninstall(tr, move |u| {
                            if let Ok(js) = serde_json::to_string(&u) {
                                d_prog.push_js(format!("window.__lumenProgress({js});"));
                            }
                        });
                        let json = serde_json::to_string(&res).unwrap_or_else(|_| "null".into());
                        d.push_js(format!("window.__lumenResolve({id}, true, {json});"));
                    });
                }
                _ => {
                    d_ipc.push_js(format!(
                        "window.__lumenResolve({id}, false, \"Unknown IPC command\");"
                    ));
                }
            }
        }),
    )
    .expect("initialize Edge WebView2");

    UI_STATE.with(|st| {
        let mut b = st.borrow_mut();
        b.webview = Some(wv);
        b.dispatcher = Some(dispatcher);
    });

    unsafe {
        ShowWindow(hwnd, SW_RESTORE);
        let mut msg: MSG = std::mem::zeroed();
        while GetMessageW(&mut msg, std::ptr::null_mut(), 0, 0) > 0 {
            TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
        DeleteObject(bg_brush);
        CoUninitialize();
    }

    if let Some(h) = instance_handle {
        unsafe {
            CloseHandle(h);
        }
    }
}
}

#[cfg(windows)]
fn main() {
    win_installer::run();
}

#[cfg(not(windows))]
fn main() {
    eprintln!(
        "Lumen native WebView2 installer is Windows-only. On Linux, use the Electron AppImage/deb (`npm run dist:linux`) or `scripts/install-linux.sh`."
    );
    std::process::exit(1);
}
