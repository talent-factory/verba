import type { LanguageCode } from './config';

/** Metadata passed through the pipeline to each processing stage. */
export interface PipelineContext {
	/** The system prompt text from the user's selected template, sent to Claude for post-processing. */
	templatePrompt?: string;
	/** Code snippets retrieved via semantic search for context-aware templates. */
	contextSnippets?: string[];
	/**
	 * True for a plain cleanup — the bundled "Freitext" template, which
	 * `cleanupContextFor` marks by name. Only then may the local cleanup treat an
	 * answer far longer than the dictation as the model answering it (VERBA-15);
	 * other templates may legitimately expand the text.
	 */
	plainCleanup?: boolean;
	/**
	 * Protected terms for this call only, replacing the service's own list
	 * (`setGlossary`): the global glossary merged with that of the repo the user
	 * dictates into (VERBA-87). Unset = the service's list.
	 */
	glossary?: readonly string[];
	/** Text that was selected in the editor when recording started. */
	selectedText?: string;
	/** Text is or may be marked although `selectedText` is unset (macOS, VERBA-89):
	 * the answer replaces it, so an empty or partial one is an error, as with `selectedText`. */
	mayReplaceSelection?: boolean;
	/** ISO 639-1 language code detected by the transcription provider (e.g. "de", "en"), or
	 *  the fixed cleanup language. Only a hint about the main language: passages in another
	 *  language stay untranslated (VERBA-77). */
	detectedLanguage?: string;
	/** The language with the most words of a recording that mixes languages; `detectedLanguage`
	 *  is then unset (`cleanupLanguageContext`, VERBA-79). Not part of the prompt: it only keeps
	 *  the local cleanup's German/English examples away from other languages. */
	mixedMainLanguage?: string;
	/** Validated ISO 639 code (e.g. "en"). When set, the cleanup writes its output in
	 *  this language regardless of the transcript language, overriding the main-language
	 *  hint and the keep-languages rule. Branded as {@link LanguageCode} so only a value that passed
	 *  {@link toLanguageCode} can be assigned — an unvalidated string cannot reach the prompt. */
	outputLanguage?: LanguageCode;
}

/** A single step in the dictation processing pipeline. */
export interface ProcessingStage {
	readonly name: string;
	/** Transforms the input text, optionally using pipeline context. */
	process(input: string, context?: PipelineContext): Promise<string>;
}

/**
 * Executes a sequence of {@link ProcessingStage}s, passing each stage's output
 * as the next stage's input (pipeline / pipes-and-filters).
 */
export class DictationPipeline {
	private stages: ProcessingStage[] = [];

	/** Appends a stage to the end of the pipeline. */
	addStage(stage: ProcessingStage): void {
		this.stages.push(stage);
	}

	/** Runs all stages sequentially and returns the final result. */
	async run(input: string, context?: PipelineContext): Promise<string> {
		let result = input;
		for (const stage of this.stages) {
			result = await stage.process(result, context);
		}
		return result;
	}
}
