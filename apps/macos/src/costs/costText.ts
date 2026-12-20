/**
 * User-facing texts of the cost overview (VERBA-51), German like the tray.
 * Kept in one place so VERBA-50 (multi-language UI) can translate them; the
 * Rust side has its own constants for the tray entry labels (`costs.rs`).
 */
export const COST_TEXT = {
	trayLine: (session: string, month: string): string => `Kosten: Session ${session} · Monat ${month}`,
	scopeSession: 'Session',
	scopeMonth: 'Monat',
	sessionHint: 'Seit dem Start von Verba',
	empty: 'Noch keine Kosten erfasst.',
	total: 'Summe',
	audio: (duration: string): string => `${duration} Audio`,
	tokensIn: (n: string): string => `Ein: ${n} Tokens`,
	tokensOut: (n: string): string => `Aus: ${n} Tokens`,
	tokens: (n: string): string => `${n} Tokens`,
	category: {
		Transcription: 'Transkription',
		Processing: 'Bereinigung',
		Embedding: 'Embedding',
		Unknown: 'Unbekannt',
	} as Record<string, string>,
	estimate: (asOf: string): string => `Schätzung auf Basis der Listenpreise (Stand ${asOf}); die Rechnung des Anbieters kann abweichen.`,
	reset: 'Zurücksetzen…',
	resetConfirm: 'Alle erfassten Kosten löschen (diese Session und alle Monate)? Das lässt sich nicht rückgängig machen.',
	resetYes: 'Löschen',
	resetNo: 'Abbrechen',
	resetting: 'Wird zurückgesetzt…',
	resetDone: 'Kosten zurückgesetzt.',
	resetFailed: (err: string): string => `Zurücksetzen fehlgeschlagen: ${err}`,
	notLoaded: 'Kosten noch nicht geladen – bitte kurz warten.',
	locale: 'de-CH',
} as const;
