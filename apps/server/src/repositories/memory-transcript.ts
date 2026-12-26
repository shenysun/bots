import {
  buildTranscriptSearchProbe,
  encodeJsonSearchFragment,
} from './transcript-search-pattern.js';
import type {
  FindCandidateTranscriptSessionsInput,
  FindCandidateTranscriptSessionsResult,
  TranscriptEntryInsert,
} from './types.js';

interface StoredTranscriptRow {
  id: number;
  projectKey: string;
  sessionId: string;
  subpath: string;
  entryType: string;
  entryKey: string | null;
  entryJson: string;
  createdAtMs: number;
}

/** In-memory transcript store, mirroring `MySqlTranscriptHelpers`. */
export class InMemoryTranscriptStore {
  private readonly rows: StoredTranscriptRow[] = [];
  private readonly identityKeys = new Set<string>();
  private nextId = 1;

  appendEntries(input: {
    projectKey: string;
    sessionId: string;
    subpath: string;
    entries: TranscriptEntryInsert[];
  }): void {
    const nowMs = Date.now();
    for (const entry of input.entries) {
      if (entry.entryKey !== null) {
        const identityKey = JSON.stringify([
          input.sessionId,
          input.subpath,
          entry.entryKey,
        ]);
        if (this.identityKeys.has(identityKey)) {
          continue;
        }
        this.identityKeys.add(identityKey);
      }
      this.rows.push({
        id: this.nextId++,
        projectKey: input.projectKey,
        sessionId: input.sessionId,
        subpath: input.subpath,
        entryType: entry.entryType,
        entryKey: entry.entryKey,
        entryJson: entry.entryJson,
        createdAtMs: nowMs,
      });
    }
  }

  loadEntries(input: {
    sessionId: string;
    subpath: string;
  }): string[] | null {
    const matched = this.rows
      .filter(
        (row) =>
          row.sessionId === input.sessionId && row.subpath === input.subpath,
      )
      .sort((a, b) => a.id - b.id);
    if (matched.length === 0) {
      return null;
    }
    return matched.map((row) => row.entryJson);
  }

  listSubkeys(sessionId: string): string[] {
    const subkeys = new Set<string>();
    for (const row of this.rows) {
      if (row.sessionId === sessionId && row.subpath !== '') {
        subkeys.add(row.subpath);
      }
    }
    return [...subkeys].sort((a, b) => a.localeCompare(b));
  }

  listSessions(
    projectKey: string,
  ): Array<{ sessionId: string; mtime: number }> {
    const mtimeBySession = new Map<string, number>();
    for (const row of this.rows) {
      if (row.projectKey === projectKey && row.subpath === '') {
        const prev = mtimeBySession.get(row.sessionId) ?? 0;
        if (row.createdAtMs > prev) {
          mtimeBySession.set(row.sessionId, row.createdAtMs);
        }
      }
    }
    return [...mtimeBySession.entries()].map(([sessionId, mtime]) => ({
      sessionId,
      mtime,
    }));
  }

  findCandidateSessions(
    input: FindCandidateTranscriptSessionsInput,
  ): FindCandidateTranscriptSessionsResult {
    if (input.targets.length === 0 || input.limit <= 0) {
      return { sessions: [], truncated: false };
    }
    const fragment = encodeJsonSearchFragment(
      buildTranscriptSearchProbe(input.query),
    );
    if (fragment.length === 0) {
      return { sessions: [], truncated: false };
    }
    const targetKeys = new Set(
      input.targets.map((t) => JSON.stringify([t.sessionId, t.subpath])),
    );
    const maxIdByTarget = new Map<
      string,
      { sessionId: string; subpath: string; maxId: number }
    >();
    for (const row of this.rows) {
      if (row.entryType !== 'user' && row.entryType !== 'assistant') {
        continue;
      }
      const key = JSON.stringify([row.sessionId, row.subpath]);
      if (!targetKeys.has(key)) {
        continue;
      }
      if (!row.entryJson.toLowerCase().includes(fragment)) {
        continue;
      }
      const prev = maxIdByTarget.get(key);
      if (!prev || row.id > prev.maxId) {
        maxIdByTarget.set(key, {
          sessionId: row.sessionId,
          subpath: row.subpath,
          maxId: row.id,
        });
      }
    }
    const sorted = [...maxIdByTarget.values()].sort(
      (a, b) => b.maxId - a.maxId,
    );
    const truncated = sorted.length > input.limit;
    return {
      sessions: (truncated ? sorted.slice(0, input.limit) : sorted).map(
        ({ sessionId, subpath }) => ({ sessionId, subpath }),
      ),
      truncated,
    };
  }

  deleteEntries(input: { sessionId: string; subpath: string }): void {
    for (let i = this.rows.length - 1; i >= 0; i -= 1) {
      const row = this.rows[i];
      if (
        row &&
        row.sessionId === input.sessionId &&
        row.subpath === input.subpath
      ) {
        if (row.entryKey !== null) {
          this.identityKeys.delete(
            JSON.stringify([row.sessionId, row.subpath, row.entryKey]),
          );
        }
        this.rows.splice(i, 1);
      }
    }
  }
}
