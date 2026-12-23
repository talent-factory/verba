import { KeytermTruncationNotice, type Notifier, type TranscriptionResult } from '@verba/core';
import { mergeTerms } from './contextHints';
import { t } from './i18n';

/** Takes the number of keyterms the answered request carried. */
export type KeytermsSent = (sent: number) => void;

/**
 * Warns when Deepgram did not get the whole glossary (VERBA-84), once per
 * glossary and language until the app quits. One instance serves the single
 * and the continuous dictation. Glossary and language are taken before the
 * request, since the config may be reloaded while it runs. The message holds
 * counts only: the terms may come from a private repo.
 */
export function createKeytermReporter(notifier: Pick<Notifier, 'warn'>): (glossary: readonly string[], language: string) => KeytermsSent {
	const notice = new KeytermTruncationNotice();
	return (glossary, language) => (sent) => {
		const truncation = notice.check(glossary, language, sent);
		if (truncation) {
			// Also in the log: with notifications off the banner is never seen.
			console.warn(`[Verba] keyterm limit: ${truncation.sent} of ${truncation.total} glossary terms sent`);
			notifier.warn(t('notify.glossaryTruncated', { sent: truncation.sent, total: truncation.total }));
		}
	};
}

/**
 * Transcribes with the glossary followed by the context hints (VERBA-68), and
 * reports a cut of the glossary itself; losing only hints is not reported.
 */
export async function transcribeWithNotice<R extends TranscriptionResult>(
	transcribe: (terms: string[]) => Promise<R>,
	glossary: string[],
	contextHints: readonly string[],
	onSent: KeytermsSent,
): Promise<R> {
	const result = await transcribe(mergeTerms(glossary, contextHints));
	if (result.keytermTruncation) { onSent(result.keytermTruncation.sent); }
	return result;
}
