import { and, asc, eq, ne, sql } from 'drizzle-orm';
import type { MySql2Database } from 'drizzle-orm/mysql2';
import { botsTranscriptEntries } from '../db/schema.js';
import type { TranscriptEntryInsert } from './types.js';

export class MySqlTranscriptHelpers {
  constructor(private readonly db: MySql2Database) {}

  async appendEntries(input: {
    projectKey: string;
    sessionId: string;
    subpath: string;
    entries: TranscriptEntryInsert[];
  }): Promise<void> {
    if (input.entries.length === 0) {
      return;
    }
    const now = new Date();
    await this.db.transaction(async (tx) => {
      for (const entry of input.entries) {
        await tx
          .insert(botsTranscriptEntries)
          .values({
            projectKey: input.projectKey,
            sessionId: input.sessionId,
            subpath: input.subpath,
            entryType: entry.entryType,
            entryKey: entry.entryKey,
            entryJson: entry.entryJson,
            createdAt: now,
          })
          .onDuplicateKeyUpdate({
            set: {
              entryJson: sql`entry_json`,
            },
          });
      }
    });
  }

  async loadEntries(input: {
    sessionId: string;
    subpath: string;
  }): Promise<string[] | null> {
    const rows = await this.db
      .select({ entryJson: botsTranscriptEntries.entryJson })
      .from(botsTranscriptEntries)
      .where(
        and(
          eq(botsTranscriptEntries.sessionId, input.sessionId),
          eq(botsTranscriptEntries.subpath, input.subpath),
        ),
      )
      .orderBy(asc(botsTranscriptEntries.id));

    if (rows.length === 0) {
      return null;
    }
    return rows.map((row) => row.entryJson);
  }

  async listSubkeys(sessionId: string): Promise<string[]> {
    const rows = await this.db
      .selectDistinct({ subpath: botsTranscriptEntries.subpath })
      .from(botsTranscriptEntries)
      .where(
        and(
          eq(botsTranscriptEntries.sessionId, sessionId),
          ne(botsTranscriptEntries.subpath, ''),
        ),
      )
      .orderBy(asc(botsTranscriptEntries.subpath));
    return rows.map((row) => row.subpath);
  }

  async listSessions(
    projectKey: string,
  ): Promise<Array<{ sessionId: string; mtime: number }>> {
    const rows = await this.db
      .select({
        sessionId: botsTranscriptEntries.sessionId,
        maxCreatedAt: sql<Date>`MAX(${botsTranscriptEntries.createdAt})`,
      })
      .from(botsTranscriptEntries)
      .where(
        and(
          eq(botsTranscriptEntries.projectKey, projectKey),
          eq(botsTranscriptEntries.subpath, ''),
        ),
      )
      .groupBy(botsTranscriptEntries.sessionId);

    return rows.map((row) => ({
      sessionId: row.sessionId,
      mtime:
        row.maxCreatedAt instanceof Date
          ? Math.floor(row.maxCreatedAt.getTime())
          : Math.floor(new Date(row.maxCreatedAt).getTime()),
    }));
  }

  async deleteEntries(input: {
    sessionId: string;
    subpath: string;
  }): Promise<void> {
    await this.db
      .delete(botsTranscriptEntries)
      .where(
        and(
          eq(botsTranscriptEntries.sessionId, input.sessionId),
          eq(botsTranscriptEntries.subpath, input.subpath),
        ),
      );
  }
}
