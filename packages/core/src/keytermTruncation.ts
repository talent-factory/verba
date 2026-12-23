/**
 * How many terms of a list reached Deepgram as keyterms (VERBA-84). Taken from
 * the request that was answered, not from the estimate: after a "Keyterm limit
 * exceeded" rejection (VERBA-82) fewer terms are sent than `truncateKeyterms`
 * kept. The terms sent are always the first `sent` of the list.
 */
export interface KeytermTruncation {
	sent: number;
	total: number;
}

/** The truncation, or `undefined` when every term was sent. */
export function keytermTruncation(sent: number, total: number): KeytermTruncation | undefined {
	return sent < total ? { sent, total } : undefined;
}

/**
 * Decides when a host tells the user that glossary terms did not reach
 * Deepgram: once per glossary and language while the host runs, not at every
 * dictation. Every reported pair is remembered, so switching back and forth
 * between two project glossaries does not repeat the notice.
 */
export class KeytermTruncationNotice {
	private readonly reported = new Set<string>();

	/**
	 * @param glossary The user's glossary terms, in the order they were sent.
	 * @param sent Terms sent in total. Terms a host appended after the glossary
	 *   (macOS context hints) may be counted; losing only those is no truncation.
	 * @returns The numbers to show, or `undefined` if there is nothing (new) to tell.
	 */
	check(glossary: readonly string[], language: string, sent: number): KeytermTruncation | undefined {
		const truncation = keytermTruncation(sent, glossary.length);
		if (!truncation) {
			return undefined;
		}
		const key = JSON.stringify([language, ...glossary]);
		if (this.reported.has(key)) {
			return undefined;
		}
		this.reported.add(key);
		return truncation;
	}
}
