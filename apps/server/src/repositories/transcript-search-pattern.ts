import { sql, type SQL } from 'drizzle-orm';
import type { AnyMySqlColumn } from 'drizzle-orm/mysql-core';

/**
 * Selects the Stage 1 search probe: full trimmed query for single-line input,
 * or the longest non-empty trimmed line for multi-line input.
 */
export function buildTranscriptSearchProbe(query: string): string {
  const trimmed = query.trim();
  if (trimmed.length === 0) {
    return '';
  }
  if (!/[\r\n]/.test(trimmed)) {
    return trimmed;
  }
  let longest = '';
  for (const rawLine of trimmed.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length > longest.length) {
      longest = line;
    }
  }
  return longest;
}

/**
 * Encodes a probe to match the serialized JSON string form stored in
 * `bots_transcript_entries.entry_json` (lowercased for case-insensitive lookup).
 */
export function encodeJsonSearchFragment(probe: string): string {
  if (probe.length === 0) {
    return '';
  }
  return JSON.stringify(probe).slice(1, -1).toLowerCase();
}

/** Escapes SQL LIKE wildcards using `!` to avoid MySQL backslash-escape variance. */
export function escapeLikeWithBang(fragment: string): string {
  return fragment.replace(/[!%_]/g, '!$&');
}

export function buildTranscriptLikePattern(query: string): string | null {
  const fragment = encodeJsonSearchFragment(buildTranscriptSearchProbe(query));
  if (fragment.length === 0) {
    return null;
  }
  return `%${escapeLikeWithBang(fragment)}%`;
}

export function buildTranscriptLikeCondition(
  column: AnyMySqlColumn,
  likePattern: string,
): SQL {
  return sql`LOWER(${column}) LIKE ${likePattern} ESCAPE '!'`;
}
