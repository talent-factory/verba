/**
 * Runs async tasks one at a time, in call order. A failed task rejects only
 * its own promise; the next task still runs. Used by `TauriKeyValueStore` so
 * writes reach the native store in the order they were made (VERBA-51).
 */
export class SerialQueue {
	private tail: Promise<void> = Promise.resolve();

	run<T>(task: () => Promise<T>): Promise<T> {
		const result = this.tail.then(task);
		this.tail = result.then(() => undefined, () => undefined);
		return result;
	}
}
