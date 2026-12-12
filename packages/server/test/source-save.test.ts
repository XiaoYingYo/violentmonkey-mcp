import { describe, expect, it } from 'vitest';
import { fixture } from './source-fixture';

const revision = (text: string) => /Revision: ([a-f0-9]{64})/.exec(text)![1]!;

describe('server-rechecked source saves through the original extension API', () => {
  it('validates all original-coordinate line blocks then dispatches one existing scripts_write', async () => {
    const f = await fixture();
    const before = f.code;
    const read = await f.call('scripts_get', { id: 1 });
    const result = await f.call('line_replace', {
      id: 1, expected_revision: revision(read.text),
      blocks: [
        { start_line: 5, end_line: 5, content: 'const x2 = 20;' },
        { start_line: 4, end_line: 4, content: 'const x = 10;' },
      ],
    });
    expect(result.isError).not.toBe(true);
    expect(result.text).toContain('Status: saved');
    expect(result.text).toContain('Tab reload: not requested');
    expect(f.writes).toEqual([{ id: 1, code: before.replace('= 1;', '= 10;').replace('= 2;', '= 20;') }]);
    expect(result.text).toContain('Save guard: pre-save re-read only; not atomic');
    expect(f.code).toContain('const x = 10;\nconst x2 = 20;');
  });

  it('rejects stale revisions, overlap, missing or malformed later blocks before dispatch', async () => {
    const f = await fixture();
    const read = await f.call('scripts_get', { id: 1 });
    const original = f.code;
    const expected_revision = revision(read.text);
    for (const blocks of [
      [{ start_line: 4, end_line: 5, content: 'x' }, { start_line: 5, end_line: 5, content: 'y' }],
      [{ start_line: 4, end_line: 4, content: 'x' }, { start_line: 100, end_line: 100, content: 'y' }],
      [{ start_line: 4, end_line: 4, content: 'x' }, { start_line: 5, content: 'y' }],
    ]) expect((await f.call('line_replace', { id: 1, expected_revision, blocks })).isError).toBe(true);
    expect((await f.call('apply_diff', {
      id: 1, expected_revision, edits: [{ old: 'const x = 1;', new: 'ok' }, { old: 'missing', new: 'bad' }],
    })).isError).toBe(true);
    f.code += '// changed externally\n';
    for (const name of ['apply_diff', 'line_replace']) {
      expect((await f.call(name, {
        id: 1, expected_revision,
        ...name === 'apply_diff'
          ? { edits: [{ old: 'const x = 1;', new: 'bad' }] }
          : { blocks: [{ start_line: 4, end_line: 4, content: 'bad' }] },
      })).text).toContain('revision changed');
    }
    expect(f.writes).toEqual([]);
    expect(f.code).toBe(original + '// changed externally\n');
  });

  it('saves an exact literal no-op without requiring temporary IDs', async () => {
    const f = await fixture();
    const read = await f.call('scripts_get', { id: 1 });
    const result = await f.call('apply_diff', {
      id: 1, expected_revision: revision(read.text), edits: [{ old: 'const x = 1;', new: 'const x = 1;' }],
    });
    expect(result.text).toContain('Changed: false');
    expect(result.isError).not.toBe(true);
    expect(f.writes).toHaveLength(1);
  });

  it('allows a corrected batch after failed planning without writing the failed batch', async () => {
    const f = await fixture();
    const read = await f.call('scripts_get', { id: 1 });
    const expected_revision = revision(read.text);
    const edit = { old: 'const x = 1;', new: 'const x = 3;' };
    expect((await f.call('apply_diff', {
      id: 1, expected_revision, edits: [edit, { old: 'absent', new: 'bad' }],
    })).isError).toBe(true);
    expect(f.writes).toHaveLength(0);
    expect((await f.call('apply_diff', { id: 1, expected_revision, edits: [edit] })).isError).not.toBe(true);
    expect(f.writes).toHaveLength(1);
  });

  it('rejects in-flight edits if the extension reconnects even with equal source', async () => {
    const f = await fixture();
    const read = await f.call('scripts_get', { id: 1 });
    const epoch = f.session.epoch;
    // Replace the connection during the final pre-save read.
    f.control.beforeRead = count => { if (count === 3) f.connectExtension(); };
    const result = await f.call('apply_diff', {
      id: 1, expected_revision: revision(read.text), edits: [{ old: 'const x = 1;', new: 'new' }],
    });
    expect(result.isError).toBe(true);
    expect(result.text).toContain('connection was replaced');
    expect(f.session.epoch).toBeGreaterThan(epoch);
    expect(f.writes).toEqual([]);
    await expect(f.session.callTool('scripts_write', { id: 1, code: 'bad' }, epoch)).rejects.toThrow(/connection changed/);
  });

  it('works with the original extension response and sends no new extension fields', async () => {
    const f = await fixture();
    const read = await f.call('scripts_get', { id: 1 });
    const result = await f.call('apply_diff', {
      id: 1, expected_revision: revision(read.text), edits: [{ old: 'const x = 1;', new: 'const x = 3;' }],
    });
    expect(result.isError).not.toBe(true);
    expect(f.writes).toHaveLength(1);
    expect(Object.keys(f.writes[0] as object).sort()).toEqual(['code', 'id']);
  });

  it('rejects source changes discovered by the final pre-save re-read', async () => {
    for (const name of ['apply_diff', 'line_replace']) {
      const f = await fixture();
      const read = await f.call('scripts_get', { id: 1 });
      const external = f.code + '// external\n';
      // One public read, then edit-planning read, then final pre-save read.
      f.control.beforeRead = count => { if (count === 3) f.code = external; };
      const result = await f.call(name, {
        id: 1, expected_revision: revision(read.text),
        ...name === 'apply_diff'
          ? { edits: [{ old: 'const x = 1;', new: 'new' }] }
          : { blocks: [{ start_line: 4, end_line: 4, content: 'new' }] },
      });
      expect(result.isError).toBe(true);
      expect(result.text).toContain('changed during edit planning');
      expect(f.code).toBe(external);
      expect(f.writes).toEqual([]);
    }
  });

  it('explicitly acknowledges the accepted concurrent overwrite window after final re-read', async () => {
    const f = await fixture();
    const read = await f.call('scripts_get', { id: 1 });
    const planned = f.code.replace('const x = 1;', 'const x = 9;');
    f.control.beforeWrite = () => { f.code += '// concurrent browser edit\n'; };
    const result = await f.call('line_replace', {
      id: 1, expected_revision: revision(read.text), blocks: [{ start_line: 4, end_line: 4, content: 'const x = 9;' }],
    });
    expect(result.isError).not.toBe(true);
    expect(result.text).toContain('not atomic');
    expect(f.code).toBe(planned);
    expect(f.writes).toHaveLength(1);
  });

  it('blocks simultaneous edits of the same script while a no-op save is pending', async () => {
    const f = await fixture();
    const read = await f.call('scripts_get', { id: 1 });
    let release!: () => void;
    f.control.delayWrite = new Promise<void>(resolve => { release = resolve; });
    const args = {
      id: 1, expected_revision: revision(read.text), edits: [{ old: 'const x = 1;', new: 'const x = 1;' }],
    };
    const first = f.call('apply_diff', args);
    const second = await f.call('apply_diff', args);
    expect(second.isError).toBe(true);
    expect(second.text).toContain('in progress');
    release();
    expect((await first).isError).not.toBe(true);
    expect(f.writes).toHaveLength(1);
  });

  it('reports uncertain feedback without automatically replaying a dispatched save', async () => {
    const f = await fixture();
    const read = await f.call('scripts_get', { id: 1 });
    const args = {
      id: 1, expected_revision: revision(read.text), edits: [{ old: 'const x = 1;', new: 'const x = 3;' }],
    };
    f.control.failAfterWrite = true;
    const result = await f.call('apply_diff', args);
    expect(result.isError).toBe(true);
    expect(result.text).toContain('outcome may be uncertain');
    expect(result.text).toContain('Re-read before any retry');
    expect(f.code).toContain('const x = 3;');
    expect(f.writes).toHaveLength(1);
  });

  it('persists both reviewer blank-line examples exactly through the actual MCP adapter', async () => {
    for (const eol of ['\n', '\r\n']) {
      for (const [replacement, expected] of [
        [`b${eol}`, `a${eol}b${eol}${eol}c${eol}`],
        ['', `a${eol}${eol}c${eol}`],
      ]) {
        const f = await fixture({ code: `a${eol}b${eol}c${eol}` });
        const read = await f.call('scripts_get', { id: 1 });
        const result = await f.call('apply_diff', {
          id: 1, expected_revision: revision(read.text), edits: [{ old: 'b', new: replacement! }],
        });
        expect(result.isError).not.toBe(true);
        expect(result.text).toContain('Changed: true');
        expect(f.code).toBe(expected);
        expect(f.writes).toEqual([{ id: 1, code: expected }]);
        const after = await f.call('scripts_get', { id: 1 });
        expect(revision(result.text)).toBe(revision(after.text));
      }
    }
  });

  it('round-trips JSON quotes, backslashes and literal replacement tokens without extra unescaping', async () => {
    const old = 'const s = "C:\\\\tmp\\\\n";';
    const replacement = "\"quoted\"\\literal\\n$&$`$'$$\r\n";
    const f = await fixture({ code: old });
    const read = await f.call('scripts_get', { id: 1 });
    const result = await f.call('apply_diff', JSON.parse(JSON.stringify({
      id: 1, expected_revision: revision(read.text), edits: [{ old, new: replacement }],
    })));
    expect(result.isError).not.toBe(true);
    expect(f.code).toBe(replacement);
    expect(f.writes).toHaveLength(1);
  });

  it('rejects ambiguous or overlapping batches before saving, and saves replaceAll once', async () => {
    const f = await fixture({ code: 'foo foo end' });
    const read = await f.call('scripts_get', { id: 1 });
    const expected_revision = revision(read.text);
    for (const edits of [
      [{ old: 'end', new: 'ok' }, { old: 'foo', new: 'bar' }],
      [{ old: 'foo', new: 'bar', replaceAll: true }, { old: 'foo end', new: 'bad' }],
      [{ old: 'end', new: 'ok' }, { old: 'ok', new: 'bad' }],
    ]) expect((await f.call('apply_diff', { id: 1, expected_revision, edits })).isError).toBe(true);
    expect(f.writes).toEqual([]);
    const result = await f.call('apply_diff', {
      id: 1, expected_revision, edits: [{ old: 'foo', new: 'bar', replaceAll: true }, { old: 'end', new: 'done' }],
    });
    expect(result.isError).not.toBe(true);
    expect(f.code).toBe('bar bar done');
    expect(f.writes).toEqual([{ id: 1, code: 'bar bar done' }]);
  });
});