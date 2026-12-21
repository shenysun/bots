import type {
  SessionKey,
  SessionStore,
  SessionStoreEntry,
} from '@anthropic-ai/claude-agent-sdk';
import type { BotsRepository, TranscriptEntryInsert } from '../repositories/types.js';

function normalizeSubpath(subpath: string | undefined): string {
  return subpath ?? '';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function sanitizeContentBlock(block: unknown): unknown {
  if (!isRecord(block)) {
    return block;
  }
  if (block.type === 'image' && isRecord(block.source)) {
    if (
      block.source.type === 'base64' &&
      typeof block.source.data === 'string'
    ) {
      const mediaType =
        typeof block.source.media_type === 'string'
          ? block.source.media_type
          : 'image/unknown';
      return {
        type: 'text',
        text: `<bots_image_omitted media_type="${mediaType}" />`,
      };
    }
  }
  if (block.type === 'tool_result' && Array.isArray(block.content)) {
    let changed = false;
    const nextContent = block.content.map((inner) => {
      const sanitized = sanitizeContentBlock(inner);
      if (sanitized !== inner) {
        changed = true;
      }
      return sanitized;
    });
    return changed ? { ...block, content: nextContent } : block;
  }
  return block;
}

function sanitizeEntryForPersistence(
  entry: SessionStoreEntry,
): SessionStoreEntry {
  const message = entry.message;
  if (!isRecord(message) || !Array.isArray(message.content)) {
    return entry;
  }
  let changed = false;
  const nextContent = message.content.map((block) => {
    const sanitized = sanitizeContentBlock(block);
    if (sanitized !== block) {
      changed = true;
    }
    return sanitized;
  });
  if (!changed) {
    return entry;
  }
  return {
    ...entry,
    message: {
      ...message,
      content: nextContent,
    },
  };
}

function toTranscriptInsert(entry: SessionStoreEntry): TranscriptEntryInsert {
  const sanitized = sanitizeEntryForPersistence(entry);
  const entryType =
    typeof sanitized.type === 'string' && sanitized.type.length > 0
      ? sanitized.type
      : 'unknown';
  const entryKey =
    typeof sanitized.uuid === 'string' && sanitized.uuid.length > 0
      ? sanitized.uuid
      : null;

  return {
    entryType,
    entryKey,
    entryJson: JSON.stringify(sanitized),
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
