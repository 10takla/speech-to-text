#[cfg(windows)]
mod platform;

#[tauri::command]
pub async fn open_claude_webview(app: tauri::AppHandle) -> Result<(), String> {
    #[cfg(windows)]
    return tauri::async_runtime::spawn_blocking(move || platform::open(&app, true))
        .await
        .map_err(|e| e.to_string())?;
    #[cfg(not(windows))]
    {
        let _ = app;
        Err("Claude WebView доступен в Windows.".into())
    }
}

#[tauri::command]
pub async fn hide_claude_webview(app: tauri::AppHandle) -> Result<(), String> {
    #[cfg(windows)]
    return tauri::async_runtime::spawn_blocking(move || platform::hide(&app))
        .await
        .map_err(|e| e.to_string())?;
    #[cfg(not(windows))]
    {
        let _ = app;
        Ok(())
    }
}

#[tauri::command]
pub fn claude_webview_visible(app: tauri::AppHandle) -> Result<bool, String> {
    #[cfg(windows)]
    return platform::visible(&app);
    #[cfg(not(windows))]
    {
        let _ = app;
        Ok(false)
    }
}

#[tauri::command]
pub async fn prepare_claude_webview(app: tauri::AppHandle, enabled: bool) -> Result<(), String> {
    #[cfg(windows)]
    return tauri::async_runtime::spawn_blocking(move || platform::prepare(&app, enabled))
        .await
        .map_err(|e| e.to_string())?;
    #[cfg(not(windows))]
    {
        let _ = (app, enabled);
        Ok(())
    }
}

#[tauri::command]
pub async fn start_claude_webview_dictation(app: tauri::AppHandle, run_id: String) -> Result<(), String> {
    #[cfg(windows)]
    return tauri::async_runtime::spawn_blocking(move || platform::start(&app, &run_id))
        .await
        .map_err(|e| e.to_string())?;
    #[cfg(not(windows))]
    {
        let _ = (app, run_id);
        Err("Claude WebView доступен в Windows.".into())
    }
}

#[tauri::command]
pub async fn stop_claude_webview_dictation(
    app: tauri::AppHandle,
    run_id: String,
    after_stop_ms: Option<u64>,
    first_word_wait_ms: Option<u64>,
) -> Result<String, String> {
    #[cfg(windows)]
    return tauri::async_runtime::spawn_blocking(move || {
        platform::stop(
            &app,
            &run_id,
            std::time::Duration::from_millis(after_stop_ms.unwrap_or(0)),
            std::time::Duration::from_millis(first_word_wait_ms.unwrap_or(1500)),
        )
    })
    .await
    .map_err(|e| e.to_string())?;
    #[cfg(not(windows))]
    {
        let _ = (app, run_id, after_stop_ms, first_word_wait_ms);
        Err("Claude WebView доступен в Windows.".into())
    }
}

#[tauri::command]
pub async fn poll_claude_webview_dictation(
    run_id: String,
    live: Option<bool>,
    known: Option<String>,
) -> Result<ClaudeWebviewPoll, String> {
    #[cfg(windows)]
    return tauri::async_runtime::spawn_blocking(move || {
        platform::finished(&run_id, live.unwrap_or(false), known.as_deref())
    })
    .await
    .map_err(|e| e.to_string())?
    .map(|poll| ClaudeWebviewPoll {
        finished: poll.finished,
        text: poll.text,
    });
    #[cfg(not(windows))]
    {
        let _ = (run_id, live, known);
        Ok(ClaudeWebviewPoll {
            finished: false,
            text: None,
        })
    }
}

#[derive(serde::Serialize)]
pub struct ClaudeWebviewPoll {
    finished: bool,
    text: Option<String>,
}

#[tauri::command]
pub async fn cancel_claude_webview(app: tauri::AppHandle, run_id: Option<String>) -> Result<(), String> {
    #[cfg(windows)]
    return tauri::async_runtime::spawn_blocking(move || platform::cancel(&app, run_id.as_deref()))
        .await
        .map_err(|e| e.to_string())?;
    #[cfg(not(windows))]
    {
        let _ = (app, run_id);
        Ok(())
    }
}

#[tauri::command]
pub fn claude_webview_running(app: tauri::AppHandle) -> Result<bool, String> {
    #[cfg(windows)]
    return platform::running(&app);
    #[cfg(not(windows))]
    {
        let _ = app;
        Ok(false)
    }
}
