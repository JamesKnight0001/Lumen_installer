//! Minimal direct COM host over Windows Edge WebView2 (`EmbeddedBrowserWebView.dll`)
//! requiring zero external GUI or WebView crates.
use crate::backend::{local_app_data, reg_read_string, to_wide};
use std::ffi::c_void;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};
use windows_sys::core::GUID;
use windows_sys::Win32::Foundation::{E_NOINTERFACE, E_POINTER, HWND, RECT, S_OK};
use windows_sys::Win32::System::Com::CoTaskMemFree;
use windows_sys::Win32::System::LibraryLoader::{GetProcAddress, LoadLibraryW};
use windows_sys::Win32::System::Registry::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE};

const fn guid_from_u128(v: u128) -> GUID {
    GUID {
        data1: ((v >> 96) & 0xffff_ffff) as u32,
        data2: ((v >> 80) & 0xffff) as u16,
        data3: ((v >> 64) & 0xffff) as u16,
        data4: [
            ((v >> 56) & 0xff) as u8,
            ((v >> 48) & 0xff) as u8,
            ((v >> 40) & 0xff) as u8,
            ((v >> 32) & 0xff) as u8,
            ((v >> 24) & 0xff) as u8,
            ((v >> 16) & 0xff) as u8,
            ((v >> 8) & 0xff) as u8,
            (v & 0xff) as u8,
        ],
    }
}

fn guid_eq(a: &GUID, b: &GUID) -> bool {
    a.data1 == b.data1 && a.data2 == b.data2 && a.data3 == b.data3 && a.data4 == b.data4
}

const IID_IUNKNOWN: GUID = guid_from_u128(0x00000000_0000_0000_c000_000000000046);
const IID_IAGILE_OBJECT: GUID = guid_from_u128(0x94ea2b94_e9cc_49e0_c0ff_ee64ca8f5b90);
const IID_ENV_COMPLETED: GUID = guid_from_u128(0x4e8a3389_c9d8_4bd2_b6b5_124fee6cc14d);
const IID_CTRL_COMPLETED: GUID = guid_from_u128(0x6c4819f3_c9b7_4260_8127_c9f5bde7f68c);
const IID_WEB_MESSAGE: GUID = guid_from_u128(0x57213f19_00e6_49fa_8e07_898ea01ecbd2);

const WEBVIEW2_CLIENT_SUBKEYS: &[(&str, &str)] = &[
    (
        "HKEY_LOCAL_MACHINE",
        r"SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}",
    ),
    (
        "HKEY_CURRENT_USER",
        r"Software\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}",
    ),
    (
        "HKEY_LOCAL_MACHINE",
        r"SOFTWARE\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}",
    ),
];

pub fn find_embedded_webview_dll() -> Option<PathBuf> {
    let pf86 = std::env::var_os("ProgramFiles(x86)")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(r"C:\Program Files (x86)"));
    let pf = std::env::var_os("ProgramFiles")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(r"C:\Program Files"));
    let local = local_app_data();

    for (hive, sub) in WEBVIEW2_CLIENT_SUBKEYS {
        let root = if *hive == "HKEY_CURRENT_USER" {
            HKEY_CURRENT_USER
        } else {
            HKEY_LOCAL_MACHINE
        };
        if let Some(ver) = reg_read_string(root, sub, "pv") {
            if !ver.is_empty() && ver != "0.0.0.0" {
                for base in [&pf86, &pf, &local] {
                    let dll = base
                        .join("Microsoft")
                        .join("EdgeWebView")
                        .join("Application")
                        .join(&ver)
                        .join("EBWebView")
                        .join("x64")
                        .join("EmbeddedBrowserWebView.dll");
                    if dll.is_file() {
                        return Some(dll);
                    }
                }
            }
        }
    }

    for base in [&pf86, &pf, &local] {
        let app_dir = base.join("Microsoft").join("EdgeWebView").join("Application");
        if let Ok(rd) = std::fs::read_dir(app_dir) {
            for e in rd.flatten() {
                let dll = e
                    .path()
                    .join("EBWebView")
                    .join("x64")
                    .join("EmbeddedBrowserWebView.dll");
                if dll.is_file() {
                    return Some(dll);
                }
            }
        }
    }
    None
}

type CreateEnvInternalFn = unsafe extern "system" fn(
    check_running_instance: i32,
    runtime_type: i32,
    user_data_folder: *const u16,
    env_options: *mut c_void,
    handler: *mut c_void,
) -> i32;

unsafe fn vtable_entry<T: Copy>(obj: *mut c_void, slot: usize) -> T {
    let vtbl = *(obj as *const *const *const c_void);
    let ptr = *vtbl.add(slot);
    std::mem::transmute_copy(&ptr)
}

unsafe fn com_add_ref(obj: *mut c_void) {
    if obj.is_null() {
        return;
    }
    let f: unsafe extern "system" fn(*mut c_void) -> u32 = vtable_entry(obj, 1);
    f(obj);
}

unsafe fn com_release(obj: *mut c_void) {
    if obj.is_null() {
        return;
    }
    let f: unsafe extern "system" fn(*mut c_void) -> u32 = vtable_entry(obj, 2);
    f(obj);
}

pub struct WebViewInner {
    hwnd: HWND,
    controller: *mut c_void,
    webview: *mut c_void,
    html: String,
    on_message: Box<dyn Fn(String)>,
}

pub struct WebViewHost {
    state: *mut WebViewInner,
    _dll_handle: isize,
}

impl WebViewHost {
    pub fn create(
        hwnd: HWND,
        user_data_dir: &Path,
        html: String,
        on_message: Box<dyn Fn(String)>,
    ) -> Result<Self, String> {
        let dll_path = find_embedded_webview_dll()
            .ok_or_else(|| "Microsoft Edge WebView2 Runtime is not installed.".to_string())?;
        let dll_w = to_wide(&dll_path.to_string_lossy());
        let hmod = unsafe { LoadLibraryW(dll_w.as_ptr()) };
        if hmod.is_null() {
            return Err(format!("Failed to load {}", dll_path.display()));
        }
        let proc_name = b"CreateWebViewEnvironmentWithOptionsInternal\0";
        let proc_ptr = unsafe { GetProcAddress(hmod, proc_name.as_ptr()) };
        let Some(pfn) = proc_ptr else {
            return Err("Missing CreateWebViewEnvironmentWithOptionsInternal".into());
        };
        let create_env: CreateEnvInternalFn = unsafe { std::mem::transmute(pfn) };

        let state = Box::into_raw(Box::new(WebViewInner {
            hwnd,
            controller: std::ptr::null_mut(),
            webview: std::ptr::null_mut(),
            html,
            on_message,
        }));

        let env_handler = Box::into_raw(Box::new(ComHandler {
            vtbl: &ENV_HANDLER_VTBL,
            refs: AtomicU32::new(1),
            state,
        })) as *mut c_void;

        let ud_w = to_wide(&user_data_dir.to_string_lossy());
        let hr = unsafe { create_env(1, 0, ud_w.as_ptr(), std::ptr::null_mut(), env_handler) };
        unsafe {
            com_release(env_handler);
        }
        if hr < 0 {
            return Err(format!(
                "CreateWebViewEnvironmentWithOptionsInternal failed: 0x{:08X}",
                hr as u32
            ));
        }

        Ok(Self {
            state,
            _dll_handle: hmod as isize,
        })
    }

    pub fn resize(&self, rect: RECT) {
        unsafe {
            let st = &*self.state;
            if !st.controller.is_null() {
                let set_bounds: unsafe extern "system" fn(*mut c_void, RECT) -> i32 =
                    vtable_entry(st.controller, 6);
                let _ = set_bounds(st.controller, rect);
            }
        }
    }

    pub fn notify_moved(&self) {
        unsafe {
            let st = &*self.state;
            if !st.controller.is_null() {
                let notify: unsafe extern "system" fn(*mut c_void) -> i32 =
                    vtable_entry(st.controller, 23);
                let _ = notify(st.controller);
            }
        }
    }

    pub fn eval_js(&self, script: &str) {
        unsafe {
            let st = &*self.state;
            if !st.webview.is_null() {
                let w = to_wide(script);
                let exec: unsafe extern "system" fn(
                    *mut c_void,
                    *const u16,
                    *mut c_void,
                ) -> i32 = vtable_entry(st.webview, 29);
                let _ = exec(st.webview, w.as_ptr(), std::ptr::null_mut());
            }
        }
    }

    pub fn close(&self) {
        unsafe {
            let st = &mut *self.state;
            if !st.webview.is_null() {
                com_release(st.webview);
                st.webview = std::ptr::null_mut();
            }
            if !st.controller.is_null() {
                let close_fn: unsafe extern "system" fn(*mut c_void) -> i32 =
                    vtable_entry(st.controller, 24);
                let _ = close_fn(st.controller);
                com_release(st.controller);
                st.controller = std::ptr::null_mut();
            }
        }
    }
}

#[repr(C)]
struct HandlerVtbl {
    query_interface:
        unsafe extern "system" fn(*mut c_void, *const GUID, *mut *mut c_void) -> i32,
    add_ref: unsafe extern "system" fn(*mut c_void) -> u32,
    release: unsafe extern "system" fn(*mut c_void) -> u32,
    invoke: unsafe extern "system" fn(*mut c_void, usize, *mut c_void) -> i32,
}

#[repr(C)]
struct ComHandler {
    vtbl: *const HandlerVtbl,
    refs: AtomicU32,
    state: *mut WebViewInner,
}

unsafe extern "system" fn handler_qi_env(
    this: *mut c_void,
    riid: *const GUID,
    ppv: *mut *mut c_void,
) -> i32 {
    handler_qi(this, riid, ppv, &IID_ENV_COMPLETED)
}

unsafe extern "system" fn handler_qi_ctrl(
    this: *mut c_void,
    riid: *const GUID,
    ppv: *mut *mut c_void,
) -> i32 {
    handler_qi(this, riid, ppv, &IID_CTRL_COMPLETED)
}

unsafe extern "system" fn handler_qi_msg(
    this: *mut c_void,
    riid: *const GUID,
    ppv: *mut *mut c_void,
) -> i32 {
    handler_qi(this, riid, ppv, &IID_WEB_MESSAGE)
}

unsafe fn handler_qi(
    this: *mut c_void,
    riid: *const GUID,
    ppv: *mut *mut c_void,
    target: &GUID,
) -> i32 {
    if ppv.is_null() || riid.is_null() {
        return E_POINTER;
    }
    let id = &*riid;
    if guid_eq(id, target) || guid_eq(id, &IID_IUNKNOWN) || guid_eq(id, &IID_IAGILE_OBJECT) {
        handler_add_ref(this);
        *ppv = this;
        S_OK
    } else {
        *ppv = std::ptr::null_mut();
        E_NOINTERFACE
    }
}

unsafe extern "system" fn handler_add_ref(this: *mut c_void) -> u32 {
    let h = &*(this as *const ComHandler);
    h.refs.fetch_add(1, Ordering::Relaxed) + 1
}

unsafe extern "system" fn handler_release(this: *mut c_void) -> u32 {
    let h = &*(this as *const ComHandler);
    let prev = h.refs.fetch_sub(1, Ordering::Release);
    if prev == 1 {
        std::sync::atomic::fence(Ordering::Acquire);
        drop(Box::from_raw(this as *mut ComHandler));
        0
    } else {
        prev - 1
    }
}

unsafe extern "system" fn on_env_created(
    this: *mut c_void,
    hr_arg: usize,
    env: *mut c_void,
) -> i32 {
    let hr = hr_arg as i32;
    if hr < 0 || env.is_null() {
        return S_OK;
    }
    let h = &*(this as *const ComHandler);
    let st = &*h.state;
    let ctrl_handler = Box::into_raw(Box::new(ComHandler {
        vtbl: &CTRL_HANDLER_VTBL,
        refs: AtomicU32::new(1),
        state: h.state,
    })) as *mut c_void;
    let create_ctrl: unsafe extern "system" fn(*mut c_void, HWND, *mut c_void) -> i32 =
        vtable_entry(env, 3);
    let _ = create_ctrl(env, st.hwnd, ctrl_handler);
    com_release(ctrl_handler);
    S_OK
}

unsafe extern "system" fn on_ctrl_created(
    this: *mut c_void,
    hr_arg: usize,
    ctrl: *mut c_void,
) -> i32 {
    let hr = hr_arg as i32;
    if hr < 0 || ctrl.is_null() {
        return S_OK;
    }
    let h = &*(this as *const ComHandler);
    let st = &mut *h.state;
    com_add_ref(ctrl);
    st.controller = ctrl;

    let mut rc = RECT {
        left: 0,
        top: 0,
        right: 560,
        bottom: 700,
    };
    windows_sys::Win32::UI::WindowsAndMessaging::GetClientRect(st.hwnd, &mut rc);
    let set_bounds: unsafe extern "system" fn(*mut c_void, RECT) -> i32 = vtable_entry(ctrl, 6);
    let _ = set_bounds(ctrl, rc);

    let set_vis: unsafe extern "system" fn(*mut c_void, i32) -> i32 = vtable_entry(ctrl, 4);
    let _ = set_vis(ctrl, 1);

    let mut wv: *mut c_void = std::ptr::null_mut();
    let get_wv: unsafe extern "system" fn(*mut c_void, *mut *mut c_void) -> i32 =
        vtable_entry(ctrl, 25);
    if get_wv(ctrl, &mut wv) >= 0 && !wv.is_null() {
        st.webview = wv;

        let mut settings: *mut c_void = std::ptr::null_mut();
        let get_set: unsafe extern "system" fn(*mut c_void, *mut *mut c_void) -> i32 =
            vtable_entry(wv, 3);
        if get_set(wv, &mut settings) >= 0 && !settings.is_null() {
            let s_script: unsafe extern "system" fn(*mut c_void, i32) -> i32 =
                vtable_entry(settings, 4);
            let s_msg: unsafe extern "system" fn(*mut c_void, i32) -> i32 =
                vtable_entry(settings, 6);
            let s_status: unsafe extern "system" fn(*mut c_void, i32) -> i32 =
                vtable_entry(settings, 10);
            let s_ctx: unsafe extern "system" fn(*mut c_void, i32) -> i32 =
                vtable_entry(settings, 14);
            let s_zoom: unsafe extern "system" fn(*mut c_void, i32) -> i32 =
                vtable_entry(settings, 18);
            let _ = s_script(settings, 1);
            let _ = s_msg(settings, 1);
            let _ = s_status(settings, 0);
            let _ = s_ctx(settings, 0);
            let _ = s_zoom(settings, 0);
            com_release(settings);
        }

        let msg_handler = Box::into_raw(Box::new(ComHandler {
            vtbl: &MSG_HANDLER_VTBL,
            refs: AtomicU32::new(1),
            state: h.state,
        })) as *mut c_void;
        let mut token: i64 = 0;
        let add_msg: unsafe extern "system" fn(*mut c_void, *mut c_void, *mut i64) -> i32 =
            vtable_entry(wv, 34);
        let _ = add_msg(wv, msg_handler, &mut token);
        com_release(msg_handler);

        let nav: unsafe extern "system" fn(*mut c_void, *const u16) -> i32 = vtable_entry(wv, 6);
        let html_w = to_wide(&st.html);
        let _ = nav(wv, html_w.as_ptr());
    }
    S_OK
}

unsafe extern "system" fn on_web_message(
    this: *mut c_void,
    _sender: usize,
    args: *mut c_void,
) -> i32 {
    if args.is_null() {
        return S_OK;
    }
    let h = &*(this as *const ComHandler);
    let st = &*h.state;
    let mut pwstr: *mut u16 = std::ptr::null_mut();
    let get_str: unsafe extern "system" fn(*mut c_void, *mut *mut u16) -> i32 =
        vtable_entry(args, 5);
    if get_str(args, &mut pwstr) >= 0 && !pwstr.is_null() {
        let mut len = 0usize;
        while *pwstr.add(len) != 0 {
            len += 1;
        }
        let msg = String::from_utf16_lossy(std::slice::from_raw_parts(pwstr, len));
        CoTaskMemFree(pwstr as *const c_void);
        (st.on_message)(msg);
    }
    S_OK
}

static ENV_HANDLER_VTBL: HandlerVtbl = HandlerVtbl {
    query_interface: handler_qi_env,
    add_ref: handler_add_ref,
    release: handler_release,
    invoke: on_env_created,
};

static CTRL_HANDLER_VTBL: HandlerVtbl = HandlerVtbl {
    query_interface: handler_qi_ctrl,
    add_ref: handler_add_ref,
    release: handler_release,
    invoke: on_ctrl_created,
};

static MSG_HANDLER_VTBL: HandlerVtbl = HandlerVtbl {
    query_interface: handler_qi_msg,
    add_ref: handler_add_ref,
    release: handler_release,
    invoke: on_web_message,
};
