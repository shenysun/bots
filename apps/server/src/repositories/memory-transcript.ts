import type { TranscriptEntryInsert } from './types.js';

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
