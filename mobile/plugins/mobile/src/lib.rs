use tauri::{plugin::{Builder, TauriPlugin}, Runtime};
#[cfg(target_os = "android")]
use tauri::Manager;

#[cfg(target_os = "android")]
struct Mobile<R: Runtime>(tauri::plugin::PluginHandle<R>);

/// Runs a command of the Android plugin (MobilePlugin.kt).
pub async fn call<R: Runtime>(app: tauri::AppHandle<R>, command: &'static str, payload: serde_json::Value) -> Result<serde_json::Value, String> {
    #[cfg(target_os = "android")]
    {
        let handle = app.state::<Mobile<R>>().0.clone();
        tauri::async_runtime::spawn_blocking(move || handle.run_mobile_plugin(command, payload).map_err(|e| e.to_string())).await.map_err(|e| e.to_string())?
    }
    #[cfg(not(target_os = "android"))]
    { let _ = (app, command, payload); Err("Android only".into()) }
}

macro_rules! command {
    ($name:ident, $native:literal) => {
        #[tauri::command]
        async fn $name<R: Runtime>(app: tauri::AppHandle<R>) -> Result<serde_json::Value, String> {
            call(app, $native, serde_json::json!({})).await
        }
    };
}
command!(status, "status");
command!(check, "check");
command!(download, "download");
command!(install, "install");
command!(authorize, "authorize");
command!(downloads, "downloads");
command!(vault_read, "vaultRead");
command!(notification_status, "notificationStatus");
command!(notification_request, "notificationRequest");
command!(notification_settings, "notificationSettings");
command!(notification_take_target, "notificationTakeTarget");

#[tauri::command]
async fn notification_show<R: Runtime>(app: tauri::AppHandle<R>, notification: serde_json::Value) -> Result<serde_json::Value, String> {
    call(app, "notificationShow", serde_json::json!({"notification": notification})).await
}

#[tauri::command]
async fn notification_dismiss<R: Runtime>(app: tauri::AppHandle<R>, host_id: String, session_id: String) -> Result<serde_json::Value, String> {
    call(app, "notificationDismiss", serde_json::json!({"hostId": host_id, "sessionId": session_id})).await
}

#[tauri::command]
async fn vault_write<R: Runtime>(app: tauri::AppHandle<R>, value: String) -> Result<serde_json::Value, String> {
    call(app, "vaultWrite", serde_json::json!({"value": value})).await
}

#[tauri::command]
async fn export_host_config<R: Runtime>(app: tauri::AppHandle<R>, value: String) -> Result<serde_json::Value, String> {
    call(app, "exportHostConfig", serde_json::json!({"value": value})).await
}

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("mobile")
        .invoke_handler(tauri::generate_handler![
            status, check, download, install, authorize, downloads, vault_read, vault_write, export_host_config,
            notification_status, notification_request, notification_settings, notification_show, notification_dismiss, notification_take_target,
        ])
        .setup(|_app, _api| {
            #[cfg(target_os = "android")]
            _app.manage(Mobile(_api.register_android_plugin("io.github.huanfeng.ccremote.mobile", "MobilePlugin")?));
            Ok(())
        }).build()
}
