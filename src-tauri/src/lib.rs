mod commands;
mod db;
mod models;

use std::sync::Mutex;

use db::{init_schema, AppState};
use tauri::Manager;

/// macOS: install a right-click Quick Action (Services menu) that opens the
/// selected files/folders in Tracedown. Self-contained — writes the bundled
/// Automator workflow into ~/Library/Services on first run, no external tools.
#[cfg(target_os = "macos")]
fn install_quick_action() {
    use std::path::PathBuf;

    let home = match std::env::var_os("HOME") {
        Some(h) => PathBuf::from(h),
        None => return,
    };
    let contents = home.join("Library/Services/用 Tracedown 打开.workflow/Contents");
    let info = contents.join("Info.plist");
    // Install once; never clobber a copy the user may have customized/removed-on-purpose.
    if info.exists() {
        return;
    }
    if std::fs::create_dir_all(&contents).is_err() {
        return;
    }
    let _ = std::fs::write(&info, include_str!("../quick_action/Info.plist"));
    let _ = std::fs::write(
        contents.join("document.wflow"),
        include_str!("../quick_action/document.wflow"),
    );
    // Ask the pasteboard server to register the new service immediately.
    let _ = std::process::Command::new("/System/Library/CoreServices/pbs")
        .arg("-update")
        .status();
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            // Register sqlite-vec on every connection opened from here on.
            unsafe {
                rusqlite::ffi::sqlite3_auto_extension(Some(std::mem::transmute(
                    sqlite_vec::sqlite3_vec_init as *const (),
                )));
            }

            // Database lives in the per-app data directory.
            let dir = app
                .path()
                .app_data_dir()
                .expect("failed to resolve app data dir");
            std::fs::create_dir_all(&dir).ok();
            let db_path = dir.join("tracedown.db");
            let conn = rusqlite::Connection::open(&db_path).expect("failed to open database");
            init_schema(&conn).expect("failed to initialize schema");
            app.manage(AppState {
                db: Mutex::new(conn),
            });

            // macOS: Tauri v2 ships no default menu, so clipboard shortcuts
            // (Cmd+C/V/X/A) don't work in webview inputs without one.
            #[cfg(target_os = "macos")]
            {
                use tauri::menu::{MenuBuilder, SubmenuBuilder};
                let app_menu = SubmenuBuilder::new(app, "Tracedown")
                    .about(None)
                    .separator()
                    .services()
                    .separator()
                    .hide()
                    .hide_others()
                    .show_all()
                    .separator()
                    .quit()
                    .build()?;
                let edit_menu = SubmenuBuilder::new(app, "Edit")
                    .undo()
                    .redo()
                    .separator()
                    .cut()
                    .copy()
                    .paste()
                    .select_all()
                    .build()?;
                let menu = MenuBuilder::new(app)
                    .items(&[&app_menu, &edit_menu])
                    .build()?;
                app.set_menu(menu)?;

                // Register the Finder right-click Quick Action (first run only).
                install_quick_action();
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::import_paths,
            commands::import_directory,
            commands::import_mixed,
            commands::list_all_documents,
            commands::list_documents,
            commands::get_document,
            commands::list_documents_recursive,
            commands::move_document,
            commands::rename_document,
            commands::delete_document,
            commands::open_document,
            commands::refresh_document,
            commands::read_raw,
            commands::list_versions,
            commands::get_version_content,
            commands::export_version,
            commands::list_folders,
            commands::create_folder,
            commands::set_folder_organized,
            commands::rename_folder,
            commands::delete_folder,
            commands::get_ai_settings,
            commands::save_ai_settings,
            commands::ai_list_models,
            commands::ai_test,
            commands::get_doc_tags,
            commands::analyze_document,
            commands::get_graph,
            commands::sync_terms,
            commands::pending_terms,
            commands::pending_terms_for_folder,
            commands::list_embedded_tags,
            commands::embed_terms,
            commands::search,
            commands::organize_plan,
            commands::organize_chat,
            commands::apply_organize,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|_app_handle, _event| {
            // macOS / iOS: files opened via Finder "Open With" / drag-to-dock
            // arrive here. Import them as references and notify the UI.
            #[cfg(any(target_os = "macos", target_os = "ios"))]
            if let tauri::RunEvent::Opened { urls } = _event {
                use tauri::Emitter;
                let paths: Vec<String> = urls
                    .iter()
                    .filter_map(|u| u.to_file_path().ok())
                    .map(|p| p.to_string_lossy().into_owned())
                    .collect();
                if !paths.is_empty() {
                    let state = _app_handle.state::<AppState>();
                    let imported = {
                        match state.db.lock() {
                            Ok(conn) => commands::import_paths_inner(&conn, &paths, None),
                            Err(_) => Vec::new(),
                        }
                    };
                    let _ = _app_handle.emit("files-opened", imported);
                }
            }
        });
}
