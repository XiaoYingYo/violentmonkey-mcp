import { SourceText, invalid, conflict, type SourceEdit } from './source-text';

export interface DiffBlock {
  line?: number;
  search: string;
  replacement: string;
}

/** Marker quoting is limited to one leading backslash, exactly as documented. */
export function parseDiff(diff: string): DiffBlock[] {
  const blocks: DiffBlock[] = [];
  let state = 0;
  let hint: number | undefined;
  let search: string[] = [];
  let replacement: string[] = [];
  const rows = diff.split('\n');
  const crlf = rows.find(row => /^<{6,8} SEARCH(?::[1-9]\d*)?$/.test(row.trim()))?.endsWith('\r');
  for (let row = 0; row < rows.length; row++) {
    const raw = rows[row]!;
    if (crlf && row < rows.length - 1 && !raw.endsWith('\r')) invalid('Mixed diff framing is ambiguous; use consistent LF or CRLF.');
    const line = crlf && raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    const marker = line.trim();
    const header = /^<{6,8} SEARCH(?::([1-9]\d*))?$/.exec(marker);
    if (header) {
      if (state !== 0) invalid('Invalid SEARCH marker order.');
      hint = header[1] === undefined ? undefined : Number(header[1]);
      if (hint !== undefined && !Number.isSafeInteger(hint)) invalid('SEARCH line is too large.');
      state = 1;
    } else if (marker === '=======') {
      if (state !== 1) invalid('Each diff block requires exactly one separator.');
      state = 2;
    } else if (/^>{6,8} REPLACE$/.test(marker)) {
      if (state !== 2) invalid('Invalid REPLACE marker order.');
      if (!search.join('\n')) invalid('SEARCH must not be empty. Use line_replace for a blank line.');
      blocks.push({ line: hint, search: search.join('\n'), replacement: replacement.join('\n') });
      if (blocks.length > 100) invalid('A diff may contain at most 100 blocks.');
      search = [];
      replacement = [];
      state = 0;
    } else {
      if (/^<{6,8} SEARCH/.test(marker)) invalid('Invalid SEARCH header.');
      const content = /^\\+[ \t]*(?:<{6,8} SEARCH|={7}|>{6,8} REPLACE)/.test(line) ? line.slice(1) : line;
      if (state === 1) search.push(content);
      else if (state === 2) replacement.push(content);
      else if (marker) invalid('Unexpected content outside a diff block.');
    }
  }
  if (state !== 0 || !blocks.length) invalid('Diff is empty or incomplete.');
  return blocks;
}

export function planDiff(source: SourceText, blocks: DiffBlock[]) {
  const edits: SourceEdit[] = [];
  // Intern complete lines once so repeated-prefix matching compares integer identities.
  const tokens = new Map<string, number>();
  const token = (text: string) => {
    let value = tokens.get(text);
    if (value === undefined) {
      value = tokens.size;
      tokens.set(text, value);
    }
    return value;
  };
  let haystack: number[] | undefined;
  for (const block of blocks) {
    const needle = block.search.split('\n');
    const exact = (index: number) => index >= 0 && index + needle.length <= source.lineCount
      && needle.every((line, offset) => source.line(index + offset + 1) === line);
    let index: number;
    if (block.line !== undefined) {
      index = block.line - 1;
      if (!exact(index)) conflict('SEARCH does not exactly match the specified line. No relocation was attempted.');
    } else {
      haystack ??= source.starts.map((_, i) => token(source.line(i + 1)));
      const wanted = needle.map(token);
      const prefix = new Uint32Array(wanted.length);
      for (let i = 1, matched = 0; i < wanted.length; i++) {
        while (matched && wanted[i] !== wanted[matched]) matched = prefix[matched - 1]!;
        if (wanted[i] === wanted[matched]) matched++;
        prefix[i] = matched;
      }
      index = -1;
      for (let i = 0, matched = 0; i < haystack.length; i++) {
        while (matched && haystack[i] !== wanted[matched]) matched = prefix[matched - 1]!;
        if (haystack[i] === wanted[matched]) matched++;
        if (matched !== wanted.length) continue;
        if (index !== -1) conflict('SEARCH is ambiguous. Provide its exact line or more context.');
        index = i - wanted.length + 1;
        matched = prefix[matched - 1]!;
      }
      if (index === -1) conflict('SEARCH was not found exactly. No whitespace or fuzzy matching is used.');
    }
    edits.push(source.lineEdit({
      start_line: index + 1, end_line: index + needle.length,
    }, block.replacement));
  }
  return { code: source.replace(edits), count: blocks.length };
}