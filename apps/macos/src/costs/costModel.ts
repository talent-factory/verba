/**
 * Pure model of the macOS cost overview (VERBA-51): the snapshot the main
 * WebView publishes to Rust after every change (tray line + `costs` window),
 * and the per-card text lines the window renders. No Tauri imports (tested).
 */
import {
	aggregateRecords,
	COST_PRICES,
	formatAudioDuration,
	formatCost,
	formatTokens,
	providerDisplayName,
	type AggregatedModel,
	type UsageRecord,
} from '@verba/core';
import { COST_TEXT } from './costText';

export interface CostScopeView {
	models: AggregatedModel[];
	totalUsd: number;
}

/** What the `costs` window shows; serialized through Rust (`costs_publish`). */
export interface CostSnapshot {
	session: CostScopeView;
	month: CostScopeView;
	/** e.g. "Dezember 2026". */
	monthLabel: string;
	/** Date of the price table, for the estimate note. */
	pricesAsOf: string;
	/** The tray info line. */
	trayLine: string;
}

/** The tracker methods a snapshot needs (a `CostTracker` from `@verba/core`). */
export interface CostRecordSource {
	getSessionRecords(): UsageRecord[];
	getTotalRecords(): UsageRecord[];
}

function scope(records: UsageRecord[]): CostScopeView {
	return { models: aggregateRecords(records), totalUsd: records.reduce((sum, r) => sum + r.costUsd, 0) };
}

export function monthLabel(now: number, locale: string = COST_TEXT.locale): string {
	return new Date(now).toLocaleDateString(locale, { month: 'long', year: 'numeric' });
}

export function trayLine(sessionUsd: number, monthUsd: number): string {
	return COST_TEXT.trayLine(formatCost(sessionUsd), formatCost(monthUsd));
}

/** Builds the snapshot for `now` (the tracker's month filter uses its own clock). */
export function buildCostSnapshot(source: CostRecordSource, now: number): CostSnapshot {
	const session = scope(source.getSessionRecords());
	const month = scope(source.getTotalRecords());
	return {
		session,
		month,
		monthLabel: monthLabel(now),
		pricesAsOf: COST_PRICES.asOf,
		trayLine: trayLine(session.totalUsd, month.totalUsd),
	};
}

/** The usage lines of one model card (audio minutes, or tokens in/out). */
export function usageLines(model: AggregatedModel): string[] {
	if (model.audioDurationSec !== undefined) {
		return [COST_TEXT.audio(formatAudioDuration(model.audioDurationSec))];
	}
	if (model.category === 'Embedding' && model.inputTokens !== undefined) {
		return [COST_TEXT.tokens(formatTokens(model.inputTokens))];
	}
	const lines: string[] = [];
	if (model.inputTokens !== undefined) { lines.push(COST_TEXT.tokensIn(formatTokens(model.inputTokens))); }
	if (model.outputTokens !== undefined) { lines.push(COST_TEXT.tokensOut(formatTokens(model.outputTokens))); }
	return lines;
}

export interface ProviderGroup {
	provider: string;
	models: AggregatedModel[];
}

/** Models grouped by provider, in first-seen order. */
export function groupByProvider(models: AggregatedModel[]): ProviderGroup[] {
	const groups = new Map<string, AggregatedModel[]>();
	for (const m of models) {
		const name = providerDisplayName(m.provider);
		const list = groups.get(name) ?? [];
		list.push(m);
		groups.set(name, list);
	}
	return [...groups].map(([provider, list]) => ({ provider, models: list }));
}

/** Whether `value` looks like a {@link CostSnapshot} (it crossed the IPC boundary). */
export function isCostSnapshot(value: unknown): value is CostSnapshot {
	const v = value as Partial<CostSnapshot> | null | undefined;
	const isScope = (s: unknown): boolean => {
		const sc = s as Partial<CostScopeView> | null | undefined;
		return Array.isArray(sc?.models) && typeof sc?.totalUsd === 'number';
	};
	return !!v && isScope(v.session) && isScope(v.month)
		&& typeof v.monthLabel === 'string' && typeof v.pricesAsOf === 'string' && typeof v.trayLine === 'string';
}
