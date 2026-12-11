import { describe, expect, it } from 'vitest';
import { parseDiff, planDiff, type ApplySnapshot } from '../src/source-edit';
import { SourceText } from '../src/source-text';

const diff = (search: string, replacement: string, line = '') =>
  `<<<<<<< SEARCH${line ? ':' + line : ''}\n${search}\n=======\n${replacement}\n>>>>>>> REPLACE`;

describe('exact source edits', () => {
  it('matches whole lines only and never relocates an incorrect explicit hint', () => {
    const source = new SourceText(' alpha\nalpha\nend');
    expect(() => planDiff(source, 1, parseDiff(diff('alpha', 'new', '1')), new Map())).toThrow(/specified line/);
    expect(() => planDiff(source, 1, parseDiff(diff('alp', 'new')), new Map())).toThrow(/not found/);
    expect(planDiff(source, 1, parseDiff(diff('alpha', 'new')), new Map()).code).toBe(' alpha\nnew\nend');
    expect(() => planDiff(new SourceText('x\nx'), 1, parseDiff(diff('x', 'y')), new Map())).toThrow(/ambiguous/);
    expect(planDiff(new SourceText('x\nx'), 1, parseDiff(diff('x', 'y', '2')), new Map()).code).toBe('x\ny');
  });

  it('preserves untouched mixed endings and original coordinates; empty replacement deletes lines', () => {
    const source = new SourceText('a\r\nb\nc\r\nd');
    const result = planDiff(source, 1, [
      { line: 4, search: 'd', replacement: 'last' },
      { line: 1, search: 'a', replacement: 'A\nB' },
      { line: 2, search: 'b', replacement: '' },
    ], new Map());
    expect(result.code).toBe('A\r\nB\r\nc\r\nlast');
    expect(source.code).toBe('a\r\nb\nc\r\nd');
    expect(() => source.lineEdit({ start_line: 1, end_line: 99 }, '')).toThrow(/Invalid line range/);
  });

  it('handles long repeated prefixes without rescanning every candidate sequence', () => {
    const source = new SourceText('a\n'.repeat(30_000) + 'b\n');
    const search = 'a\n'.repeat(15_000) + 'b';
    expect(planDiff(source, 1, [{ search, replacement: 'done' }], new Map()).code)
      .toBe('a\n'.repeat(15_000) + 'done\n');
    expect(() => planDiff(new SourceText('a\na\na'), 1, [
      { search: 'a\na', replacement: 'x' },
    ], new Map())).toThrow(/ambiguous/);
  });

  it('rejects a malformed later block, nonmarkers and empty SEARCH', () => {
    for (const text of [
      diff('a', 'b') + '\n<<<<<<< SEARCH\nlater',
      diff('a', 'b') + '\ntrailing',
      diff('', 'b'),
      '<<<<<<< SEARCH:0\na\n=======\nb\n>>>>>>> REPLACE',
      '<<<<<<< SEARCH\na\n=======\nb\n=======\nc\n>>>>>>> REPLACE',
    ]) expect(() => parseDiff(text)).toThrow();
  });

  it('rejects overlap and a missing later match before constructing any persisted output', () => {
    const source = new SourceText('a\nb\nc');
    expect(() => planDiff(source, 1, [
      { line: 1, search: 'a\nb', replacement: 'ok' }, { line: 2, search: 'b', replacement: 'bad' },
    ], new Map())).toThrow(/overlap/);
    expect(() => planDiff(source, 1, [
      { search: 'a', replacement: 'ok' }, { search: 'absent', replacement: 'bad' },
    ], new Map())).toThrow(/not found/);
    expect(source.code).toBe('a\nb\nc');
  });

  it('quotes delimiter-looking source and preserves source whitespace without decoding entities', () => {
    const source = new SourceText('=======\n <literal>&lt;\n');
    const parsed = parseDiff(diff('\\=======\n <literal>&lt;', '\\>>>>>>> REPLACE'));
    expect(planDiff(source, 1, parsed, new Map()).code).toBe('>>>>>>> REPLACE\n');
  });

  it('preserves payload trailing CR and quotes indented marker-looking lines', () => {
    expect(planDiff(new SourceText('x'), 1, parseDiff(diff('x', 'y\r')), new Map()).code).toBe('y\r');
    expect(() => planDiff(new SourceText('x'), 1, parseDiff(diff('x\r', 'y')), new Map())).toThrow(/not found/);
    expect(planDiff(new SourceText('x\r\n'), 1, parseDiff(diff('x', 'y').replace(/\n/g, '\r\n')), new Map()).code)
      .toBe('y\r\n');
    expect(planDiff(new SourceText('  =======\n'), 1, parseDiff(diff('\\  =======', '\\  >>>>>>> REPLACE')), new Map()).code)
      .toBe('  >>>>>>> REPLACE\n');
    expect(planDiff(new SourceText('\\=======\n'), 1, parseDiff(diff('\\\\=======', 'done')), new Map()).code)
      .toBe('done\n');
  });

  it('binds apply IDs to script, exact revision, range and raw content without consumption during planning', () => {
    const source = new SourceText('a\n\nb\n');
    const saved: ApplySnapshot = {
      scriptId: 1, revision: source.revision, start_line: 2, end_line: 2, raw: '\n',
    };
    const ids = new Map([['token', saved]]);
    expect(planDiff(source, 1, parseDiff(diff('[apply_id:token]', 'blank')), ids)).toMatchObject({
      code: 'a\nblank\nb\n', used: ['token'],
    });
    expect(ids.size).toBe(1);
    expect(() => planDiff(source, 1, parseDiff(diff('[apply_id:token]', 'x', '1')), ids)).toThrow(/hint disagrees/);
    expect(() => planDiff(source, 2, parseDiff(diff('[apply_id:token]', 'x')), ids)).toThrow(/another script/);
    expect(() => planDiff(new SourceText('a\n\nchanged\n'), 1, parseDiff(diff('[apply_id:token]', 'x')), ids))
      .toThrow(/source changed/);
    expect(() => planDiff(source, 1, parseDiff(diff('[apply_id:missing]', 'x')), ids)).toThrow(/missing/);
    expect(() => planDiff(source, 1, parseDiff(diff('[apply_id:token]', 'x') + '\n' + diff('[apply_id:token]', 'y')), ids))
      .toThrow(/twice/);
    expect(() => planDiff(source, 1, parseDiff(diff('prefix[apply_id:token]', 'x')), ids)).toThrow(/entire SEARCH/);
  });
});