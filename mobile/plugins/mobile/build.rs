fn main() {
    tauri_plugin::Builder::new(&[
        "status", "check", "download", "install", "authorize", "downloads", "vault_read", "vault_write", "export_host_config",
        "notification_status", "notification_request", "notification_settings", "notification_show", "notification_dismiss", "notification_take_target",
        "local_network_status", "local_network_request",
    ])
        .android_path("android").build();
}
