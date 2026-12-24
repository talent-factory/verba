import { setUiLanguage, uiLanguage, type UiLang } from '../../i18n';

/**
 * Runs the enclosing suite in `lang` (VERBA-50) and restores the previous
 * language afterwards, so suites that assert texts don't depend on order.
 * Call it inside a `suite(...)` callback, never at file level (that would be
 * the root suite and leak into every other file).
 */
export function useUiLanguage(lang: UiLang): void {
	let previous: UiLang = uiLanguage();
	suiteSetup(() => { previous = uiLanguage(); setUiLanguage(lang); });
	suiteTeardown(() => { setUiLanguage(previous); });
}
