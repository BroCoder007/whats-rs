use super::{AppDirs, Command, Event, Worker, background, gettext, plain_metadata};
use std::fs::{self, File};
use std::io::{self, ErrorKind};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

static SAVE_DIR: Mutex<Option<PathBuf>> = Mutex::new(None);

pub(super) fn command(w: &Worker<'_>, cmd: Command) -> crate::archive::Result<Option<Command>> {
    match cmd {
        Command::SaveAttachmentAs { source, name } => background(w, move |locale| {
            let name = attachment_name(&name);
            let target =
                save_dialog(rfd::FileDialog::new().set_title(gettext(locale, "Save attachment")))
                    .set_file_name(&name)
                    .save_file()?;
            if let Some(parent) = target.parent() {
                remember_folder(parent);
            }
            Some(match save_as(&source, &target, &name) {
                Ok(saved) => Event::Info(
                    gettext(locale, "Saved {}").replacen(
                        "{}",
                        &saved
                            .file_name()
                            .map_or_else(|| name.into(), |name| name.to_string_lossy()),
                        1,
                    ),
                ),
                Err(error) => Event::Error(
                    gettext(locale, "Could not save the attachment: {error}")
                        .replace("{error}", &error.to_string()),
                ),
            })
        }),
        Command::SaveAttachments { files } => background(w, move |locale| {
            let folder =
                save_dialog(rfd::FileDialog::new().set_title(gettext(locale, "Save album")))
                    .pick_folder()?;
            remember_folder(&folder);
            let mut saved = 0;
            let mut failed = Vec::new();
            for (source, name) in files {
                let name = attachment_name(&name);
                match save_album_copy(&source, &folder, &name) {
                    Ok(_) => saved += 1,
                    Err(error) => failed.push(format!("{name}: {error}")),
                }
            }
            Some(if failed.is_empty() {
                Event::Info(
                    gettext(locale, "Saved {saved} album attachments")
                        .replace("{saved}", &saved.to_string()),
                )
            } else {
                Event::Error(crate::a11y::fill(
                    &gettext(
                        locale,
                        "{saved} saved; {failed} could not be saved: {names}",
                    ),
                    &[
                        ("saved", &saved.to_string()),
                        ("failed", &failed.len().to_string()),
                        ("names", &failed.join("; ")),
                    ],
                ))
            })
        }),
        Command::AttachmentMissing {
            chat,
            message,
            card,
            path,
        } => {
            if let Some(row) = w.archive.message(&chat, &message)?
                && row.content.place_of_file(&path) == Some(card)
            {
                forget_missing(w, &chat, &message, card, &path)?;
            }
        }
        Command::ShowFileInFolder {
            chat,
            message,
            path,
        } => {
            let place = w
                .archive
                .message(&chat, &message)?
                .and_then(|row| row.content.place_of_file(&path));
            match place {
                Some(card) if forget_missing(w, &chat, &message, card, &path)? => {
                    w.ui.emit(missing_file_toast(w.locale));
                }
                Some(_) => background(w, move |locale| {
                    let result = match plain_metadata(&path) {
                        Ok(info) if info.is_file() => crate::opener::show_in_folder(&path),
                        Err(error) if error.kind() == ErrorKind::NotFound => {
                            Err(crate::opener::RevealError::Missing)
                        }
                        _ => {
                            return Some(Event::Error(
                                gettext(locale, "The file is unavailable").into_owned(),
                            ));
                        }
                    };
                    match result {
                        Ok(()) => None,
                        Err(crate::opener::RevealError::Missing) => {
                            Some(missing_file_toast(locale))
                        }
                        Err(crate::opener::RevealError::Other(error)) => Some(Event::Error(error)),
                    }
                }),
                None => w.ui.emit(Event::Error(
                    gettext(w.locale, "The file is unavailable").into_owned(),
                )),
            }
        }
        cmd => return Ok(Some(cmd)),
    }
    Ok(None)
}

fn forget_missing(
    w: &Worker<'_>,
    chat: &str,
    message: &str,
    card: Option<usize>,
    path: &Path,
) -> crate::archive::Result<bool> {
    if !matches!(path.try_exists(), Ok(false)) {
        return Ok(false);
    }
    // A same-named file in a different directory is not evidence it belongs
    // to this message. Clear the stale reference so the media can download.
    if let Some(row) = w.archive.put_media_path_at(chat, message, card, None)? {
        w.ui.emit(Event::MessageUpdated(Box::new(row)));
    }
    Ok(true)
}

fn missing_file_toast(locale: crate::i18n::Locale) -> Event {
    Event::Error(
        gettext(
            locale,
            "This file is no longer on this computer. Download it again.",
        )
        .into_owned(),
    )
}

fn save_dialog(dialog: rfd::FileDialog) -> rfd::FileDialog {
    let folder = SAVE_DIR
        .lock()
        .ok()
        .and_then(|folder| folder.clone())
        .filter(|path| path.is_dir())
        .or_else(|| {
            directories::UserDirs::new()?
                .download_dir()
                .map(Path::to_path_buf)
        });
    match folder {
        Some(folder) => dialog.set_directory(folder),
        None => dialog,
    }
}

fn remember_folder(dir: &Path) {
    // A document portal can expose a single file, not the actual folder.
    let portal = dir.starts_with("/run/flatpak/doc")
        || dir
            .strip_prefix("/run/user")
            .is_ok_and(|rest| rest.iter().nth(1).is_some_and(|name| name == "doc"));
    if !portal && let Ok(mut saved) = SAVE_DIR.lock() {
        *saved = Some(dir.to_path_buf());
    }
}

pub(super) fn attachment_name(name: &str) -> String {
    let name: String = name
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or_default()
        .chars()
        .map(|ch| {
            if ch.is_control() || "<>:\"|?*".contains(ch) {
                '_'
            } else {
                ch
            }
        })
        .collect();
    let name = name.trim_matches([' ', '.']);
    if name.is_empty() {
        return "attachment".into();
    }
    // Device names remain special on Windows even with a file extension.
    let stem = name
        .split('.')
        .next()
        .unwrap_or_default()
        .trim_end()
        .to_ascii_uppercase();
    let device = matches!(
        stem.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
    ) || stem
        .strip_prefix("COM")
        .or_else(|| stem.strip_prefix("LPT"))
        .is_some_and(|suffix| {
            matches!(
                suffix,
                "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
            )
        });
    if device {
        format!("_{name}")
    } else {
        name.to_owned()
    }
}

pub(super) fn open_file(path: &Path) -> io::Result<File> {
    if !fs::metadata(path)?.is_file() {
        return Err(io::Error::new(
            ErrorKind::InvalidInput,
            "Expected a regular file",
        ));
    }
    File::open(path)
}

/// `typed` with the extension of the attachment `name`, if it has none.
fn missing_extension(typed: &Path, name: &str) -> Option<String> {
    let typed = typed.file_name()?.to_str()?;
    let extension = Path::new(name).extension()?.to_str()?;
    (!typed.contains('.')).then(|| format!("{typed}.{extension}"))
}

fn save_as(source: &Path, target: &Path, name: &str) -> io::Result<PathBuf> {
    // The Windows dialog returns the typed name without adding an extension.
    if cfg!(windows)
        && let Some(named) = missing_extension(target, name)
        && let Some(folder) = target.parent()
    {
        // It only asked about replacing the typed name, so never replace this one.
        return save_album_copy(source, folder, &named);
    }
    save_copy(source, target)?;
    Ok(target.to_path_buf())
}

fn save_copy(source: &Path, target: &Path) -> io::Result<()> {
    let mut input = open_file(source)?;
    match plain_metadata(target) {
        Ok(info) if info.is_file() => {
            if source.canonicalize()? == target.canonicalize()? {
                return Ok(());
            }
        }
        Err(error) if error.kind() == ErrorKind::NotFound => {}
        Err(error) => return Err(error),
        Ok(_) => {
            return Err(io::Error::new(
                ErrorKind::InvalidInput,
                "Expected a regular file",
            ));
        }
    }
    // Replace the directory entry after copying. This also avoids truncating
    // the source or another existing file when the target is a hard link.
    let parent = target
        .parent()
        .ok_or_else(|| io::Error::from(ErrorKind::InvalidInput))?;
    let mut output = tempfile::NamedTempFile::new_in(parent)?;
    io::copy(&mut input, &mut output)?;
    output.persist(target).map_err(|error| error.error)?;
    crate::downloaded::mark(target);
    Ok(())
}

pub(super) fn save_album_copy(
    source: &Path,
    folder: &Path,
    safe_name: &str,
) -> io::Result<PathBuf> {
    let mut input = open_file(source)?;
    let mut output = tempfile::NamedTempFile::new_in(folder)?;
    io::copy(&mut input, &mut output)?;
    let name = Path::new(safe_name);
    let stem = name
        .file_stem()
        .and_then(|stem| stem.to_str())
        .unwrap_or(safe_name);
    let extension = name
        .extension()
        .and_then(|ext| ext.to_str())
        .map_or_else(String::new, |ext| format!(".{ext}"));
    for number in 1..=u32::MAX {
        let target = if number == 1 {
            folder.join(safe_name)
        } else {
            folder.join(format!("{stem} ({number}){extension}"))
        };
        match output.persist_noclobber(&target) {
            Ok(_) => {
                crate::downloaded::mark(&target);
                return Ok(target);
            }
            Err(error) if error.error.kind() == ErrorKind::AlreadyExists => {
                output = error.file;
            }
            Err(error) => return Err(error.error),
        }
    }
    Err(io::Error::from(ErrorKind::AlreadyExists))
}

pub(super) fn is_app_log(dirs: &AppDirs, path: &Path) -> bool {
    (path == dirs.log_file() || path == dirs.panic_log())
        && plain_metadata(&dirs.state).is_ok_and(|info| info.is_dir())
        && match plain_metadata(path) {
            Ok(info) => info.is_file(),
            Err(error) => error.kind() == ErrorKind::NotFound,
        }
}

pub(super) fn import_sound(source: &Path, root: &Path) -> Result<PathBuf, String> {
    let state = AppDirs::discover().state;
    if root != crate::sounds::settings_root(&state) {
        return Err(super::unavailable_directory());
    }
    import_sound_in(source, &state, root).map_err(|error| error.to_string())
}

fn import_sound_in(source: &Path, state: &Path, root: &Path) -> io::Result<PathBuf> {
    open_file(source)?;
    plain_directory(state)?;
    ensure_plain_directory(root)?;
    // Validate and stage the sound using the desktop's existing importer.
    // Only publish inside a real hash directory, never one that redirects.
    let staged = tempfile::tempdir_in(root)?;
    let copy = crate::sounds::import(source, staged.path()).map_err(io::Error::other)?;
    let hash = copy
        .parent()
        .and_then(Path::file_name)
        .ok_or_else(|| io::Error::from(ErrorKind::InvalidData))?;
    let target_dir = root.join(hash);
    ensure_plain_directory(&target_dir)?;
    let target = target_dir.join(
        copy.file_name()
            .ok_or_else(|| io::Error::from(ErrorKind::InvalidData))?,
    );
    publish_file(&copy, &target)?;
    Ok(target)
}

pub(super) fn publish_file(staged: &Path, target: &Path) -> io::Result<()> {
    match fs::hard_link(staged, target) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == ErrorKind::AlreadyExists => {
            if plain_metadata(target)?.is_file() {
                Ok(())
            } else {
                Err(error)
            }
        }
        Err(error) => Err(error),
    }
}

fn plain_directory(path: &Path) -> io::Result<()> {
    if plain_metadata(path)?.is_dir() {
        Ok(())
    } else {
        Err(io::Error::from(ErrorKind::NotADirectory))
    }
}

pub(super) fn ensure_plain_directory(path: &Path) -> io::Result<()> {
    match fs::create_dir(path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == ErrorKind::AlreadyExists => plain_directory(path),
        Err(error) => Err(error),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn attachment_names_are_single_non_device_components() {
        assert_eq!(attachment_name("../../report.txt"), "report.txt");
        assert_eq!(attachment_name(r"C:\dir\a.txt:stream"), "a.txt_stream");
        assert_eq!(attachment_name(r"..\AUX.jpg"), "_AUX.jpg");
        assert_eq!(attachment_name(".. "), "attachment");
        assert_eq!(attachment_name("日本語.txt"), "日本語.txt");
    }

    #[test]
    fn saving_an_album_preserves_existing_files_and_adds_suffixes() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("source");
        fs::write(&source, b"synthetic").unwrap();
        let existing = dir.path().join("photo.jpg");
        fs::write(&existing, b"other").unwrap();
        let saved = save_album_copy(&source, dir.path(), "photo.jpg").unwrap();
        assert_eq!(saved, dir.path().join("photo (2).jpg"));
        assert_eq!(fs::read(saved).unwrap(), b"synthetic");
        assert_eq!(fs::read(existing).unwrap(), b"other");
    }

    #[test]
    fn save_as_does_not_truncate_a_source_link() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("source.txt");
        let link = dir.path().join("copy.txt");
        fs::write(&source, b"synthetic").unwrap();
        fs::hard_link(&source, &link).unwrap();
        save_copy(&source, &link).unwrap();
        save_copy(&source, &source).unwrap();
        assert_eq!(fs::read(source).unwrap(), b"synthetic");
        assert_eq!(fs::read(link).unwrap(), b"synthetic");
    }

    #[test]
    fn a_typed_name_without_an_extension_gets_the_one_of_the_attachment() {
        let named =
            |typed: &str, name: &str| missing_extension(&Path::new("dir").join(typed), name);
        assert_eq!(named("test", "photo.jpg").as_deref(), Some("test.jpg"));
        assert_eq!(named("日本語", "a.b.pdf").as_deref(), Some("日本語.pdf"));
        for kept in ["test.jpg", "test.png", "trip.2026", "a.tar.gz", ".env"] {
            assert_eq!(named(kept, "photo.jpg"), None, "{kept}");
        }
        assert_eq!(named("test", "README"), None);
    }

    #[test]
    fn save_as_keeps_the_extension_only_on_windows() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("source");
        fs::write(&source, b"synthetic").unwrap();
        let saved = save_as(&source, &dir.path().join("test"), "photo.jpg").unwrap();
        let expected = if cfg!(windows) { "test.jpg" } else { "test" };
        assert_eq!(saved, dir.path().join(expected));
        assert_eq!(fs::read(saved).unwrap(), b"synthetic");
    }

    #[cfg(windows)]
    #[test]
    fn save_as_does_not_replace_a_file_the_dialog_did_not_ask_about() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("source");
        fs::write(&source, b"synthetic").unwrap();
        let existing = dir.path().join("test.jpg");
        fs::write(&existing, b"other").unwrap();
        let saved = save_as(&source, &dir.path().join("test"), "photo.jpg").unwrap();
        assert_eq!(saved, dir.path().join("test (2).jpg"));
        assert_eq!(fs::read(existing).unwrap(), b"other");
    }

    #[test]
    fn log_opening_is_limited_to_desktop_diagnostics() {
        let dir = tempfile::tempdir().unwrap();
        let dirs = AppDirs::under(dir.path());
        fs::create_dir(&dirs.state).unwrap();
        fs::write(dirs.log_file(), b"synthetic").unwrap();
        assert!(is_app_log(&dirs, &dirs.log_file()));
        assert!(is_app_log(&dirs, &dirs.panic_log()));
        assert!(!is_app_log(
            &dirs,
            &dirs.state.join("baileys").join("bridge.log")
        ));
        assert!(!is_app_log(&dirs, &dirs.state.join("archive.db")));
    }
}
