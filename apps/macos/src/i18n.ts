import de from './locales/de.json';
import en from './locales/en.json';

/**
 * Interface texts of the macOS app in German and English (VERBA-50).
 *
 * `src/locales/{de,en}.json` are the single source for both sides: this
 * module for the WebViews, `src-tauri/src/i18n.rs` (via `include_str!`) for
 * the tray menu and native notifications. Which language applies is decided
 * in Rust only (`uiLanguage` from config.json, `auto` = macOS system
 * language via NSLocale) and fetched with the `ui_language` command — the
 * WebView's own `navigator.language` is not used, so tray and windows never
 * disagree. Logs (`console.*`, `eprintln!`) stay English.
 */
export type UiLang = 'de' | 'en';

export type MessageKey = keyof typeof de;

const TABLES: Record<UiLang, Record<MessageKey, string>> = { de, en };

/** German until the host says otherwise: it was the only tray language before VERBA-50. */
let current: UiLang = 'de';

/** The active interface language. */
export function uiLanguage(): UiLang {
	return current;
}

/** Switches the interface language of this WebView. */
export function setUiLanguage(lang: UiLang): void {
	current = lang;
}

/** Narrows an untrusted value (an IPC reply) to a supported language. */
export function toUiLang(v: unknown): UiLang | undefined {
	return v === 'de' || v === 'en' ? v : undefined;
}

/** The BCP 47 locale for number and date formatting in the active language. */
export function uiLocale(): string {
	return current === 'de' ? 'de-CH' : 'en-US';
}

/**
 * The text for `key` in the active language, with `{name}` placeholders
 * filled from `params`. An unknown placeholder is left as it is.
 */
export function t(key: MessageKey, params: Record<string, string | number> = {}): string {
	const template = TABLES[current][key] ?? TABLES.de[key] ?? key;
	return template.replace(/\{(\w+)\}/g, (whole, name: string) =>
		Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : whole);
}

/**
 * Asks the host (`ui_language` command) for the language and applies it.
 * Returns whether it changed. On a failed IPC call the language is kept:
 * a WebView must never go blank over a missing translation choice.
 */
export async function syncUiLanguage(
	invoke: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>,
): Promise<boolean> {
	try {
		const lang = toUiLang(await invoke<unknown>('ui_language'));
		if (!lang || lang === current) { return false; }
		current = lang;
		return true;
	} catch (err) {
		console.warn('[Verba] ui_language failed, keeping the current language:', err);
		return false;
	}
}

/** Exposed for the parity test only. */
export const LOCALE_TABLES = TABLES;
