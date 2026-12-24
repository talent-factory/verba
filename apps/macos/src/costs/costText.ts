import { t, uiLocale } from '../i18n';

/**
 * User-facing texts of the cost overview (VERBA-51) in the active interface
 * language (VERBA-50). Getters, so every read follows a language switch; the
 * texts themselves live in `src/locales/*.json`.
 */
export const COST_TEXT = {
	trayLine: (session: string, month: string): string => t('cost.trayLine', { session, month }),
	get scopeSession(): string { return t('cost.scopeSession'); },
	get scopeMonth(): string { return t('cost.scopeMonth'); },
	get sessionHint(): string { return t('cost.sessionHint'); },
	get empty(): string { return t('cost.empty'); },
	get total(): string { return t('cost.total'); },
	audio: (duration: string): string => t('cost.audio', { duration }),
	tokensIn: (n: string): string => t('cost.tokensIn', { n }),
	tokensOut: (n: string): string => t('cost.tokensOut', { n }),
	tokens: (n: string): string => t('cost.tokens', { n }),
	get category(): Record<string, string> {
		return {
			Transcription: t('cost.category.Transcription'),
			Processing: t('cost.category.Processing'),
			Embedding: t('cost.category.Embedding'),
			Unknown: t('cost.category.Unknown'),
		};
	},
	estimate: (asOf: string): string => t('cost.estimate', { asOf }),
	get reset(): string { return t('cost.reset'); },
	get resetConfirm(): string { return t('cost.resetConfirm'); },
	get resetYes(): string { return t('cost.resetYes'); },
	get resetNo(): string { return t('cost.resetNo'); },
	get resetting(): string { return t('cost.resetting'); },
	get resetDone(): string { return t('cost.resetDone'); },
	resetFailed: (error: string): string => t('cost.resetFailed', { error }),
	get notLoaded(): string { return t('cost.notLoaded'); },
	get locale(): string { return uiLocale(); },
};
