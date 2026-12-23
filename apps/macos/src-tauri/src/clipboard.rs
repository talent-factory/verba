//! The system clipboard, saved and put back with everything on it (VERBA-98):
//! all items in all their types, so images and copied files survive a ⌘V
//! (`paste.rs`) or ⌘C (`selection_copy.rs`) that Verba sends.
//!
//! What cannot be saved whole (over [`MAX_BYTES`], slower than [`READ_BUDGET`],
//! a type whose data is not there, such as a file promise) is saved as its
//! text only; [`Saved::is_complete`] tells. Contents never reach a log.
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, Instant};

use objc2::rc::{autoreleasepool, Retained};
use objc2::runtime::ProtocolObject;
use objc2_app_kit::{NSPasteboard, NSPasteboardItem, NSPasteboardWriting};
use objc2_foundation::{NSArray, NSData, NSString};

const TEXT: &str = "public.utf8-plain-text";
const FILE_URL: &str = "public.file-url";
/// Set by password managers (nspasteboard.org).
const CONCEALED: &str = "org.nspasteboard.ConcealedType";
/// Chromium's container for types of a web page's own.
const WEB_CUSTOM_DATA: &str = "org.chromium.web-custom-data";
/// VS Code's metadata of a copy, a type inside [`WEB_CUSTOM_DATA`].
const VSCODE_METADATA: &str = "vscode-editor-data";

const MAX_BYTES: usize = 20 * 1024 * 1024;
/// Checked between two types: an app may produce each of them only on request.
const READ_BUDGET: Duration = Duration::from_secs(1);

/// Held from saving the clipboard until it is put back, so a ⌘C still running
/// never mixes with the dictation's ⌘V.
static IN_USE: Mutex<()> = Mutex::new(());

pub(crate) fn exclusive() -> MutexGuard<'static, ()> {
    IN_USE.lock().unwrap_or_else(|e| e.into_inner())
}

type Item = Vec<(String, Vec<u8>)>;

/// What was on the clipboard.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Saved {
    Everything(Vec<Item>),
    /// Not everything could be saved; the text, if there is any.
    TextOnly(Option<String>),
}

impl Saved {
    pub(crate) fn is_complete(&self) -> bool {
        matches!(self, Self::Everything(_))
    }

    /// A password manager's entry. It clears the clipboard itself after a
    /// while, unless something else was copied, and putting it back looks like that.
    pub(crate) fn is_concealed(&self) -> bool {
        matches!(self, Self::Everything(items) if items.iter().flatten().any(|(kind, _)| kind == CONCEALED))
    }
}

pub(crate) struct Pasteboard(Retained<NSPasteboard>);

impl Pasteboard {
    pub(crate) fn general() -> Self {
        Self(NSPasteboard::generalPasteboard())
    }

    /// Counts up with every write, by whatever app.
    pub(crate) fn change_count(&self) -> isize {
        self.0.changeCount()
    }

    pub(crate) fn text(&self) -> Option<String> {
        autoreleasepool(|_| self.0.stringForType(&NSString::from_str(TEXT)).map(|s| s.to_string()))
    }

    pub(crate) fn set_text(&self, text: &str) -> Result<(), String> {
        autoreleasepool(|_| {
            self.0.clearContents();
            let written = self.0.setString_forType(&NSString::from_str(text), &NSString::from_str(TEXT));
            written.then_some(()).ok_or_else(|| "the clipboard refused the text".into())
        })
    }

    pub(crate) fn save(&self) -> Saved {
        self.save_within(MAX_BYTES, READ_BUDGET)
    }

    fn save_within(&self, max_bytes: usize, budget: Duration) -> Saved {
        // First, so running out of time never costs the text.
        let text = self.text();
        autoreleasepool(|_| self.items(max_bytes, budget)).map_or(Saved::TextOnly(text), Saved::Everything)
    }

    fn items(&self, max_bytes: usize, budget: Duration) -> Option<Vec<Item>> {
        let started = Instant::now();
        let mut bytes = 0;
        let mut items = Vec::new();
        for item in self.0.pasteboardItems()?.iter() {
            let mut saved = Item::new();
            for kind in item.types().iter() {
                let data = item.dataForType(&kind)?;
                bytes += data.len();
                if bytes > max_bytes || started.elapsed() > budget {
                    return None;
                }
                saved.push((kind.to_string(), data.to_vec()));
            }
            items.push(saved);
        }
        Some(items)
    }

    /// Without any saved text ([`Saved::TextOnly`]) the clipboard stays as it is.
    pub(crate) fn restore(&self, saved: &Saved) -> Result<(), String> {
        let items = match saved {
            Saved::TextOnly(None) => return Ok(()),
            Saved::TextOnly(Some(text)) => return self.set_text(text),
            Saved::Everything(items) => items,
        };
        autoreleasepool(|_| {
            let mut complete = true;
            let objects: Vec<Retained<ProtocolObject<dyn NSPasteboardWriting>>> = items
                .iter()
                .map(|item| {
                    let object = NSPasteboardItem::new();
                    for (kind, data) in item {
                        complete &= object.setData_forType(&NSData::with_bytes(data), &NSString::from_str(kind));
                    }
                    ProtocolObject::from_retained(object)
                })
                .collect();
            self.0.clearContents();
            let written = objects.is_empty() || self.0.writeObjects(&NSArray::from_retained_slice(&objects));
            (complete && written).then_some(()).ok_or_else(|| "the clipboard refused its previous content".into())
        })
    }

    /// Whether files were copied (their names are on the clipboard as text too).
    pub(crate) fn has_files(&self) -> bool {
        autoreleasepool(|_| self.0.types().is_some_and(|types| types.iter().any(|t| t.to_string() == FILE_URL)))
    }

    /// Whether VS Code (or an editor built on it) copied without a selection,
    /// i.e. the whole line; `None` if it was not such an editor.
    pub(crate) fn copied_without_selection(&self) -> Option<bool> {
        let data = autoreleasepool(|_| self.0.dataForType(&NSString::from_str(WEB_CUSTOM_DATA)).map(|d| d.to_vec()))?;
        let metadata: serde_json::Value = serde_json::from_str(&web_custom_data(&data, VSCODE_METADATA)?).ok()?;
        metadata.get("isFromEmptySelection")?.as_bool()
    }
}

/// The value of `kind` in Chromium's custom data: a `base::Pickle` with its
/// payload size, the number of pairs, then type and value of each as UTF-16
/// (length in units, padded to 4 bytes).
fn web_custom_data(data: &[u8], kind: &str) -> Option<String> {
    fn number(rest: &mut &[u8]) -> Option<usize> {
        let (head, tail) = rest.split_first_chunk::<4>()?;
        *rest = tail;
        usize::try_from(u32::from_le_bytes(*head)).ok()
    }
    fn string(rest: &mut &[u8]) -> Option<String> {
        let bytes = number(rest)?.checked_mul(2)?;
        let units: Vec<u16> = rest.get(..bytes)?.chunks_exact(2).map(|b| u16::from_le_bytes([b[0], b[1]])).collect();
        // The padding of the last string may be missing.
        *rest = rest.get(bytes.next_multiple_of(4)..).unwrap_or_default();
        String::from_utf16(&units).ok()
    }
    let mut rest = data;
    number(&mut rest)?;
    for _ in 0..number(&mut rest)? {
        let (name, value) = (string(&mut rest)?, string(&mut rest)?);
        if name == kind {
            return Some(value);
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A pasteboard of its own: the general one belongs to the user.
    fn private() -> Pasteboard {
        Pasteboard(NSPasteboard::pasteboardWithUniqueName())
    }

    fn item(types: &[(&str, &[u8])]) -> Item {
        types.iter().map(|(kind, data)| (kind.to_string(), data.to_vec())).collect()
    }

    fn pickle(pairs: &[(&str, &str)]) -> Vec<u8> {
        let mut payload = (pairs.len() as u32).to_le_bytes().to_vec();
        for s in pairs.iter().flat_map(|(k, v)| [k, v]) {
            payload.extend((s.encode_utf16().count() as u32).to_le_bytes());
            payload.extend(s.encode_utf16().flat_map(u16::to_le_bytes));
            payload.resize(payload.len().next_multiple_of(4), 0);
        }
        [(payload.len() as u32).to_le_bytes().to_vec(), payload].concat()
    }

    #[test]
    fn images_files_and_several_items_come_back_unchanged() {
        let board = private();
        let content = Saved::Everything(vec![
            item(&[("public.png", &[0x89, 0, 1, 2]), (TEXT, "Bild ü".as_bytes()), ("com.example.empty", &[])]),
            item(&[(FILE_URL, b"file:///tmp/a.txt")]),
        ]);
        board.restore(&content).unwrap();
        assert_eq!(board.save(), content);

        board.set_text("dictated").unwrap();
        assert_eq!(board.text().as_deref(), Some("dictated"));
        assert!(!board.has_files());

        board.restore(&content).unwrap();
        assert_eq!(board.save(), content);
        assert!(board.has_files());
    }

    #[test]
    fn an_empty_clipboard_is_empty_again() {
        let board = private();
        board.0.clearContents();
        let saved = board.save();
        board.set_text("dictated").unwrap();
        board.restore(&saved).unwrap();
        assert_eq!(board.text(), None);
    }

    #[test]
    fn what_is_too_large_or_too_slow_keeps_its_text() {
        let board = private();
        board.restore(&Saved::Everything(vec![item(&[(TEXT, b"caption"), ("public.png", &[7; 100])])])).unwrap();
        for saved in [board.save_within(50, READ_BUDGET), board.save_within(MAX_BYTES, Duration::ZERO)] {
            assert!(!saved.is_complete());
            board.set_text("dictated").unwrap();
            board.restore(&saved).unwrap();
            assert_eq!(board.text().as_deref(), Some("caption"));
            board.restore(&Saved::Everything(vec![item(&[(TEXT, b"caption"), ("public.png", &[7; 100])])])).unwrap();
        }
    }

    #[test]
    fn an_unsaved_image_without_text_leaves_the_clipboard_alone() {
        let board = private();
        board.set_text("dictated").unwrap();
        board.restore(&Saved::TextOnly(None)).unwrap();
        assert_eq!(board.text().as_deref(), Some("dictated"));
    }

    #[test]
    fn a_password_managers_entry_is_recognised() {
        assert!(Saved::Everything(vec![item(&[(TEXT, b"pw"), (CONCEALED, b"")])]).is_concealed());
        assert!(!Saved::Everything(vec![item(&[(TEXT, b"pw")])]).is_concealed());
    }

    #[test]
    fn every_write_is_counted() {
        let board = private();
        let before = board.change_count();
        board.set_text("a").unwrap();
        assert_ne!(board.change_count(), before);
    }

    #[test]
    fn vs_codes_metadata_tells_a_line_from_a_selection() {
        let board = private();
        for (json, expected) in [
            (r#"{"version":1,"isFromEmptySelection":true}"#, Some(true)),
            (r#"{"version":1,"isFromEmptySelection":false,"mode":"rust"}"#, Some(false)),
            (r#"{"version":1}"#, None),
            ("no json", None),
        ] {
            let data = pickle(&[("odd", "abc"), (VSCODE_METADATA, json)]);
            board.restore(&Saved::Everything(vec![item(&[(TEXT, b"x"), (WEB_CUSTOM_DATA, &data)])])).unwrap();
            assert_eq!(board.copied_without_selection(), expected, "{json}");
        }
        board.set_text("x").unwrap();
        assert_eq!(board.copied_without_selection(), None);
    }

    #[test]
    fn damaged_custom_data_is_no_metadata() {
        let whole = pickle(&[("a", "b"), (VSCODE_METADATA, "{}")]);
        for end in 0..whole.len() - 3 {
            assert_eq!(web_custom_data(&whole[..end], VSCODE_METADATA), None, "cut at {end}");
        }
        assert_eq!(web_custom_data(&[0xff; 64], VSCODE_METADATA), None);
    }
}
