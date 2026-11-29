# te-discuss — MORE: transcripts, capture options, promote details

The main path is in SKILL.md. Open this file for: paging a transcript,
the `keep_raw` and CLI capture options, and how `line` matches a bullet
in `promote`.

## Paging a transcript

```bash
curl -s "$B/brief/DISC-0003?more=transcript&page=2" -H "$H"   # a ~200-line page
```

`brief` shows the distilled sections and the transcript size. Page the
transcript only when the distilled layer does not answer your question —
transcripts are long on purpose.

## Capture options

- `transcript_path` (a file, preferred) or `transcript_text` inline.
- A Claude Code JSONL export converts to Markdown turns by itself —
  tool calls and tool results land as one-line summaries (name, first
  arguments, size), so the file that joins the plans repo stays small.
- `keep_raw: true` also writes the untouched export gzipped under
  `~/.teamengage/transcripts/<ws>/` — this machine only, never in git.
- From a shell, the same thing is `te discuss save <file> --title <t>
  [--project <p>]` — plain text, Markdown and Claude Code JSONL all work.
- `sensitive: true` keeps the hits and tags the artifact `!sensitive`;
  `redact: true` rewrites each hit to `[REDACTED]`. Either way the
  transcript goes into the plans git repo — prefer `redact`.

## Promote — how `line` picks the bullet

`line` names the bullet in the section: its number (`"2"` picks the
second line), the exact text, or a near copy that matches one line only.

- `to: "lesson"` → a candidate for `lessons/<domain>.md` waits in the
  inbox and on the web board. Nothing is written until the human
  approves; then the lesson line names the discussion.
- `to: "decision"` → a decision draft; on approval a `D-NNNN` record
  names the discussion as its source.
- Either way the discussion's `## Actions` links the result, so the
  provenance stays visible.
