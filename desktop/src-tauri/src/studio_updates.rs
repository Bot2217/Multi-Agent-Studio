use std::sync::atomic::{AtomicBool, Ordering};

use tauri::{Manager, State, WebviewWindow};
use tauri_plugin_updater::UpdaterExt;

use super::studio::{studio_window, StudioSession};

static INSTALLING: AtomicBool = AtomicBool::new(false);

struct InstallGuard;

impl Drop for InstallGuard {
    fn drop(&mut self) {
        INSTALLING.store(false, Ordering::SeqCst);
    }
}

fn authorize(window: &WebviewWindow, session: &StudioSession) -> Result<(), String> {
    if session.enabled() && studio_window(window) {
        Ok(())
    } else {
        Err("studio_disabled".into())
    }
}

#[tauri::command]
pub async fn studio_check_update(
    window: WebviewWindow,
    session: State<'_, StudioSession>,
) -> Result<Option<String>, String> {
    authorize(&window, &session)?;
    let updater = window.updater().map_err(|_| "update_check_failed")?;
    let update = updater.check().await.map_err(|_| "update_check_failed")?;
    Ok(update.map(|update| update.version))
}

#[tauri::command]
pub async fn studio_install_update(
    window: WebviewWindow,
    session: State<'_, StudioSession>,
    version: String,
) -> Result<(), String> {
    authorize(&window, &session)?;
    if INSTALLING.swap(true, Ordering::SeqCst) {
        return Err("update_busy".into());
    }
    let _guard = InstallGuard;
    let app = window.app_handle().clone();
    let update = app
        .updater()
        .map_err(|_| "update_check_failed")?
        .check()
        .await
        .map_err(|_| "update_check_failed")?
        .filter(|update| update.version == version)
        .ok_or("update_changed")?;
    // Download and verify the signature before interrupting the sidecar.
    let payload = update
        .download(|_, _| {}, || {})
        .await
        .map_err(|_| "update_download_failed")?;
    session.set_port(0);
    tauri::async_runtime::spawn_blocking(move || {
        super::kill_backend(&app);
        if update.install(payload).is_ok() {
            app.request_restart();
            Ok(())
        } else {
            std::thread::spawn(move || super::boot(app));
            Err("update_install_failed".into())
        }
    })
    .await
    .map_err(|_| "update_install_failed")?
}
