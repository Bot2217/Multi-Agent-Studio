use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::sync::Mutex;

use cap_std::{ambient_authority, fs::Dir};
use serde::Serialize;
use tauri::{State, WebviewWindow};
use tauri_plugin_dialog::DialogExt;

const ENTRY_LIMIT: usize = 500;
const PREVIEW_LIMIT: usize = 200_000;
const SKIP: &[&str] = &[".git", ".venv", "node_modules", "__pycache__", ".env"];

#[derive(Default)]
pub struct ProjectFiles(Mutex<Option<Dir>>);

#[derive(Serialize)]
pub struct Entry {
    name: String,
    directory: bool,
}

#[derive(Serialize)]
pub struct Listing {
    entries: Vec<Entry>,
    truncated: bool,
}

#[derive(Serialize)]
pub struct Preview {
    text: String,
    truncated: bool,
}

fn allowed_name(name: &str) -> bool {
    !(cfg!(windows) && name.contains(':'))
        && !SKIP.iter().any(|value| name.eq_ignore_ascii_case(value))
        && !name.to_ascii_lowercase().starts_with(".env.")
}

fn relative_path(path: &str, allow_empty: bool) -> Result<PathBuf, String> {
    let path = Path::new(path);
    if path.as_os_str().is_empty() {
        return if allow_empty {
            Ok(PathBuf::new())
        } else {
            Err("invalid_path".into())
        };
    }
    let mut relative = PathBuf::new();
    for component in path.components() {
        match component {
            Component::Normal(name) if allowed_name(&name.to_string_lossy()) => relative.push(name),
            _ => return Err("invalid_path".into()),
        }
    }
    Ok(relative)
}

fn entries(root: &Dir, relative: &Path) -> Result<Listing, String> {
    let directory = if relative.as_os_str().is_empty() {
        root.try_clone()
    } else {
        root.open_dir(relative)
    }
    .map_err(|_| "files_unavailable")?;
    let mut result = Vec::new();
    for item in directory.entries().map_err(|_| "files_unavailable")? {
        let item = item.map_err(|_| "files_unavailable")?;
        let name = item.file_name().into_string().map_err(|_| "invalid_path")?;
        if !allowed_name(&name) {
            continue;
        }
        let kind = item.file_type().map_err(|_| "files_unavailable")?;
        if kind.is_file() || kind.is_dir() {
            result.push(Entry {
                name,
                directory: kind.is_dir(),
            });
        }
        if result.len() > ENTRY_LIMIT {
            break;
        }
    }
    let truncated = result.len() > ENTRY_LIMIT;
    result.truncate(ENTRY_LIMIT);
    result.sort_by(|left, right| {
        right
            .directory
            .cmp(&left.directory)
            .then_with(|| left.name.cmp(&right.name))
    });
    Ok(Listing {
        entries: result,
        truncated,
    })
}

fn preview(root: &Dir, relative: &Path) -> Result<Preview, String> {
    if !root
        .metadata(relative)
        .map_err(|_| "files_unavailable")?
        .is_file()
    {
        return Err("files_unavailable".into());
    }
    let canonical = root
        .canonicalize(relative)
        .map_err(|_| "files_unavailable")?;
    let canonical = relative_path(&canonical.to_string_lossy(), false)?;
    let file = root.open(canonical).map_err(|_| "files_unavailable")?;
    if !file.metadata().map_err(|_| "files_unavailable")?.is_file() {
        return Err("files_unavailable".into());
    }
    let mut bytes = Vec::new();
    file.take((PREVIEW_LIMIT + 1) as u64)
        .read_to_end(&mut bytes)
        .map_err(|_| "files_unavailable")?;
    if bytes.contains(&0) {
        return Err("binary_file".into());
    }
    let truncated = bytes.len() > PREVIEW_LIMIT;
    bytes.truncate(PREVIEW_LIMIT);
    let text = match String::from_utf8(bytes) {
        Ok(text) => text,
        Err(error) if truncated && error.utf8_error().error_len().is_none() => {
            let end = error.utf8_error().valid_up_to();
            String::from_utf8_lossy(&error.as_bytes()[..end]).into_owned()
        }
        Err(_) => return Err("binary_file".into()),
    };
    Ok(Preview { text, truncated })
}

impl ProjectFiles {
    fn root(&self) -> Result<Dir, String> {
        self.0
            .lock()
            .map_err(|_| "files_unavailable")?
            .as_ref()
            .ok_or("no_project")?
            .try_clone()
            .map_err(|_| "files_unavailable".into())
    }
}

fn ensure_enabled(
    window: &WebviewWindow,
    session: &super::studio::StudioSession,
) -> Result<(), String> {
    if session.enabled() && super::studio::studio_window(window) {
        Ok(())
    } else {
        Err("studio_disabled".into())
    }
}

#[tauri::command]
pub async fn studio_pick_project(
    window: WebviewWindow,
    session: State<'_, super::studio::StudioSession>,
    files: State<'_, ProjectFiles>,
) -> Result<Option<String>, String> {
    ensure_enabled(&window, &session)?;
    let picked =
        tauri::async_runtime::spawn_blocking(move || window.dialog().file().blocking_pick_folder())
            .await
            .map_err(|_| "files_unavailable")?;
    let Some(picked) = picked else {
        return Ok(None);
    };
    let path = picked.into_path().map_err(|_| "invalid_path")?;
    let dir = Dir::open_ambient_dir(&path, ambient_authority()).map_err(|_| "files_unavailable")?;
    *files.0.lock().map_err(|_| "files_unavailable")? = Some(dir);
    Ok(Some(path.to_string_lossy().into_owned()))
}

#[tauri::command]
pub async fn studio_list_project(
    window: WebviewWindow,
    session: State<'_, super::studio::StudioSession>,
    files: State<'_, ProjectFiles>,
    path: String,
) -> Result<Listing, String> {
    ensure_enabled(&window, &session)?;
    let root = files.root()?;
    let relative = relative_path(&path, true)?;
    tauri::async_runtime::spawn_blocking(move || entries(&root, &relative))
        .await
        .map_err(|_| "files_unavailable")?
}

#[tauri::command]
pub async fn studio_read_project(
    window: WebviewWindow,
    session: State<'_, super::studio::StudioSession>,
    files: State<'_, ProjectFiles>,
    path: String,
) -> Result<Preview, String> {
    ensure_enabled(&window, &session)?;
    let root = files.root()?;
    let relative = relative_path(&path, false)?;
    tauri::async_runtime::spawn_blocking(move || preview(&root, &relative))
        .await
        .map_err(|_| "files_unavailable")?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn listing_and_preview_are_bounded_and_hide_secrets() {
        let temp = tempfile::tempdir().unwrap();
        fs::write(temp.path().join(".env"), "token=test").unwrap();
        fs::write(temp.path().join("large.txt"), "ё".repeat(PREVIEW_LIMIT)).unwrap();
        fs::write(temp.path().join("binary.dat"), [0, 1, 2]).unwrap();
        let root = Dir::open_ambient_dir(temp.path(), ambient_authority()).unwrap();
        let listing = entries(&root, Path::new("")).unwrap();
        assert!(listing.entries.iter().all(|entry| entry.name != ".env"));
        let shown = preview(&root, Path::new("large.txt")).unwrap();
        assert!(shown.truncated);
        assert_eq!(shown.text.len(), PREVIEW_LIMIT);
        assert!(preview(&root, Path::new("binary.dat")).is_err());
        for path in ["../file", "/tmp/test", ".env.local"] {
            assert!(relative_path(path, false).is_err());
        }
    }

    #[cfg(unix)]
    #[test]
    fn project_read_cannot_follow_links_outside_picked_root() {
        let temp = tempfile::tempdir().unwrap();
        fs::create_dir(temp.path().join("project")).unwrap();
        fs::write(temp.path().join("outside.txt"), "outside").unwrap();
        std::os::unix::fs::symlink("../outside.txt", temp.path().join("project/link.txt")).unwrap();
        let dir = Dir::open_ambient_dir(temp.path().join("project"), ambient_authority()).unwrap();
        assert!(entries(&dir, Path::new("")).unwrap().entries.is_empty());
        assert!(preview(&dir, Path::new("link.txt")).is_err());
    }
}
