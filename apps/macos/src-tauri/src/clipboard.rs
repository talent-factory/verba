//! The system clipboard, saved and put back with everything on it (VERBA-98):
//! all items in all their types, so images and copied files survive a ⌘V
//! (`paste.rs`) or ⌘C (`selection_copy.rs`) that Verba sends.
//!
//! What cannot be saved whole (over [`MAX_BYTES`], slower than [`READ_BUDGET`],
//! a type whose data is not there, such as a file promise) is saved as its
//! text only; [`Saved::TextOnly`] says why. Contents never reach a log.
//!
//! An app may put a type on the clipboard and produce its data only when it is
//! read. If that app hangs, the read blocks for as long as it does (measured:
//! over 45 s), while writing from another thread still works. So reads run on a
//! thread of their own that is left behind when they take too long.
use std::sync::{mpsc, Arc, Mutex, MutexGuard};
use std::time::Duration;

use objc2::rc::{autoreleasepool, Retained};
use objc2::runtime::ProtocolObject;
use objc2_app_kit::{NSPasteboard, NSPasteboardContentsOptions, NSPasteboardItem, NSPasteboardWriting};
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
    /// Not everything could be saved: the text, if there is any, and the reason.
    TextOnly(Option<String>, &'static str),
}

impl Saved {
    /// Why the clipboard should rather be left alone when there is a choice (⌘C).
    pub(crate) fn must_stay(&self) -> Option<&'static str> {
        match self {
            Self::TextOnly(_, why) => Some(why),
            // The manager clears its entry after a while, unless something else
            // was copied, and putting it back looks like that.
            Self::Everything(items) if items.iter().flatten().any(|(kind, _)| kind == CONCEALED) => Some("a password manager's entry"),
            Self::Everything(_) => None,
        }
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

    /// Takes at most [`READ_BUDGET`].
    pub(crate) fn save(&self) -> Saved {
        self.save_within(MAX_BYTES, READ_BUDGET, Self::items)
    }

    /// [`Self::save`] with the change count it belongs to: a write during the
    /// save (which can take a while) is saved again.
    pub(crate) fn save_settled(&self) -> (Saved, isize) {
        let at = self.change_count();
        let saved = self.save();
        if self.change_count() == at {
            return (saved, at);
        }
        let at = self.change_count();
        (self.save(), at)
    }

    fn save_within(
        &self,
        max_bytes: usize,
        budget: Duration,
        items: impl FnOnce(&Self, usize) -> Result<Vec<Item>, &'static str> + Send + 'static,
    ) -> Saved {
        let concealed = self.has_concealed();
        // The text first, so a slow image never costs it.
        let text = Arc::new(Mutex::new(None));
        let found = text.clone();
        let all = self.read_within(budget, move |board| {
            let own = board.text();
            *found.lock().unwrap_or_else(|e| e.into_inner()) = own;
            autoreleasepool(|_| items(board, max_bytes))
        });
        match all {
            Some(Ok(items)) => Saved::Everything(items),
            incomplete => {
                let text = text.lock().unwrap_or_else(|e| e.into_inner()).take();
                if let (true, Some(text)) = (concealed, &text) {
                    // Never put a secret back without its mark, or clipboard managers keep it.
                    return Saved::Everything(vec![vec![(TEXT.to_string(), text.clone().into_bytes()), (CONCEALED.to_string(), vec![])]]);
                }
                Saved::TextOnly(text, incomplete.and_then(Result::err).unwrap_or("an app did not deliver it in time"))
            }
        }
    }

    /// Runs `read` on a thread of its own; `None` when it takes longer than `budget`.
    pub(crate) fn read_within<T: Send + 'static>(&self, budget: Duration, read: impl FnOnce(&Self) -> T + Send + 'static) -> Option<T> {
        // The object must not leave its thread; its name leads to the same clipboard.
        let name = autoreleasepool(|_| self.0.name().to_string());
        let (done, result) = mpsc::channel();
        std::thread::spawn(move || {
            let board = Self(NSPasteboard::pasteboardWithName(&NSString::from_str(&name)));
            // Nobody listens any more after the budget.
            let _ = done.send(read(&board));
        });
        result.recv_timeout(budget).ok()
    }

    fn items(&self, max_bytes: usize) -> Result<Vec<Item>, &'static str> {
        let mut bytes = 0;
        let mut items = Vec::new();
        for item in self.0.pasteboardItems().ok_or("unreadable")?.iter() {
            let mut saved = Item::new();
            for kind in item.types().iter() {
                let data = item.dataForType(&kind).ok_or("a type without data")?;
                bytes += data.len();
                if bytes > max_bytes {
                    return Err("too large");
                }
                saved.push((kind.to_string(), data.to_vec()));
            }
            items.push(saved);
        }
        Ok(items)
    }

    /// Without any saved text ([`Saved::TextOnly`]) the clipboard stays as it is.
    pub(crate) fn restore(&self, saved: &Saved) -> Result<(), String> {
        let items = match saved {
            Saved::TextOnly(None, _) => return Ok(()),
            Saved::TextOnly(Some(text), _) => return self.set_text(text),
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
            if items.iter().flatten().any(|(kind, _)| kind == CONCEALED) {
                // Its manager may have kept it off the user's other devices.
                self.0.prepareForNewContentsWithOptions(NSPasteboardContentsOptions::CurrentHostOnly);
            } else {
                self.0.clearContents();
            }
            let written = objects.is_empty() || self.0.writeObjects(&NSArray::from_retained_slice(&objects));
            (complete && written).then_some(()).ok_or_else(|| "the clipboard refused its previous content".into())
        })
    }

    /// Whether files were copied (their names are on the clipboard as text too).
    pub(crate) fn has_files(&self) -> bool {
        self.has(FILE_URL)
    }

    /// Whether the app marked its copy as a secret (see [`CONCEALED`]).
    pub(crate) fn has_concealed(&self) -> bool {
        self.has(CONCEALED)
    }

    fn has(&self, kind: &str) -> bool {
        autoreleasepool(|_| self.0.types().is_some_and(|types| types.iter().any(|t| t.to_string() == kind)))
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
        let slow = |_: &Pasteboard, _| {
            std::thread::sleep(Duration::from_secs(2));
            Err("never seen")
        };
        let started = std::time::Instant::now();
        let slow = board.save_within(MAX_BYTES, Duration::from_millis(200), slow);
        assert!(started.elapsed() < Duration::from_secs(1), "a hanging app must not hold up the paste");
        for saved in [board.save_within(50, READ_BUDGET, Pasteboard::items), slow] {
            assert!(saved.must_stay().is_some());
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
        board.restore(&Saved::TextOnly(None, "too large")).unwrap();
        assert_eq!(board.text().as_deref(), Some("dictated"));
    }

    #[test]
    fn a_password_managers_entry_is_recognised() {
        assert!(Saved::Everything(vec![item(&[(TEXT, b"pw"), (CONCEALED, b"")])]).must_stay().is_some());
        assert!(Saved::Everything(vec![item(&[(TEXT, b"pw")])]).must_stay().is_none());
        let board = private();
        board.restore(&Saved::Everything(vec![item(&[(TEXT, b"pw"), (CONCEALED, b"")])])).unwrap();
        assert!(board.has_concealed());
        // Too large to be saved whole: the mark survives all the same.
        let saved = board.save_within(1, READ_BUDGET, Pasteboard::items);
        board.set_text("dictated").unwrap();
        board.restore(&saved).unwrap();
        assert_eq!(board.text().as_deref(), Some("pw"));
        assert!(board.has_concealed());
        board.set_text("x").unwrap();
        assert!(!board.has_concealed());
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
