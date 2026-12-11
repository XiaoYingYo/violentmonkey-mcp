import { describe, expect, it } from 'vitest';
import { fixture } from './source-fixture';

describe('source tools over the actual MCP adapter', () => {
  it('returns one numbered text source with runtime identity, not duplicated JSON', async () => {
    const f = await fixture();
    const response = await f.call('scripts_get', { id: 1, start_line: 4, end_line: 5 });
    expect(response.isError).not.toBe(true);
    expect(response.structuredContent).toBeUndefined();
    expect(response.text).toContain('Script ID: 1\nEnabled: true\nRevision: ');
    expect(response.text).toContain('Lines: 4-5 of 5\n\n4 | const x = 1;\n5 | const x2 = 2;');
    const tool = (await f.client.listTools()).tools.find(tool => tool.name === 'scripts_get')!;
    expect(tool.outputSchema).toBeUndefined();
    expect((await f.call('scripts_get', { id: 1, start_line: 0 })).isError).toBe(true);
    expect((await f.call('scripts_get', { id: 1, start_line: 99 })).isError).toBe(true);
    expect((await f.call('scripts_get', { id: 1, extra: true })).isError).toBe(true);
  });

  it('advertises direct short edits and optional ID workflow in actual tool descriptions', async () => {
    const f = await fixture();
    const tools = new Map((await f.client.listTools()).tools.map(tool => [tool.name, tool]));
    expect(tools.get('apply_diff')?.description).toContain('Prefer a single direct call for short edits');
    expect(tools.get('apply_diff')?.description).toContain('never guess');
    expect(tools.get('apply_diff')?.description).toContain('gen_apply_id');
    expect(tools.get('apply_diff')?.description).toContain('expected_revision');
    expect(tools.get('gen_apply_id')?.description).toContain('Optional helper for long or cumbersome SEARCH ranges');
    expect(tools.get('gen_apply_id')?.description).toContain('[apply_id:ID] alone in the SEARCH body');
    expect(tools.get('scripts_get')?.description).toContain('no apply ID is required');
    expect(tools.get('scripts_get')?.description).toContain('By default, return the complete source');
    expect(f.writes).toEqual([]);
  });

  it('defaults to complete source and retains optional focused line ranges', async () => {
    const f = await fixture({ code: Array.from({ length: 1000 }, (_, i) => `line${i + 1}`).join('\n') });
    const first = await f.call('scripts_get', { id: 1 });
    expect(first.isError).not.toBe(true);
    expect(first.text).toContain('Lines: 1-1000 of 1000');
    expect(first.text).toContain('201 | line201');
    expect(first.text).toContain('1000 | line1000');
    expect((await f.call('scripts_get', { id: 1, start_line: 2, end_line: 3 })).text)
      .toContain('Lines: 2-3 of 1000\n\n2 | line2\n3 | line3');
    expect((await f.call('scripts_get', { id: 1, start_line: 999 })).text)
      .toContain('999 | line999\n1000 | line1000');
  });

  it('returns match locations in original coordinates and preserves capture values', async () => {
    const f = await fixture({ code: 'prefix\n😀 a1 a2\r\nlast\n' });
    const response = await f.call('regex_search', { id: 1, pattern: '(a)(\\d)', max_results: 1 });
    expect(response.isError).not.toBe(true);
    expect(response.structuredContent).toBeUndefined();
    expect(response.text).toContain('Match: 2:3-2:5');
    expect(response.text).toContain('Captures: ["a","1"]');
    expect(response.text).toContain('Truncated: true');
    expect(f.writes).toEqual([]);
  });

  it('searches complete source with context clamped to its boundaries', async () => {
    const f = await fixture({ code: 'hit first\nmiddle\nhit last\n' });
    const response = await f.call('regex_search', {
      id: 1, pattern: '^hit.*$', flags: 'm', context_before: 20, context_after: 20,
    });
    expect(response.isError).not.toBe(true);
    expect(response.text).toContain('Matches returned: 2\nTruncated: false');
    expect(response.text).toContain('Match: 1:0-1:9');
    expect(response.text).toContain('Match: 3:0-3:8');
    expect(response.text).toContain('1 | hit first\n2 | middle\n3 | hit last');
    expect(f.writes).toEqual([]);
  });

  it('omits removed search inputs from the advertised schema and rejects them', async () => {
    const f = await fixture();
    const tool = (await f.client.listTools()).tools.find(tool => tool.name === 'regex_search')!;
    expect(Object.keys(tool.inputSchema.properties!)).toEqual([
      'id', 'pattern', 'flags', 'literal', 'context_before', 'context_after', 'max_results',
    ]);
    expect(tool.description).toContain('Search the complete source');
    expect(tool.description).toContain('No execution timeout is imposed');
    for (const key of ['start_line', 'end_line', 'timeout_ms']) {
      expect((await f.call('regex_search', { id: 1, pattern: '.', [key]: 1 })).isError).toBe(true);
    }
    expect(f.writes).toEqual([]);
  });

  it('generates all requested IDs only after validating every range', async () => {
    const f = await fixture();
    const result = await f.call('gen_apply_id', { id: 1, ranges: [{ start_line: 4, end_line: 4 }] });
    expect(result.isError).not.toBe(true);
    expect(result.text).toMatch(/apply_diff_id: [a-f0-9-]{36}/);
    expect(result.text).toContain('4 | const x = 1;');
    expect((await f.call('gen_apply_id', { id: 1, ranges: [
      { start_line: 4, end_line: 4 }, { start_line: 9, end_line: 9 },
    ] })).isError).toBe(true);
    expect(f.writes).toEqual([]);
  });

  it('does not enable derived tools when scripts_get is unsupported', async () => {
    const f = await fixture();
    f.connectExtension(['scripts_write']);
    const names = (await f.client.listTools()).tools.map(tool => tool.name);
    expect(names).not.toContain('gen_apply_id');
    expect(names).not.toContain('regex_search');
    expect((await f.call('regex_search', { id: 1, pattern: '.' })).isError).toBe(true);
  });

  it('keeps discovery available in read-only mode without source mutations', async () => {
    const f = await fixture({ readonly: true });
    const names = (await f.client.listTools()).tools.map(tool => tool.name);
    expect(names).toContain('scripts_get');
    expect(names).toContain('regex_search');
    expect(names).not.toContain('scripts_write');
    expect(names).not.toContain('apply_diff');
    expect(names).not.toContain('line_replace');
    expect((await f.call('line_replace', { id: 1, expected_revision: 'a'.repeat(64), blocks: [
      { start_line: 1, end_line: 1, content: 'x' },
    ] })).isError).toBe(true);
    expect(f.writes).toEqual([]);
  });
});