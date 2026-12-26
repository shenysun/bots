import { MySqlDialect } from 'drizzle-orm/mysql-core';
import { describe, expect, it } from 'vitest';
import { botsTranscriptEntries } from '../src/db/schema.js';
import {
  buildTranscriptLikeCondition,
  buildTranscriptLikePattern,
  buildTranscriptSearchProbe,
  encodeJsonSearchFragment,
  escapeLikeWithBang,
} from '../src/repositories/transcript-search-pattern.js';

describe('transcript-search-pattern', () => {
  it('selects the full trimmed query for single-line input and longest non-empty line for multi-line input', () => {
    expect(buildTranscriptSearchProbe('  Hello World  ')).toBe('Hello World');
    expect(buildTranscriptSearchProbe('   \n\t  ')).toBe('');
    expect(
      buildTranscriptSearchProbe('short\n  longest middle line  \nend'),
    ).toBe('longest middle line');
    expect(
      buildTranscriptSearchProbe('first\r\n   \r\nsecond line\r\nthird'),
    ).toBe('second line');
    expect(buildTranscriptSearchProbe('abcd\nwxyz')).toBe('abcd');
  });

  it('encodes quotes, backslashes, wildcards, control chars, and CJK into lowercase JSON fragments', () => {
    expect(encodeJsonSearchFragment('"npm test"')).toBe('\\"npm test\\"');
    expect(encodeJsonSearchFragment('C:\\work\\App')).toBe('c:\\\\work\\\\app');
    expect(encodeJsonSearchFragment('100%_!done')).toBe('100%_!done');
    expect(encodeJsonSearchFragment('项目复盘清单')).toBe('项目复盘清单');
    expect(encodeJsonSearchFragment('col1\tCol2')).toBe('col1\\tcol2');
    expect(encodeJsonSearchFragment('')).toBe('');
  });

  it('escapes !, %, and _ with ! and builds bounded LIKE patterns', () => {
    expect(escapeLikeWithBang('100%_!done')).toBe('100!%!_!!done');
    expect(buildTranscriptLikePattern('"npm test"')).toBe('%\\"npm test\\"%');
    expect(buildTranscriptLikePattern('C:\\work')).toBe('%c:\\\\work%');
    expect(buildTranscriptLikePattern('50% off_now!')).toBe(
      '%50!% off!_now!!%',
    );
    expect(buildTranscriptLikePattern('项目复盘')).toBe('%项目复盘%');
    expect(
      buildTranscriptLikePattern('hi\nRun "npm test" in C:\\work\nok'),
    ).toBe('%run \\"npm test\\" in c:\\\\work%');
    expect(buildTranscriptLikePattern('   ')).toBeNull();
  });

  it('produces a parameterized Drizzle MySQL LIKE ... ESCAPE ! predicate with exact bindings', () => {
    const dialect = new MySqlDialect();

    const quotePattern = buildTranscriptLikePattern('"npm test"')!;
    const quoteQuery = dialect.sqlToQuery(
      buildTranscriptLikeCondition(
        botsTranscriptEntries.entryJson,
        quotePattern,
      ),
    );
    expect(quoteQuery.sql).toBe(
      "LOWER(`bots_transcript_entries`.`entry_json`) LIKE ? ESCAPE '!'",
    );
    expect(quoteQuery.params).toEqual(['%\\"npm test\\"%']);

    const wildcardPattern = buildTranscriptLikePattern('C:\\work_100%!')!;
    const wildcardQuery = dialect.sqlToQuery(
      buildTranscriptLikeCondition(
        botsTranscriptEntries.entryJson,
        wildcardPattern,
      ),
    );
    expect(wildcardQuery.sql).toBe(
      "LOWER(`bots_transcript_entries`.`entry_json`) LIKE ? ESCAPE '!'",
    );
    expect(wildcardQuery.params).toEqual(['%c:\\\\work!_100!%!!%']);
  });
});
