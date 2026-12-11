# Local source tools

This downstream server adds source navigation and exact incremental editing. It does not execute userscript source and does not reload tabs after a save.

## Reading source

`scripts_get({ id, start_line?, end_line? })` returns **one text content item**, not a JSON source object plus a duplicate structured result:

```text
Script ID: 1
Enabled: true
Revision: <64 lowercase hexadecimal characters>
Lines: 4-5 of 5

4 | const value = 1;
5 | console.log(value);
```

By default, omit `start_line` and `end_line` to return the complete source from line 1 through EOF. Explicit ranges remain available for focused reads. Source output is limited to 100,000 UTF-16 units; an oversized full read fails explicitly and can be retried with a narrower range. Nothing is silently truncated. A very long individual line can also exceed the output budget.

Lines are one-based and inclusive. LF and CRLF are line boundaries; a terminal newline does not introduce an extra phantom line. Empty source has one empty display line. Lone CR characters are preserved as data. Out-of-EOF/reversed/zero ranges are errors, not silently clamped. Number prefixes are display only and must never be written back as source.

`Revision` is SHA-256 of the exact JavaScript source string encoded as UTF-16LE. It detects content changes, including newline changes and distinct lone surrogates. It is not a monotonic installation version and does not prove that an equal-content replacement never occurred.

The extension-to-server transport still returns validated source data. Text-only output is a model-facing representation; it is not bare text written onto the stdio protocol stream.

## Searching

```json
{
  "id": 1,
  "pattern": "const\\s+(\\w+)",
  "flags": "g",
  "context_before": 1,
  "context_after": 1,
  "max_results": 20
}
```

`regex_search` always searches the complete source of one installed script. Its only inputs are `id`, `pattern`, optional `flags`, `literal`, `context_before`, `context_after`, and `max_results`; source line ranges and caller-selected timeouts are not accepted. Its dialect is **JavaScript RegExp**, not Rust regex. Lookaround and backreferences follow that dialect. Supported flags are unique `g`, `i`, `m`, `s`, `u`; explicit flags override `/pattern/flags` syntax. `literal:true` treats the supplied pattern as literal text.

Regex execution uses a disposable worker, not the browser or the MCP event loop. The default result limit is 100 matches, with a maximum of 1000. The regex worker has no execution deadline: a pathological pattern may keep running until it completes or the connection closes. Connection replacement, disconnect and server disposal terminate active search workers. Pattern length is at most 4096 UTF-16 units. At most four searches run concurrently per MCP connection; worker memory is bounded. The server does not evaluate source or interpolate a pattern into executable code.

Results show one-based source lines, zero-based UTF-16 columns, escaped matched text, capture groups (excluding group 0, which is the separate matched text), and numbered context. Unmatched groups are `null`. `Truncated:true` means another match was found after the requested result limit. Context/output budgets may reject an overly broad response.

A search is discovery, not permission to edit stale source. Read the relevant range before preparing a precise change.

## Exact editing

Both `apply_diff` and `line_replace` require:

- Installed script `id`.
- `expected_revision` copied from a source read or ID-generation response.
- An existing extension supporting the original `scripts_get` and `scripts_write` tools. No extension update or new wire parameter is required.

A batch is planned entirely against **one original source**. All blocks must validate, and a final source re-read must still exactly match, before one call to the existing `scripts_write({id,code})`. There is no draft store, fuzzy matching, whitespace repair, automatic relocation, or automatic tab reload. The re-read and save are separate operations: concurrent browser edits can still be overwritten in that gap. This server-only mode deliberately does not claim atomic save protection.

### Choose the shortest safe workflow

- For a short edit with exact current source and its `Revision` already visible, make **one direct `apply_diff` call**. Put the literal original lines in SEARCH and pass that Revision as `expected_revision`. Do not add a `gen_apply_id` call or repeat a read unnecessarily.
- If the source or Revision is missing or stale, first read it with `scripts_get`, which defaults to the complete source. Use an explicit range only for focused or oversized reads. Never guess original text, line numbers or revision.
- Combine related nonoverlapping changes into one diff batch against the same original source.
- `gen_apply_id` is optional, primarily for long or cumbersome original ranges. Pass its returned Revision as `expected_revision` and `[apply_id:ID]` as the entire SEARCH body.
- A failed stale check requires refreshed evidence, not a blind retry. The server's internal final source re-read remains in place regardless of the number of model tool calls.

### SEARCH/REPLACE

```json
{
  "id": 1,
  "expected_revision": "<revision>",
  "diff": "<<<<<<< SEARCH:4\nconst value = 1;\n=======\nconst value = 2;\n>>>>>>> REPLACE"
}
```

SEARCH compares complete logical lines exactly, including indentation and Unicode. LF/CRLF in the diff are line separators, not part of the comparison text. A line hint must match at that exact original line; it never searches elsewhere on failure. Without a hint, exactly one matching location is required. Duplicate matches require a hint or more context.

Headers accept six through eight angle brackets. The separator is exactly seven equals signs. Prefix a marker-looking source line by one backslash (before its indentation) to quote it; the quote is removed during parsing. An additional leading backslash quotes an existing escape before a marker. No XML entities are decoded. The first SEARCH header determines LF or CRLF diff framing; ambiguous mixed CRLF framing is rejected rather than stripping payload CR data. Empty SEARCH is rejected; use a generated ID to target an existing blank line. When a header includes both a line hint and an apply ID, the hint must agree with the saved range.

### Original line ranges

```json
{
  "id": 1,
  "expected_revision": "<revision>",
  "blocks": [
    { "start_line": 4, "end_line": 5, "content": "const value = 2;" }
  ]
}
```

Ranges may be out of order but may not overlap. Empty content deletes the selected lines. At most 100 blocks are accepted. Unselected source remains unchanged. Replacement LF/CRLF breaks use CRLF if the old selected interval contains CRLF, otherwise LF. Nonempty replacement preserves an old terminal newline unless it already supplies one; originally unterminated EOF remains unterminated unless content explicitly adds a newline.

### Opaque apply IDs

```json
{
  "id": 1,
  "ranges": [{ "start_line": 4, "end_line": 5 }]
}
```

`gen_apply_id` returns an `apply_diff_id` and numbered original source for each range. Use the ID as the entire SEARCH body:

```json
{
  "id": 1,
  "expected_revision": "<returned Revision>",
  "diff": "<<<<<<< SEARCH\n[apply_id:<returned ID>]\n=======\nreplacement source\n>>>>>>> REPLACE"
}
```

IDs are scoped to the MCP connection, script ID, exact source revision, and original raw interval. Edits elsewhere invalidate the content revision too. Each ID may appear only once per batch. IDs are consumed after a known successful save, including a no-op; failed planning does not consume them. IDs used in a dispatched save are also retired on error because feedback can be uncertain. Re-read and generate new IDs rather than replaying that save. Concurrent incremental edits of the same script through one MCP connection are rejected while a save is in progress. Disconnect/replacement/server restart clears retained IDs. There is no silent TTL or eviction. Capacity is 1000 IDs and 8,000,000 retained source UTF-16 units per connection; exceeding it rejects the request.

## Safety and limits

- Source strings are limited to 8,000,000 UTF-16 units.
- Other tools retain their existing structured outputs. Source-tool inputs are strict JSON objects; unknown fields fail.
- The server revalidates the extension connection, re-reads source immediately before saving, and compares the exact string with the planned before-source. A detected difference rejects the entire edit without dispatching a save.
- Persistence uses only original `scripts_write({id,code})`. No conditional-write capability, extension patch, new persistence path, or draft store is installed.
- **There is an accepted read/write race.** The unchanged extension cannot atomically enforce a precondition. Changes made after the final read and before/during the original save can be overwritten, including changes from another MCP connection. Avoid concurrent editing while saving.
- Matching and batch planning are exact; this does not imply atomic storage publication, transactional metadata rollback, or same-content ABA detection. The success response explicitly says `Save guard: pre-save re-read only; not atomic`.
- Save/disconnect/timeout feedback can be uncertain after dispatch. Never automatically retry a mutation with uncertain feedback. Re-read and reconcile actual state first.
- No URL redaction is implemented. Original metadata and source remain user data.
- First source indexing/hashing and full-source persistence are O(N); selected line-boundary and ID-map lookup are O(1), position lookup O(log L), edit sorting O(B log B), and output construction proportional to source/output size. Regex and unhinted matching are not O(1).

Only the locally built MCP server needs to be activated. The existing browser extension remains unchanged. Building does not replace an already running npm-cache process. Normal MCP-client restart/reconnect and any fresh browser approval are separate activation steps.