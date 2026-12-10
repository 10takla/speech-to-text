use std::{
    path::PathBuf,
    sync::{atomic::{AtomicU64, Ordering}, Condvar, Mutex},
    thread::sleep,
    time::{Duration, Instant},
};
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder};
use webview2_com::{
    Microsoft::Web::WebView2::Win32::*, PermissionRequestedEventHandler,
    WebMessageReceivedEventHandler, take_pwstr,
};
use windows::core::PWSTR;
use windows_sys::Win32::{Foundation::*, System::Diagnostics::ToolHelp::*, UI::WindowsAndMessaging::*};

const LABEL: &str = "claude-webview";
const CLAUDE_URL: &str = "https://claude.ai/new";
const INIT_SCRIPT: &str = include_str!("init.js");
const BROWSER_ARGS: &str = "--mute-audio --disable-background-timer-throttling --disable-backgrounding-occluded-windows --disable-renderer-backgrounding --disable-background-media-suspend --disable-ipc-flooding-protection --disable-hang-monitor --disable-features=UseEcoQoSForBackgroundProcess,CalculateNativeWinOcclusion,IntensiveWakeUpThrottling,PageFreeze";
const OFF_SCREEN_POS: i32 = -24000;
const CANCELLED: &str = "Диктовка отменена";

#[derive(Default)]
struct BridgeState {
    last_ready: Option<Instant>,
    started: bool,
    live_text: String,
    final_text: Option<String>,
    error: Option<String>,
}

impl BridgeState {
    fn is_ready(&self) -> bool {
        self.last_ready.is_some_and(|t| t.elapsed() < Duration::from_secs(15))
    }
}

struct Session {
    hwnd: isize,
    browser_pid: u32,
    hidden: bool,
    saved_rect: Option<(i32, i32, i32, i32)>,
    owner: Option<String>,
}

static BRIDGE: Mutex<Option<BridgeState>> = Mutex::new(None);
static BRIDGE_WAKE: Condvar = Condvar::new();
static SESSION: Mutex<Option<Session>> = Mutex::new(None);
static CANCELLED_RUNS: Mutex<Vec<String>> = Mutex::new(Vec::new());
static CANCEL_ALL: AtomicU64 = AtomicU64::new(0);

fn is_claude_origin(url: &str) -> bool {
    url.starts_with("https://claude.ai/") || url == "https://claude.ai"
}

fn handle_web_message(raw: &str) {
    let Ok(json) = serde_json::from_str::<serde_json::Value>(raw) else { return };
    if json.get("__stt").and_then(|v| v.as_bool()) != Some(true) {
        return;
    }
    let event = json.get("event").and_then(|v| v.as_str()).unwrap_or("");
    if event != "debug" && event != "error" && event != "ready" {
        log::info!("Claude WebView bridge event: {event}");
    }
    if let Ok(mut guard) = BRIDGE.lock() {
        let state = guard.get_or_insert_with(BridgeState::default);
        match event {
            "ready" => state.last_ready = Some(Instant::now()),
            "started" => state.started = true,
            "live" => {
                if let Some(text) = json.get("text").and_then(|v| v.as_str()) {
                    state.live_text = text.to_owned();
                }
            }
            "stopped" => {
                let text = json.get("text").and_then(|v| v.as_str()).unwrap_or("").to_owned();
                state.final_text = Some(text);
            }
            "debug" => {
                if let Some(msg) = json.get("message").and_then(|v| v.as_str()) {
                    log::info!("Claude WebView debug: {msg}");
                }
            }
            "error" => {
                let err = json
                    .get("error")
                    .and_then(|v| v.as_str())
                    .unwrap_or("Ошибка Claude WebView")
                    .to_owned();
                log::warn!("Claude WebView bridge error: {err}");
                state.error = Some(err);
            }
            _ => {}
        }
        BRIDGE_WAKE.notify_all();
    }
}

fn forget_cancel(run_id: &str) {
    if let Ok(mut runs) = CANCELLED_RUNS.lock() {
        runs.retain(|id| id != run_id);
    }
}

fn clear_owner(run_id: &str) {
    if let Ok(mut slot) = SESSION.lock() {
        if let Some(s) = slot.as_mut() {
            if s.owner.as_deref() == Some(run_id) {
                s.owner = None;
            }
        }
    }
}

fn send_cmd(app: &AppHandle, cmd: &str) -> Result<(), String> {
    let win = app
        .get_webview_window(LABEL)
        .ok_or_else(|| "Окно Claude WebView не запущено".to_string())?;
    let cmd_json = serde_json::to_string(cmd).map_err(|e| e.to_string())?;
    win.eval(format!("window.__sttCmd && window.__sttCmd({cmd_json})"))
        .map_err(|e| e.to_string())
}

fn ping_page(app: &AppHandle) {
    if let Some(win) = app.get_webview_window(LABEL) {
        let _ = win.eval("window.__sttPing && window.__sttPing()");
    }
}

fn process_family(parent: u32) -> Vec<u32> {
    if parent == 0 {
        return Vec::new();
    }
    unsafe {
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snapshot == INVALID_HANDLE_VALUE {
            return vec![parent];
        }
        let mut entry: PROCESSENTRY32W = std::mem::zeroed();
        entry.dwSize = std::mem::size_of_val(&entry) as u32;
        let mut ok = Process32FirstW(snapshot, &mut entry);
        let mut entries = Vec::new();
        while ok != 0 {
            entries.push((entry.th32ProcessID, entry.th32ParentProcessID));
            ok = Process32NextW(snapshot, &mut entry);
        }
        CloseHandle(snapshot);
        let mut family = vec![parent];
        loop {
            let previous = family.len();
            for (pid, owner) in &entries {
                if family.contains(owner) && !family.contains(pid) {
                    family.push(*pid);
                }
            }
            if previous == family.len() {
                break;
            }
        }
        family
    }
}

fn has_active_capture_session(
    enumerator: &windows::Win32::Media::Audio::IMMDeviceEnumerator,
    pids: &[u32],
) -> windows::core::Result<bool> {
    use windows::{core::Interface, Win32::Media::Audio::*, Win32::System::Com::CLSCTX_ALL};
    unsafe {
        let devices = enumerator.EnumAudioEndpoints(eCapture, DEVICE_STATE_ACTIVE)?;
        for index in 0..devices.GetCount()? {
            let device = devices.Item(index)?;
            let manager: IAudioSessionManager2 = device.Activate(CLSCTX_ALL, None)?;
            let sessions = manager.GetSessionEnumerator()?;
            for session_index in 0..sessions.GetCount()? {
                let control = sessions.GetSession(session_index)?;
                let control2: IAudioSessionControl2 = control.cast()?;
                if pids.contains(&control2.GetProcessId()?) && control.GetState()? == AudioSessionStateActive {
                    return Ok(true);
                }
            }
        }
        Ok(false)
    }
}

fn wait_for_microphone_active(
    browser_pid: u32,
    timeout: Duration,
    cancelled: &dyn Fn() -> bool,
) -> Result<bool, String> {
    use std::sync::{atomic::AtomicBool, mpsc, Arc};
    use windows::Win32::Media::Audio::{IMMDeviceEnumerator, MMDeviceEnumerator};
    use windows::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_ALL, COINIT_MULTITHREADED};

    if browser_pid == 0 {
        return Ok(false);
    }

    let stop = Arc::new(AtomicBool::new(false));
    let stop_worker = Arc::clone(&stop);
    let (tx, rx) = mpsc::sync_channel::<bool>(1);

    std::thread::spawn(move || {
        unsafe {
            if CoInitializeEx(None, COINIT_MULTITHREADED).is_err() {
                let _ = tx.send(false);
                return;
            }
            let enumerator: windows::core::Result<IMMDeviceEnumerator> =
                CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL);
            if let Ok(enumerator) = enumerator {
                let mut family = process_family(browser_pid);
                let mut last_family_refresh = Instant::now();
                while !stop_worker.load(Ordering::Relaxed) {
                    if last_family_refresh.elapsed() >= Duration::from_millis(200) {
                        family = process_family(browser_pid);
                        last_family_refresh = Instant::now();
                    }
                    if matches!(has_active_capture_session(&enumerator, &family), Ok(true)) {
                        let _ = tx.send(true);
                        CoUninitialize();
                        return;
                    }
                    sleep(Duration::from_millis(15));
                }
            }
            CoUninitialize();
            let _ = tx.send(false);
        }
    });

    let deadline = Instant::now() + timeout;
    loop {
        if cancelled() {
            stop.store(true, Ordering::Relaxed);
            return Err(CANCELLED.into());
        }
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            stop.store(true, Ordering::Relaxed);
            return Ok(false);
        }
        match rx.recv_timeout(left.min(Duration::from_millis(25))) {
            Ok(active) => {
                stop.store(true, Ordering::Relaxed);
                return Ok(active);
            }
            Err(mpsc::RecvTimeoutError::Timeout) => continue,
            Err(mpsc::RecvTimeoutError::Disconnected) => return Ok(false),
        }
    }
}

/// Moves the WebView2 window off-screen as a tool window while keeping WS_VISIBLE set
/// so Chromium does not treat WebContents as hidden and throttle JS timers/WS.
fn park_window_hidden(hwnd: isize) -> Option<(i32, i32, i32, i32)> {
    let hwnd = hwnd as HWND;
    if hwnd.is_null() || unsafe { IsWindow(hwnd) == 0 } {
        return None;
    }
    unsafe {
        let previous = GetForegroundWindow();
        let mut rect: RECT = std::mem::zeroed();
        let saved = if GetWindowRect(hwnd, &mut rect) != 0 {
            let w = rect.right - rect.left;
            let h = rect.bottom - rect.top;
            (rect.left > -10_000 && rect.top > -10_000 && w >= 400 && h >= 300)
                .then_some((rect.left, rect.top, w, h))
        } else {
            None
        };
        if IsZoomed(hwnd) != 0 || IsIconic(hwnd) != 0 {
            ShowWindow(hwnd, SW_SHOWNOACTIVATE);
        }
        ShowWindow(hwnd, SW_HIDE);
        let ex = GetWindowLongW(hwnd, GWL_EXSTYLE) as u32;
        let next_ex = (ex & !WS_EX_APPWINDOW) | WS_EX_TOOLWINDOW;
        SetWindowLongW(hwnd, GWL_EXSTYLE, next_ex as i32);
        SetWindowPos(
            hwnd,
            std::ptr::null_mut(),
            OFF_SCREEN_POS,
            OFF_SCREEN_POS,
            0,
            0,
            SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED,
        );
        ShowWindow(hwnd, SW_SHOWNOACTIVATE);
        if !previous.is_null() && previous != hwnd && IsWindow(previous) != 0 && GetForegroundWindow() != previous {
            SetForegroundWindow(previous);
        }
        saved
    }
}

fn show_window_onscreen(hwnd: isize, saved_rect: Option<(i32, i32, i32, i32)>) {
    let hwnd = hwnd as HWND;
    if hwnd.is_null() || unsafe { IsWindow(hwnd) == 0 } {
        return;
    }
    let (x, y, w, h) = saved_rect.unwrap_or((120, 100, 1100, 760));
    unsafe {
        ShowWindow(hwnd, SW_HIDE);
        let ex = GetWindowLongW(hwnd, GWL_EXSTYLE) as u32;
        let next_ex = (ex & !WS_EX_TOOLWINDOW) | WS_EX_APPWINDOW;
        SetWindowLongW(hwnd, GWL_EXSTYLE, next_ex as i32);
        SetWindowPos(
            hwnd,
            std::ptr::null_mut(),
            x,
            y,
            w,
            h,
            SWP_NOZORDER | SWP_FRAMECHANGED,
        );
        ShowWindow(hwnd, SW_RESTORE);
        SetForegroundWindow(hwnd);
    }
}

fn data_dir() -> Result<PathBuf, String> {
    let local = std::env::var_os("LOCALAPPDATA").ok_or("Не найден LOCALAPPDATA")?;
    let dir = PathBuf::from(local).join("speech-to-text").join("claude-webview");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

fn ensure(app: &AppHandle, visible: bool) -> Result<(), String> {
    let mut slot = SESSION.lock().map_err(|e| e.to_string())?;
    let alive = app.get_webview_window(LABEL).is_some()
        && slot.as_ref().is_some_and(|s| s.hwnd != 0 && unsafe { IsWindow(s.hwnd as HWND) != 0 });

    if !alive {
        if let Some(old) = app.get_webview_window(LABEL) {
            let _ = old.destroy();
        }
        *slot = None;
        if let Ok(mut guard) = BRIDGE.lock() {
            if let Some(state) = guard.as_mut() {
                state.last_ready = None;
            }
        }

        let dir = data_dir()?;
        let url: tauri::Url = CLAUDE_URL.parse().map_err(|e| format!("Invalid URL: {e}"))?;
        log::info!("Claude WebView creating window (data_dir={}, visible={visible})", dir.display());

        let win = WebviewWindowBuilder::new(app, LABEL, WebviewUrl::External(url))
            .title("Claude Chat")
            .inner_size(1100.0, 760.0)
            .data_directory(dir)
            .additional_browser_args(BROWSER_ARGS)
            .initialization_script(INIT_SCRIPT)
            .on_new_window(|url, _features| {
                log::info!("Claude WebView new window: {url}");
                tauri::webview::NewWindowResponse::Allow
            })
            .visible(visible)
            .build()
            .map_err(|e| format!("Не удалось создать окно Claude WebView: {e}"))?;

        let hwnd = win.hwnd().map_err(|e| e.to_string())?.0 as isize;

        let win_clone = win.clone();
        win.on_window_event(move |event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                if let Ok(h) = win_clone.hwnd() {
                    if let Ok(mut s_guard) = SESSION.lock() {
                        if let Some(s) = s_guard.as_mut() {
                            if !s.hidden {
                                if let Some(rect) = park_window_hidden(h.0 as isize) {
                                    s.saved_rect = Some(rect);
                                }
                                s.hidden = true;
                            }
                        }
                    }
                }
            }
        });

        let (tx, rx) = std::sync::mpsc::sync_channel::<Result<u32, String>>(1);
        win.with_webview(move |platform_webview| {
            let res = (|| -> Result<u32, String> {
                unsafe {
                    let core = platform_webview
                        .controller()
                        .CoreWebView2()
                        .map_err(|e| format!("CoreWebView2: {e}"))?;

                    let mut browser_pid = 0u32;
                    let _ = core.BrowserProcessId(&mut browser_pid);

                    let mut perm_token = 0i64;
                    core.add_PermissionRequested(
                        &PermissionRequestedEventHandler::create(Box::new(|_, args| {
                            let Some(args) = args else { return Ok(()) };
                            let mut kind = COREWEBVIEW2_PERMISSION_KIND::default();
                            args.PermissionKind(&mut kind)?;
                            if kind == COREWEBVIEW2_PERMISSION_KIND_MICROPHONE {
                                let mut uri = PWSTR::null();
                                if args.Uri(&mut uri).is_ok() {
                                    let uri_str = take_pwstr(uri);
                                    if is_claude_origin(&uri_str) {
                                        args.SetState(COREWEBVIEW2_PERMISSION_STATE_ALLOW)?;
                                    }
                                }
                            }
                            Ok(())
                        })),
                        &mut perm_token,
                    )
                    .map_err(|e| format!("add_PermissionRequested: {e}"))?;

                    let mut msg_token = 0i64;
                    core.add_WebMessageReceived(
                        &WebMessageReceivedEventHandler::create(Box::new(|_, args| {
                            let Some(args) = args else { return Ok(()) };
                            let mut source = PWSTR::null();
                            if args.Source(&mut source).is_err() {
                                return Ok(());
                            }
                            let source_str = take_pwstr(source);
                            if !is_claude_origin(&source_str) {
                                return Ok(());
                            }
                            let mut msg = PWSTR::null();
                            if args.TryGetWebMessageAsString(&mut msg).is_err() {
                                return Ok(());
                            }
                            let msg_str = take_pwstr(msg);
                            handle_web_message(&msg_str);
                            Ok(())
                        })),
                        &mut msg_token,
                    )
                    .map_err(|e| format!("add_WebMessageReceived: {e}"))?;

                    Ok(browser_pid)
                }
            })();
            let _ = tx.send(res);
        })
        .map_err(|e| format!("with_webview: {e}"))?;

        let browser_pid = rx
            .recv_timeout(Duration::from_secs(5))
            .map_err(|_| "Таймаут инициализации Claude WebView".to_string())??;

        let saved_rect = if !visible && hwnd != 0 {
            park_window_hidden(hwnd)
        } else {
            None
        };

        log::info!("Claude WebView started (browser_pid={browser_pid}, hwnd={hwnd}, hidden={})", !visible);
        *slot = Some(Session {
            hwnd,
            browser_pid,
            hidden: !visible,
            saved_rect,
            owner: None,
        });
    }

    if visible {
        if let Some(s) = slot.as_mut() {
            if s.hwnd != 0 {
                if s.hidden {
                    show_window_onscreen(s.hwnd, s.saved_rect);
                    s.hidden = false;
                } else {
                    unsafe {
                        ShowWindow(s.hwnd as HWND, SW_RESTORE);
                        SetForegroundWindow(s.hwnd as HWND);
                    }
                }
            }
        }
    }
    Ok(())
}

pub fn open(app: &AppHandle, visible: bool) -> Result<(), String> {
    ensure(app, visible)
}

pub fn hide(app: &AppHandle) -> Result<(), String> {
    let mut slot = SESSION.lock().map_err(|e| e.to_string())?;
    if let Some(s) = slot.as_mut() {
        if (s.hwnd == 0 || unsafe { IsWindow(s.hwnd as HWND) == 0 })
            && let Some(win) = app.get_webview_window(LABEL)
            && let Ok(h) = win.hwnd()
        {
            s.hwnd = h.0 as isize;
        }
        if s.hwnd != 0 && unsafe { IsWindow(s.hwnd as HWND) != 0 } && !s.hidden {
            if let Some(rect) = park_window_hidden(s.hwnd) {
                s.saved_rect = Some(rect);
            }
            s.hidden = true;
        }
    }
    Ok(())
}

pub fn visible(app: &AppHandle) -> Result<bool, String> {
    let slot = SESSION.lock().map_err(|e| e.to_string())?;
    Ok(app.get_webview_window(LABEL).is_some()
        && slot.as_ref().is_some_and(|s| {
            !s.hidden
                && s.hwnd != 0
                && unsafe { IsWindow(s.hwnd as HWND) != 0 && IsWindowVisible(s.hwnd as HWND) != 0 }
        }))
}

pub fn prepare(app: &AppHandle, enabled: bool) -> Result<(), String> {
    if enabled {
        return ensure(app, false);
    }
    let mut slot = SESSION.lock().map_err(|e| e.to_string())?;
    *slot = None;
    if let Some(win) = app.get_webview_window(LABEL) {
        log::info!("Claude WebView: closing background window");
        let _ = win.destroy();
    }
    Ok(())
}

pub fn running(app: &AppHandle) -> Result<bool, String> {
    let slot = SESSION.lock().map_err(|e| e.to_string())?;
    Ok(app.get_webview_window(LABEL).is_some()
        && slot.as_ref().is_some_and(|s| s.hwnd != 0 && unsafe { IsWindow(s.hwnd as HWND) != 0 }))
}

pub struct Poll {
    pub finished: bool,
    pub text: Option<String>,
}

pub fn start(app: &AppHandle, run_id: &str) -> Result<(), String> {
    forget_cancel(run_id);
    let epoch = CANCEL_ALL.load(Ordering::SeqCst);
    let cancelled = || {
        CANCEL_ALL.load(Ordering::SeqCst) != epoch
            || CANCELLED_RUNS
                .lock()
                .map(|runs| runs.iter().any(|id| id == run_id))
                .unwrap_or(false)
    };
    let result = start_dictation(app, run_id, &cancelled);
    forget_cancel(run_id);
    result
}

fn start_dictation(app: &AppHandle, run_id: &str, cancelled: &dyn Fn() -> bool) -> Result<(), String> {
    let begun = Instant::now();
    ensure(app, false)?;
    if cancelled() {
        return Err(CANCELLED.into());
    }
    let browser_pid = {
        let mut slot = SESSION.lock().map_err(|e| e.to_string())?;
        let s = slot.as_mut().ok_or("Сеанс Claude WebView не запущен")?;
        s.owner = Some(run_id.to_owned());
        s.browser_pid
    };
    {
        let mut guard = BRIDGE.lock().map_err(|e| e.to_string())?;
        let state = guard.get_or_insert_with(BridgeState::default);
        state.started = false;
        state.live_text.clear();
        state.final_text = None;
        state.error = None;
    }

    let already_ready = BRIDGE
        .lock()
        .map_err(|e| e.to_string())?
        .as_ref()
        .is_some_and(|s| s.is_ready());
    if !already_ready {
        ping_page(app);
        log::info!("Claude WebView start(run_id={run_id}): waiting for bridge ready");
        let deadline = Instant::now() + Duration::from_secs(10);
        let mut guard = BRIDGE.lock().map_err(|e| e.to_string())?;
        while !guard.as_ref().is_some_and(|s| s.is_ready()) {
            if cancelled() {
                drop(guard);
                clear_owner(run_id);
                return Err(CANCELLED.into());
            }
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                drop(guard);
                log::warn!("Claude WebView start timeout: page script not ready after 10s");
                clear_owner(run_id);
                return Err("Страница Claude WebView не ответила. Откройте Claude WebView и проверьте вход в аккаунт.".into());
            }
            guard = BRIDGE_WAKE
                .wait_timeout(guard, left.min(Duration::from_millis(100)))
                .map_err(|e| e.to_string())?
                .0;
        }
    }

    log::info!("Claude WebView start(run_id={run_id}): bridge ready, sending start command");
    if cancelled() {
        clear_owner(run_id);
        return Err(CANCELLED.into());
    }
    if let Err(err) = send_cmd(app, "start") {
        clear_owner(run_id);
        return Err(err);
    }

    let start_deadline = Instant::now() + Duration::from_secs(6);
    {
        let mut guard = BRIDGE.lock().map_err(|e| e.to_string())?;
        loop {
            if cancelled() {
                drop(guard);
                clear_owner(run_id);
                let _ = send_cmd(app, "cancel");
                return Err(CANCELLED.into());
            }
            if let Some(state) = guard.as_ref() {
                if let Some(err) = &state.error {
                    let msg = err.clone();
                    drop(guard);
                    clear_owner(run_id);
                    return Err(msg);
                }
                if state.started {
                    break;
                }
            }
            let left = start_deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                drop(guard);
                log::warn!("Claude WebView start timeout: dictation UI did not start within 6s");
                clear_owner(run_id);
                return Err("Claude WebView не запустил голосовой ввод.".into());
            }
            guard = BRIDGE_WAKE
                .wait_timeout(guard, left.min(Duration::from_millis(100)))
                .map_err(|e| e.to_string())?
                .0;
        }
    }

    let ui_ready_ms = begun.elapsed().as_millis();
    match wait_for_microphone_active(browser_pid, Duration::from_secs(4), cancelled) {
        Ok(true) => {
            log::info!(
                "Claude WebView recording started: UI ready in {ui_ready_ms} ms, mic active at {} ms",
                begun.elapsed().as_millis()
            );
            return Ok(());
        }
        Ok(false) => {
            log::warn!(
                "Claude WebView: UI started in {ui_ready_ms} ms, but WebView2 audio capture session was not observed within 4 s; continuing"
            );
            return Ok(());
        }
        Err(err) => {
            clear_owner(run_id);
            let _ = send_cmd(app, "cancel");
            return Err(err);
        }
    }
}

pub fn finished(run_id: &str, live: bool, known: Option<&str>) -> Result<Poll, String> {
    {
        let slot = SESSION.lock().map_err(|e| e.to_string())?;
        if slot.as_ref().and_then(|s| s.owner.as_deref()) != Some(run_id) {
            return Err(CANCELLED.into());
        }
    }
    let deadline = Instant::now() + Duration::from_millis(500);
    let mut guard = BRIDGE.lock().map_err(|e| e.to_string())?;
    loop {
        if let Some(state) = guard.as_ref() {
            if let Some(err) = &state.error {
                return Err(err.clone());
            }
            if state.final_text.is_some() {
                return Ok(Poll {
                    finished: true,
                    text: None,
                });
            }
            if live && !state.live_text.is_empty() && Some(state.live_text.as_str()) != known {
                return Ok(Poll {
                    finished: false,
                    text: Some(state.live_text.clone()),
                });
            }
        }
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return Ok(Poll {
                finished: false,
                text: None,
            });
        }
        guard = BRIDGE_WAKE.wait_timeout(guard, left).map_err(|e| e.to_string())?.0;
    }
}

pub fn stop(app: &AppHandle, run_id: &str, tail: Duration, _first_word: Duration) -> Result<String, String> {
    if !tail.is_zero() {
        sleep(tail);
    }
    {
        let slot = SESSION.lock().map_err(|e| e.to_string())?;
        if slot.as_ref().and_then(|s| s.owner.as_deref()) != Some(run_id) {
            return Err(CANCELLED.into());
        }
    }
    {
        let mut guard = BRIDGE.lock().map_err(|e| e.to_string())?;
        let state = guard.get_or_insert_with(BridgeState::default);
        state.final_text = None;
        state.error = None;
    }
    if let Err(err) = send_cmd(app, "stop") {
        clear_owner(run_id);
        return Err(err);
    }
    let deadline = Instant::now() + Duration::from_secs(15);
    let mut guard = BRIDGE.lock().map_err(|e| e.to_string())?;
    loop {
        if let Some(state) = guard.as_mut() {
            if let Some(err) = state.error.take() {
                clear_owner(run_id);
                return Err(err);
            }
            if let Some(text) = state.final_text.take() {
                clear_owner(run_id);
                if text.trim().is_empty() {
                    return Err("Речь не распознана.".into());
                }
                return Ok(text.trim().to_owned());
            }
        }
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            clear_owner(run_id);
            return Err("Claude WebView не вернул текст за 15 с.".into());
        }
        guard = BRIDGE_WAKE.wait_timeout(guard, left).map_err(|e| e.to_string())?.0;
    }
}

pub fn cancel(app: &AppHandle, run_id: Option<&str>) -> Result<(), String> {
    match run_id {
        Some(run_id) => {
            if let Ok(mut runs) = CANCELLED_RUNS.lock() {
                runs.push(run_id.to_owned());
            }
        }
        None => {
            CANCEL_ALL.fetch_add(1, Ordering::SeqCst);
        }
    }
    BRIDGE_WAKE.notify_all();
    let mut slot = SESSION.lock().map_err(|e| e.to_string())?;
    if let Some(s) = slot.as_mut() {
        if run_id.is_none() || s.owner.as_deref() == run_id {
            s.owner = None;
            drop(slot);
            let _ = send_cmd(app, "cancel");
        }
    }
    Ok(())
}
