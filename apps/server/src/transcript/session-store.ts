import type {
  SessionKey,
  SessionStore,
  SessionStoreEntry,
} from '@anthropic-ai/claude-agent-sdk';
import type { BotsRepository, TranscriptEntryInsert } from '../repositories/types.js';

function normalizeSubpath(subpath: string | undefined): string {
  return subpath ?? '';
}

function toTranscriptInsert(entry: SessionStoreEntry): TranscriptEntryInsert {
  const entryType =
    typeof entry.type === 'string' && entry.type.length > 0
      ? entry.type
      : 'unknown';
  const entryKey =
    typeof entry.uuid === 'string' && entry.uuid.length > 0 ? entry.uuid : null;

  return {
    entryType,
    entryKey,
    entryJson: JSON.stringify(entry),
  };
}

/** `projectKey` under which the host itself appends transcript entries. */
export const HOST_TRANSCRIPT_PROJECT_KEY = 'bots-projection';

/**
 * In-process implementation of the Claude Agent SDK `SessionStore` backed by
 * `BotsRepository` (`MySqlBotsRepository` or `InMemoryBotsRepository`).
 *
 * `projectKey` is recorded as provenance on `append` but intentionally excluded
 * from `load` / `listSubkeys` / `delete` filters so that sessions resume cleanly
 * across ephemeral temp-dir remounts.
 */
export class BotsSessionStore implements SessionStore {
  private appendTail: Promise<void> = Promise.resolve();

  constructor(private readonly repository: BotsRepository) {}

  async append(key: SessionKey, entries: SessionStoreEntry[]): Promise<void> {
    if (entries.length === 0) {
      return;
    }

    const prepared = entries.map(toTranscriptInsert);
    const subpath = normalizeSubpath(key.subpath);

    const run = this.appendTail.then(async () => {
      await this.repository.appendTranscriptEntries({
        projectKey: key.projectKey,
        sessionId: key.sessionId,
        subpath,
        entries: prepared,
      });
    });

    this.appendTail = run.then(
      () => undefined,
      () => undefined,
    );

    await run;
  }

  /** Resolves once every `append` started before it has been written. */
  async settle(): Promise<void> {
    await this.appendTail;
  }

  async load(key: SessionKey): Promise<SessionStoreEntry[] | null> {
    const rawEntries = await this.repository.loadTranscriptEntries({
      sessionId: key.sessionId,
      subpath: normalizeSubpath(key.subpath),
    });

    if (rawEntries === null) {
      return null;
    }

    return rawEntries.map((raw) => JSON.parse(raw) as SessionStoreEntry);
  }

  async loadMainTranscript(
    sessionId: string,
  ): Promise<SessionStoreEntry[] | null> {
    return this.load({
      projectKey: HOST_TRANSCRIPT_PROJECT_KEY,
      sessionId,
    });
  }

  async listSessions(
    projectKey: string,
  ): Promise<Array<{ sessionId: string; mtime: number }>> {
    return this.repository.listTranscriptSessions(projectKey);
  }

  async delete(key: SessionKey): Promise<void> {
    await this.repository.deleteTranscriptEntries({
      sessionId: key.sessionId,
      subpath: normalizeSubpath(key.subpath),
    });
  }

  async listSubkeys(key: {
    projectKey: string;
    sessionId: string;
  }): Promise<string[]> {
    return this.repository.listTranscriptSubkeys(key.sessionId);
  }
}
