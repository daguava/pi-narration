# Changelog

## 0.1.7 - 2026-12-15

### Overlay

- The end-of-work retrospective shows for ten seconds, then the row reverts to
  the last live summary line automatically.

## 0.1.6 - 2026-12-12

### Fixes

- Live summaries no longer recite the prompt's format examples: a "format
  only" disclaimer joins the examples, and a deterministic echo guard retries
  once with an anti-echo instruction, then discards a second recital instead
  of publishing it.

## 0.1.5 - 2026-12-12

### Narration quality

- Live summaries now use a recency-first digest of the newest entries instead
  of the full activity window, so they describe the last commands and their
  outcomes rather than old history.
- The user request moved to a clearly labeled background-goal slot ahead of
  the activity digest, and the previous-summary anchor was removed from live
  prompts; summaries no longer mirror the request.
- Verb-first fragments: the prompt demands action-verb openers with worked
  examples, and a conservative cleanup strips leaked "The agent/system/…"
  subjects before publishing.
- Output caps aligned: 25-word prompt target, 30-word clip, and a 96-token
  default live budget, reducing mid-sentence truncation.
- Tighter dedupe: a lower similarity threshold plus a changed-signal gate —
  near-duplicates are suppressed only when no tool, status, steering, or
  subagent event completed since the last summary.
- Tool activity shows the extracted command instead of raw JSON arguments.

### Overlay

- Completed subagents collapse into a single muted strip at the bottom:
  comma-separated names, one green check, and each name's last summary in the
  tooltip. Active, failed, and cancelled children keep their own rows.
- The strip uses slightly smaller text so more names fit on one line.

## 0.1.4 - 2026-12-01

### Formatting support

- Restricted inline formatting in narration rows: **bold**, *italic*, `code`,
  and ~~strikethrough~~. Raw HTML, links, images, headings, and block Markdown
  remain literal text.
- A compact inline renderer builds DOM text nodes only; hover titles use plain,
  marker-free text.

### Prompt and cleanup

- The live and retrospective prompts allow sparse inline formatting.
- Summary cleanup no longer strips leading or trailing inline-code backticks.

## 0.1.3 - 2026-12-01

### Added

- Stale-success guard: an unhandled failure triggers one latest-only model retry
  when the next summary repeats an earlier success; a bounded deterministic
  fallback is used if the retry still repeats it.
- Throttled `tool_execution_update` progress enters the activity digest, so
  long-running commands no longer sit on an old state.
- Credential redaction for API keys, bearer tokens, private keys, URL passwords,
  JWTs, and secret assignments before activity reaches the narration provider.

### Changed

- The extension command is now `/narration`, avoiding collisions with
  host-native narrator commands.
- Bare `/narration` exposes the complete portable settings menu: enablement,
  model, style, custom instructions, interval, input budget, live summary tokens,
  retrospectives, retrospective tokens, and status.

## 0.1.2 - 2026-11-30

### Fixed

- Long tool output keeps both its head and its outcome tail, so a verbose
  startup log can no longer hide the final error or failure.
- Live narration is told that later failures, retries, or course changes
  supersede earlier successful starts.
- Tool-start activity reads as `tool running`, making in-progress work explicit.

### Tests

- Added regression tests for head/tail clipping, outcome-tail retention,
  oldest-only buffer trimming, prompt supersession, stale-success retry, tool
  progress, secret redaction, command registration, and an end-to-end fake-host
  run proving the failure tail reaches the narration model.

## 0.1.1 - 2026-11-30

### Gallery and discovery

- `pi.image` gallery preview.
- Discovery tags for thinking traces, reasoning summaries, agent activity,
  subagent narration, and agent monitoring.

### Messaging

- Package description and README lead with “thinking traces and live activity”
  language.

## 0.1.0 - 2026-11-30

### Initial release

- Pi extension that summarizes thinking traces and live activity with a
  dedicated narration model, without touching the session's primary model.
- PI WEB browser plugin with a docked overlay, elapsed timers, completion marks,
  subagent rows, and asynchronous retrospectives.
- `/narrator` configuration for enablement, model, interval, style, custom
  instructions, token budgets, and retrospectives.
- Deduplicated public session metadata, bounded records, abort-raced requests,
  duplicate suppression, and backoff.
