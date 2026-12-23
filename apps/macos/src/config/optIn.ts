/**
 * A nested macOS-only opt-in flag (`section: { key: true }`) of the parsed
 * `config.json`. These flags let screen content leave the Mac, so only the
 * boolean `true` counts. Anything that looks like a mistyped setting is off
 * with a warning: a non-boolean value, the flat key `"section.key"` (whatever
 * its value) and a section that is not an object.
 */
export function resolveOptIn(config: Record<string, unknown>, section: string, key: string, feature: string): boolean {
	const warnOff = (why: string): false => {
		console.warn(`[Verba] ${why}; ${feature} off`);
		return false;
	};
	if (`${section}.${key}` in config) {
		return warnOff(`\`"${section}.${key}"\` must be nested as \`${section}: { ${key} }\``);
	}
	const value = config[section];
	if (value === undefined) { return false; }
	if (!value || typeof value !== 'object' || Array.isArray(value)) {
		return warnOff(`\`${section}\` is not an object`);
	}
	const raw = (value as Record<string, unknown>)[key];
	if (raw === undefined) { return false; }
	if (typeof raw !== 'boolean') {
		return warnOff(`\`${section}.${key}\` is not true/false`);
	}
	return raw;
}
