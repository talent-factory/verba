/**
 * Tracks API usage costs for Deepgram, Claude, and embedding models.
 *
 * The implementation lives in `@verba/core` (`costs.ts`, VERBA-51) and is
 * shared with the macOS app; this module re-exports it so existing imports
 * keep working. Storage key and record shape are unchanged.
 */

import type { KeyValueStore } from '@verba/core';

export { CostTracker } from '@verba/core';
export type { UsageRecord } from '@verba/core';

/** @deprecated Use {@link KeyValueStore} from '@verba/core'. Retained as an alias for compatibility. */
export type GlobalState = KeyValueStore;
