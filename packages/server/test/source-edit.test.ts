import { describe, expect, it } from 'vitest';
import { parseDiff, planDiff } from '../src/source-edit';
import { SourceText } from '../src/source-text';

const diff = (search: string, replacement: string, line = '') =>
  `<<<<<<< SEARCH${line ? ':' + line : ''}\n${search}\n=======\n${replacement}\n>>>>>>> REPLACE`;

describe('exact source edits', () => {
  it('matches whole lines only and never relocates an incorrect explicit hint', () => {
    const source = new SourceText(' alpha\nalpha\nend');
    expect(() => planDiff(source, parseDiff(diff('alpha', 'new', '1')))).toThrow(/specified line/);
    expect(() => planDiff(source, parseDiff(diff('alp', 'new')))).toThrow(/not found/);
    expect(planDiff(source, parseDiff(diff('alpha', 'new'))).code).toBe(' alpha\nnew\nend');
    expect(() => planDiff(new SourceText('x\nx'), parseDiff(diff('x', 'y')))).toThrow(/ambiguous/);
    expect(planDiff(new SourceText('x\nx'), parseDiff(diff('x', 'y', '2'))).code).toBe('x\ny');
  });

  it('preserves untouched mixed endings and original coordinates; empty replacement deletes lines', () => {
    const source = new SourceText('a\r\nb\nc\r\nd');
    const result = planDiff(source, [
      { line: 4, search: 'd', replacement: 'last' },
      { line: 1, search: 'a', replacement: 'A\nB' },
      { line: 2, search: 'b', replacement: '' },
    ]);
    expect(result.code).toBe('A\r\nB\r\nc\r\nlast');
    expect(source.code).toBe('a\r\nb\nc\r\nd');
    expect(() => source.lineEdit({ start_line: 1, end_line: 99 }, '')).toThrow(/Invalid line range/);
  });

  it('handles long repeated prefixes without rescanning every candidate sequence', () => {
    const source = new SourceText('a\n'.repeat(30_000) + 'b\n');
    const search = 'a\n'.repeat(15_000) + 'b';
    expect(planDiff(source, [{ search, replacement: 'done' }]).code)
      .toBe('a\n'.repeat(15_000) + 'done\n');
    expect(() => planDiff(new SourceText('a\na\na'), [
      { search: 'a\na', replacement: 'x' },
    ])).toThrow(/ambiguous/);
  });

  it('rejects a malformed later block, nonmarkers and empty SEARCH', () => {
    for (const text of [
      diff('a', 'b') + '\n<<<<<<< SEARCH\nlater',
      diff('a', 'b') + '\ntrailing',
      diff('', 'b'),
      '<<<<<<< SEARCH:0\na\n=======\nb\n>>>>>>> REPLACE',
      '<<<<<<< SEARCH\na\n=======\nb\n=======\nc\n>>>>>>> REPLACE',
    ]) expect(() => parseDiff(text)).toThrow();
    expect(() => parseDiff(diff('', 'b'))).toThrow(/Use line_replace/);
  });

  it('rejects overlap and a missing later match before constructing any persisted output', () => {
    const source = new SourceText('a\nb\nc');
    expect(() => planDiff(source, [
      { line: 1, search: 'a\nb', replacement: 'ok' }, { line: 2, search: 'b', replacement: 'bad' },
    ])).toThrow(/overlap/);
    expect(() => planDiff(source, [
      { search: 'a', replacement: 'ok' }, { search: 'absent', replacement: 'bad' },
    ])).toThrow(/not found/);
    expect(source.code).toBe('a\nb\nc');
  });

  it('quotes delimiter-looking source and preserves source whitespace without decoding entities', () => {
    const source = new SourceText('=======\n <literal>&lt;\n');
    const parsed = parseDiff(diff('\\=======\n <literal>&lt;', '\\>>>>>>> REPLACE'));
    expect(planDiff(source, parsed).code).toBe('>>>>>>> REPLACE\n');
  });

  it('preserves payload trailing CR and quotes indented marker-looking lines', () => {
    expect(planDiff(new SourceText('x'), parseDiff(diff('x', 'y\r'))).code).toBe('y\r');
    expect(() => planDiff(new SourceText('x'), parseDiff(diff('x\r', 'y')))).toThrow(/not found/);
    expect(planDiff(new SourceText('x\r\n'), parseDiff(diff('x', 'y').replace(/\n/g, '\r\n'))).code)
      .toBe('y\r\n');
    expect(planDiff(new SourceText('  =======\n'), parseDiff(diff('\\  =======', '\\  >>>>>>> REPLACE'))).code)
      .toBe('  >>>>>>> REPLACE\n');
    expect(planDiff(new SourceText('\\=======\n'), parseDiff(diff('\\\\=======', 'done'))).code)
      .toBe('done\n');
  });

  it('treats former ID markers as ordinary exact source text', () => {
    const marker = '[apply_id:token]';
    expect(planDiff(new SourceText(`${marker}\n`), parseDiff(diff(marker, 'literal'))).code).toBe('literal\n');
    expect(() => planDiff(new SourceText('other\n'), parseDiff(diff(marker, 'literal')))).toThrow(/not found/);
  });
});