import { describe, expect, it } from 'vitest';
import { fixture } from './source-fixture';

const revision = (text: string) => /Revision: ([a-f0-9]{64})/.exec(text)![1]!;
const applyId = (text: string) => /apply_diff_id: ([a-f0-9-]{36})/.exec(text)![1]!;
const diff = (search: string, content: string, line = '') =>
  `<<<<<<< SEARCH${line ? ':' + line : ''}\n${search}\n=======\n${content}\n>>>>>>> REPLACE`;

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
      id: 1, expected_revision, diff: diff('const x = 1;', 'ok') + '\n' + diff('missing', 'bad'),
    })).isError).toBe(true);
    f.code += '// changed externally\n';
    expect((await f.call('line_replace', {
      id: 1, expected_revision, blocks: [{ start_line: 4, end_line: 4, content: 'bad' }],
    })).text).toContain('revision changed');
    expect(f.writes).toEqual([]);
    expect(f.code).toBe(original + '// changed externally\n');
  });

  it('consumes a saved apply ID even for no-ops and prevents replay', async () => {
    const f = await fixture();
    const ids = await f.call('gen_apply_id', { id: 1, ranges: [{ start_line: 4, end_line: 4 }] });
    const args = {
      id: 1, expected_revision: revision(ids.text),
      diff: diff(`[apply_id:${applyId(ids.text)}]`, 'const x = 1;'),
    };
    const first = await f.call('apply_diff', args);
    expect(first.text).toContain('Changed: false');
    expect(first.isError).not.toBe(true);
    expect((await f.call('apply_diff', args)).text).toContain('missing, consumed');
    expect(f.writes).toHaveLength(1);
  });

  it('does not consume IDs on failed planning and rejects cross-script use', async () => {
    const f = await fixture();
    const ids = await f.call('gen_apply_id', { id: 1, ranges: [{ start_line: 4, end_line: 4 }] });
    const expected_revision = revision(ids.text);
    const body = diff(`[apply_id:${applyId(ids.text)}]`, 'const x = 3;');
    expect((await f.call('apply_diff', {
      id: 1, expected_revision, diff: body + '\n' + diff('absent', 'bad'),
    })).isError).toBe(true);
    expect((await f.call('apply_diff', { id: 2, expected_revision, diff: body })).isError).toBe(true);
    expect(f.writes).toHaveLength(0);
    expect((await f.call('apply_diff', { id: 1, expected_revision, diff: body })).isError).not.toBe(true);
    expect(f.writes).toHaveLength(1);
  });

  it('invalidates IDs when the extension connection is replaced even with equal source', async () => {
    const f = await fixture();
    const ids = await f.call('gen_apply_id', { id: 1, ranges: [{ start_line: 4, end_line: 4 }] });
    const epoch = f.session.epoch;
    f.connectExtension();
    expect(f.session.epoch).toBeGreaterThan(epoch);
    const result = await f.call('apply_diff', {
      id: 1, expected_revision: revision(ids.text), diff: diff(`[apply_id:${applyId(ids.text)}]`, 'new'),
    });
    expect(result.isError).toBe(true);
    expect(result.text).toContain('missing, consumed');
    expect(f.writes).toEqual([]);
    await expect(f.session.callTool('scripts_write', { id: 1, code: 'bad' }, epoch)).rejects.toThrow(/connection changed/);
  });

  it('works with the original extension response and sends no new extension fields', async () => {
    const f = await fixture();
    const read = await f.call('scripts_get', { id: 1 });
    const result = await f.call('apply_diff', {
      id: 1, expected_revision: revision(read.text), diff: diff('const x = 1;', 'const x = 3;'),
    });
    expect(result.isError).not.toBe(true);
    expect(f.writes).toHaveLength(1);
    expect(Object.keys(f.writes[0] as object).sort()).toEqual(['code', 'id']);
  });

  it('rejects source changes discovered by the final pre-save re-read', async () => {
    const f = await fixture();
    const read = await f.call('scripts_get', { id: 1 });
    const external = f.code + '// external\n';
    // One public read, then edit-planning read, then final pre-save read.
    f.control.beforeRead = count => { if (count === 3) f.code = external; };
    const result = await f.call('line_replace', {
      id: 1, expected_revision: revision(read.text), blocks: [{ start_line: 4, end_line: 4, content: 'new' }],
    });
    expect(result.isError).toBe(true);
    expect(result.text).toContain('changed during edit planning');
    expect(f.code).toBe(external);
    expect(f.writes).toEqual([]);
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

  it('blocks simultaneous replay of the same ID while a no-op save is pending', async () => {
    const f = await fixture();
    const ids = await f.call('gen_apply_id', { id: 1, ranges: [{ start_line: 4, end_line: 4 }] });
    let release!: () => void;
    f.control.delayWrite = new Promise<void>(resolve => { release = resolve; });
    const args = { id: 1, expected_revision: revision(ids.text), diff: diff(`[apply_id:${applyId(ids.text)}]`, 'const x = 1;') };
    const first = f.call('apply_diff', args);
    const second = await f.call('apply_diff', args);
    expect(second.isError).toBe(true);
    expect(second.text).toContain('in progress');
    release();
    expect((await first).isError).not.toBe(true);
    expect(f.writes).toHaveLength(1);
  });

  it('retires dispatched IDs on uncertain feedback without replaying a save', async () => {
    const f = await fixture();
    const ids = await f.call('gen_apply_id', { id: 1, ranges: [{ start_line: 4, end_line: 4 }] });
    const args = { id: 1, expected_revision: revision(ids.text), diff: diff(`[apply_id:${applyId(ids.text)}]`, 'const x = 1;') };
    f.control.failAfterWrite = true;
    expect((await f.call('apply_diff', args)).text).toContain('outcome may be uncertain');
    f.control.failAfterWrite = false;
    expect((await f.call('apply_diff', args)).isError).toBe(true);
    expect(f.writes).toHaveLength(1);
  });
});