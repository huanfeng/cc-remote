// The transport is shared with desktop; mobile has a single native WebView.
#[path = "../../../desktop/src-tauri/src/net.rs"]
mod net;
#[path = "../../../desktop/src-tauri/src/ws.rs"]
mod ws;
mod downloads;
/// The shared transport asks for the desktop's tabs; only `cargo test` builds this crate there.
#[cfg(desktop)]
mod tabs {
    pub fn owns(window: &str, label: &str) -> bool { label.strip_prefix("tab-").and_then(|rest| rest.strip_prefix(window)).is_some_and(|rest| rest.starts_with('-')) }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(net::Net::new())
        .manage(ws::Sockets::default())
        .manage(downloads::Downloads::default())
        .plugin(tauri_plugin_mobile::init())
        .plugin(tauri_plugin_opener::Builder::new().open_js_links_on_click(false).build())
        .invoke_handler(tauri::generate_handler![net::http_request, net::http_abort, net::http_reset, ws::ws_open, ws::ws_send, ws::ws_send_text, ws::ws_close,
            downloads::downloads_start, downloads::downloads_list, downloads::downloads_cancel, downloads::downloads_forget, downloads::downloads_open, downloads::downloads_folder])
        .setup(|app| { downloads::setup(app.handle()); Ok(()) })
        .run(tauri::generate_context!())
        .expect("CC Remote Android runtime");
}
