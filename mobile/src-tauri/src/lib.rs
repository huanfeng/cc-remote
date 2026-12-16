// The transport is shared with desktop; mobile has a single native WebView.
#[path = "../../../desktop/src-tauri/src/net.rs"]
mod net;
#[path = "../../../desktop/src-tauri/src/ws.rs"]
mod ws;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(net::Net::new())
        .manage(ws::Sockets::default())
        .plugin(tauri_plugin_mobile::init())
        .plugin(tauri_plugin_opener::Builder::new().open_js_links_on_click(false).build())
        .invoke_handler(tauri::generate_handler![net::http_request, net::http_abort, net::http_reset, ws::ws_open, ws::ws_send, ws::ws_send_text, ws::ws_close])
        .run(tauri::generate_context!())
        .expect("CC Remote Android runtime");
}
