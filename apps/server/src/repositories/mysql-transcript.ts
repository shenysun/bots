import { and, asc, desc, eq, inArray, ne, or, sql } from 'drizzle-orm';
import type { MySql2Database } from 'drizzle-orm/mysql2';
import { botsTranscriptEntries } from '../db/schema.js';
import {
  buildTranscriptLikeCondition,
  buildTranscriptLikePattern,
} from './transcript-search-pattern.js';
import type {
  FindCandidateTranscriptSessionsInput,
  FindCandidateTranscriptSessionsResult,
  TranscriptEntryInsert,
  TranscriptSearchTarget,
} from './types.js';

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

  async findCandidateSessions(
    input: FindCandidateTranscriptSessionsInput,
  ): Promise<FindCandidateTranscriptSessionsResult> {
    if (input.targets.length === 0 || input.limit <= 0) {
      return { sessions: [], truncated: false };
    }
    const likePattern = buildTranscriptLikePattern(input.query);
    if (likePattern === null) {
      return { sessions: [], truncated: false };
    }
    const deduped: TranscriptSearchTarget[] = [];
    const seen = new Set<string>();
    for (const target of input.targets) {
      const key = JSON.stringify([target.sessionId, target.subpath]);
      if (!seen.has(key)) {
        seen.add(key);
        deduped.push(target);
      }
    }
    const targetConditions = deduped.map((target) =>
      and(
        eq(botsTranscriptEntries.sessionId, target.sessionId),
        eq(botsTranscriptEntries.subpath, target.subpath),
      ),
    );
    const targetFilter =
      targetConditions.length === 1
        ? targetConditions[0]
        : or(...targetConditions);

    const rows = await this.db
      .select({
        sessionId: botsTranscriptEntries.sessionId,
        subpath: botsTranscriptEntries.subpath,
      })
      .from(botsTranscriptEntries)
      .where(
        and(
          targetFilter,
          inArray(botsTranscriptEntries.entryType, ['user', 'assistant']),
          buildTranscriptLikeCondition(
            botsTranscriptEntries.entryJson,
            likePattern,
          ),
        ),
      )
      .groupBy(botsTranscriptEntries.sessionId, botsTranscriptEntries.subpath)
      .orderBy(desc(sql`MAX(${botsTranscriptEntries.id})`))
      .limit(input.limit + 1);

    const truncated = rows.length > input.limit;
    return {
      sessions: (truncated ? rows.slice(0, input.limit) : rows).map((row) => ({
        sessionId: row.sessionId,
        subpath: row.subpath,
      })),
      truncated,
    };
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
