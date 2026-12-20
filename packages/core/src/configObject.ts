import type { ConfigProvider } from './adapters';
import type { PipelineContext } from './pipeline';
import { PLAIN_CLEANUP_TEMPLATE_NAME, resolveTemplateOutputLanguage, type ResolvedConfig, type Template } from './config';

/**
 * A `ConfigProvider` over a parsed JSON object (e.g. `~/.config/verba/config.json`);
 * resolves dotted keys by walking it. Host-neutral: used by the macOS app and
 * the MCP server.
 */
export class ObjectConfigProvider implements ConfigProvider {
	constructor(private readonly obj: Record<string, unknown>) {}
	get<T>(key: string, def: T): T {
		let cur: unknown = this.obj;
		for (const part of key.split('.')) {
			if (cur && typeof cur === 'object' && Object.prototype.hasOwnProperty.call(cur, part)) {
				cur = (cur as Record<string, unknown>)[part];
			} else {
				return def;
			}
		}
		return (cur === undefined ? def : (cur as T));
	}
}

/**
 * Builds the cleanup pipeline context for a dictation: injects the template's
 * prompt (the override, else the active template), pins the cleanup language
 * when the user chose a fixed one, and applies a validated template
 * `outputLanguage`.
 */
export function cleanupContextFor(config: ResolvedConfig, context?: PipelineContext, templateOverride?: Template): PipelineContext {
	const template = templateOverride ?? config.activeTemplate;
	const merged: PipelineContext = { ...context, templatePrompt: template.prompt };
	if (template.name === PLAIN_CLEANUP_TEMPLATE_NAME) {
		merged.plainCleanup = true;
	}
	if (config.language !== 'auto') {
		merged.detectedLanguage = config.language;
	}
	const outputLanguage = resolveTemplateOutputLanguage(template.outputLanguage);
	if (outputLanguage) {
		merged.outputLanguage = outputLanguage;
	}
	return merged;
}
