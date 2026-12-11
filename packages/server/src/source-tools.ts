import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { ErrorCode, ToolCallError } from '@violentmonkey/mcp-protocol';
import type { Session } from './session';
import { SourceText, invalid, conflict, MAX_OUTPUT_LENGTH } from './source-text';
import { SourceSearch } from './source-search';
import { parseDiff, planDiff, type ApplySnapshot } from './source-edit';

const id = z.number().int().positive().describe('Installed script ID from scripts_list');
const line = z.number().int().positive();
const range = z.strictObject({ start_line: line, end_line: line });
const revision = z.string().regex(/^[a-f0-9]{64}$/).describe('Exact Revision from scripts_get or gen_apply_id');

export const sourceInputs = {
  scripts_get: z.strictObject({
    id,
    start_line: line.optional().describe('First source line, inclusive; default 1'),
    end_line: line.optional().describe('Last source line, inclusive; default end of source'),
  }),
  gen_apply_id: z.strictObject({
    id,
    ranges: z.array(range).min(1).max(100).describe('Original one-based inclusive source ranges'),
  }),
  regex_search: z.strictObject({
    id,
    pattern: z.string().min(1).max(4096).describe('JavaScript RegExp pattern or /pattern/flags; no code is executed'),
    flags: z.string().optional().describe('Unique g/i/m/s/u flags; explicit flags override slash form'),
    literal: z.boolean().default(false).describe('Match pattern literally rather than as a regular expression'),
    context_before: z.number().int().min(0).max(20).default(0),
    context_after: z.number().int().min(0).max(20).default(0),
    max_results: z.number().int().min(0).max(1000).default(100),
  }),
  apply_diff: z.strictObject({
    id, expected_revision: revision,
    diff: z.string().min(1).max(8_000_000).describe(
      'Complete SEARCH/REPLACE blocks: <<<<<<< SEARCH[:line], =======, >>>>>>> REPLACE. ' +
      'For short edits, use exact whole-line source directly as SEARCH. For long ranges, optionally call gen_apply_id and use only ' +
      '[apply_id:ID] as SEARCH, with its returned Revision as expected_revision. Quote marker-looking source lines with a leading backslash.',
    ),
  }),
  line_replace: z.strictObject({
    id, expected_revision: revision,
    blocks: z.array(range.extend({
      content: z.string().describe('Replacement source, without display line numbers; empty deletes selected lines'),
    })).min(1).max(100).describe('Nonoverlapping original-coordinate ranges; all blocks validate before one save'),
  }),
};

export type SourceToolName = keyof typeof sourceInputs;
export const localSourceNames = ['gen_apply_id', 'regex_search', 'apply_diff', 'line_replace'] as const;
export const sourceDescriptions: Record<SourceToolName, string> = {
  scripts_get: 'Read installed source as numbered plain text, with script ID, enabled state and Revision. ' +
    'By default, return the complete source; omit start_line/end_line for a full read. Use ranges only when a focused read is needed. ' +
    'No duplicate structured source. For short edits, retain the Revision and exact source without display prefixes, then call apply_diff directly; no apply ID is required. ' +
    'LF and CRLF define lines; a terminal newline adds no extra line. Ranges past EOF and oversized output fail explicitly rather than silently truncating.',
  gen_apply_id: 'Optional helper for long or cumbersome SEARCH ranges in apply_diff; not a required step before every edit. ' +
    'For short edits with exact current source and Revision already available, prefer one direct apply_diff call instead. ' +
    'Copy the returned Revision into expected_revision and put [apply_id:ID] alone in the SEARCH body. ' +
    'Create single-use exact source-range IDs. IDs belong to this MCP connection and script revision, ' +
    'expire on disconnect/replacement or server restart, and are consumed after successful save including no-ops. ' +
    'At most 1000 IDs and 8,000,000 retained source UTF-16 units per connection; no silent eviction.',
  regex_search: 'Search the complete source of one installed userscript using JavaScript RegExp in an isolated worker. Returns plain text matches, ' +
    'captures and optional context with original one-based lines and zero-based UTF-16 columns. ' +
    'Supports JavaScript lookaround/backreferences, not Rust regex syntax. Source is never executed. ' +
    'Search is discovery, not write authorization. No execution timeout is imposed; complex patterns may run until completion or connection closure.',
  apply_diff: 'Apply exact whole-line SEARCH/REPLACE blocks against one original source revision and immediately save once through scripts_write. ' +
    'Prefer a single direct call for short edits when exact current source and Revision are already available; do not generate IDs or re-read unnecessarily. ' +
    'If source or Revision is missing or stale, read the source first; never guess. Combine related nonoverlapping changes in one diff batch. ' +
    'For long or cumbersome SEARCH ranges, optionally call gen_apply_id, copy its Revision into expected_revision and put [apply_id:ID] alone in SEARCH. ' +
    'No fuzzy/whitespace matching; an incorrect line hint never relocates. All blocks must succeed; ambiguous/overlapping/stale edits fail. ' +
    'Re-reads source before the original scripts_write. This is NOT atomic: concurrent browser edits can still race the save. ' +
    'No automatic tab reload. Never automatically retry uncertain save feedback.',
  line_replace: 'Replace inclusive original source line ranges and immediately save once through scripts_write. ' +
    'Requires expected_revision from a prior source read. All blocks must succeed; overlap/stale/out-of-EOF ranges fail. ' +
    'Preserves untouched bytes and existing line termination; replacement newlines follow the selected range. ' +
    'Re-reads before scripts_write, but cannot prevent concurrent browser edits in the read/write gap. No automatic tab reload.',
};

export class SourceTools {
  private snapshots = new Map<string, ApplySnapshot>();
  private search = new SourceSearch();
  private epoch: number;
  private retainedLength = 0;
  private closed = false;
  private editing = new Set<number>();

  constructor(private session: Session) {
    this.epoch = session.epoch;
  }

  reset() {
    if (this.epoch === this.session.epoch) return;
    this.epoch = this.session.epoch;
    this.snapshots.clear();
    this.retainedLength = 0;
    void this.search.close();
    this.search = new SourceSearch();
  }

  async dispose() {
    this.closed = true;
    this.snapshots.clear();
    this.retainedLength = 0;
    await this.search.close();
  }

  private async read(id: number) {
    this.reset();
    const epoch = this.session.epoch;
    const data = await this.session.callTool('scripts_get', { id }, epoch) as {
      script: { id: number; name: string; enabled: boolean; code: string };
    };
    this.checkEpoch(epoch);
    if (data.script.id !== id) throw new ToolCallError(ErrorCode.BadResponse, 'Extension returned a different script ID.');
    return { source: new SourceText(data.script.code), script: data.script, epoch };
  }

  private checkEpoch(epoch: number) {
    if (this.closed || epoch !== this.session.epoch) conflict('Source session closed or extension connection changed. Read the source again.');
  }

  async get(args: z.infer<typeof sourceInputs.scripts_get>) {
    const { source, script } = await this.read(args.id);
    const start = args.start_line ?? 1;
    const end = args.end_line ?? source.lineCount;
    return `Script ID: ${script.id}\nEnabled: ${script.enabled}\nRevision: ${source.revision}\n` +
      `Lines: ${start}-${end} of ${source.lineCount}\n\n` +
      source.numbered({ start_line: start, end_line: end });
  }

  async generate(args: z.infer<typeof sourceInputs.gen_apply_id>) {
    const { source, epoch } = await this.read(args.id);
    if (!source.code) invalid('Empty source has no original lines to snapshot.');
    if (this.snapshots.size + args.ranges.length > 1000) invalid('Apply ID capacity reached. Reconnect to clear retained IDs.');
    const entries = args.ranges.map(range => {
      const interval = source.interval(range);
      return {
        id: randomUUID(),
        snapshot: { ...range, scriptId: args.id, revision: source.revision, raw: source.code.slice(interval.start, interval.end) },
        numbered: source.numbered(range),
      };
    });
    const addedLength = entries.reduce((length, entry) => length + entry.snapshot.raw.length, 0);
    if (this.retainedLength + addedLength > 8_000_000) invalid('Apply ID source budget reached. Reconnect to clear retained IDs.');
    const text = `Script ID: ${args.id}\nRevision: ${source.revision}\n\n` +
      entries.map(entry => `apply_diff_id: ${entry.id}\n${entry.numbered}`).join('\n\n');
    if (text.length > MAX_OUTPUT_LENGTH) invalid('Generated output is too large. Request smaller ranges.');
    this.checkEpoch(epoch);
    for (const entry of entries) this.snapshots.set(entry.id, entry.snapshot);
    this.retainedLength += addedLength;
    return text;
  }

  private retire(ids: string[]) {
    for (const id of ids) {
      const snapshot = this.snapshots.get(id);
      if (snapshot) this.retainedLength -= snapshot.raw.length;
      this.snapshots.delete(id);
    }
  }

  async edit(name: 'apply_diff' | 'line_replace', input: unknown) {
    const args = name === 'apply_diff' ? sourceInputs.apply_diff.parse(input) : sourceInputs.line_replace.parse(input);
    if (this.editing.has(args.id)) conflict('Another edit for this script is in progress. Re-read after it finishes.');
    this.editing.add(args.id);
    try {
      const current = await this.read(args.id);
      const { source, epoch } = current;
      if (source.revision !== args.expected_revision) conflict('Source revision changed. Read it again before editing.');
      const plan = 'diff' in args
        ? planDiff(source, args.id, parseDiff(args.diff), this.snapshots)
        : {
          code: source.replace(args.blocks.map(block => source.lineEdit(block, block.content))),
          used: [] as string[], count: args.blocks.length,
        };
      const latest = await this.read(args.id);
      this.checkEpoch(epoch);
      if (latest.source.code !== source.code) conflict('Source changed during edit planning. Read it again before editing.');
      // Original extension API has no atomic precondition. A browser writer can still race this dispatch.
      try {
        const result = await this.session.callTool('scripts_write', {
          id: args.id, code: plan.code,
        }, epoch) as { script: { id: number }; created: boolean };
        this.checkEpoch(epoch);
        if (result.script.id !== args.id || result.created) {
          throw new ToolCallError(ErrorCode.BadResponse, 'Unexpected script identity after save.');
        }
      } catch (error) {
        // A transport/storage error may arrive after publication. Never allow blind ID replay.
        this.retire(plan.used);
        const code = error instanceof ToolCallError ? error.code : ErrorCode.Internal;
        const message = error instanceof Error ? error.message : String(error);
        throw new ToolCallError(code, `${message} Save was dispatched; outcome may be uncertain. Re-read before any retry.`);
      }
      this.retire(plan.used);
      const after = new SourceText(plan.code);
      return `Status: saved\nScript ID: ${args.id}\nBlocks: ${plan.count}\n` +
        `Revision: ${after.revision}\nChanged: ${plan.code !== source.code}\n` +
        `Save guard: pre-save re-read only; not atomic\nTab reload: not requested`;
    } finally {
      this.editing.delete(args.id);
    }
  }

  async find(args: z.infer<typeof sourceInputs.regex_search>) {
    const { source, epoch } = await this.read(args.id);
    const result = await this.search.run(source.code, args);
    this.checkEpoch(epoch);
    const rows = result.matches.map(match => {
      const position = source.position(match.index);
      const end = source.position(match.end);
      const contextStart = Math.max(1, position.line - args.context_before);
      const contextEnd = Math.min(source.lineCount, end.line + args.context_after);
      return `Match: ${position.line}:${position.column}-${end.line}:${end.column}\n` +
        `Text: ${JSON.stringify(match.match)}\nCaptures: ${JSON.stringify(match.groups)}\n` +
        source.numbered({ start_line: contextStart, end_line: contextEnd });
    });
    const text = `Script ID: ${args.id}\nRevision: ${source.revision}\n` +
      `Matches returned: ${result.matches.length}\nTruncated: ${result.truncated}\n\n${rows.join('\n\n')}`;
    if (text.length > MAX_OUTPUT_LENGTH) invalid('Search output is too large. Reduce context or max_results, or narrow the pattern.');
    return text;
  }
}