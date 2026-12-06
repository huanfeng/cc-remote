fn main() {
    tauri_plugin::Builder::new(&["status", "check", "download", "install", "authorize", "downloads", "vault_read", "vault_write", "export_host_config"])
        .android_path("android").build();
}
