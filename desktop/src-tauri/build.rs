fn main() {
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(&[
            "studio_config",
            "studio_request",
            "studio_events",
            "studio_pick_project",
            "studio_list_project",
            "studio_read_project",
            "studio_check_update",
            "studio_install_update",
        ]),
    ))
    .expect("failed to build Tauri metadata");
}
