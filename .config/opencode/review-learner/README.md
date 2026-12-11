# review-learner

`review-learner` is a local [OpenCode](https://opencode.ai) V2 server plugin that learns how you like code reviews to go by watching the follow-up questions you ask after AI-generated edits, and feeds those habits back into `/review`.

It is designed around two principles:

1. **Human-in-the-loop promotion.** Observations accumulate quietly in a local staging queue. Nothing is written to your tracked review preferences until a habit recurs across multiple sessions and you explicitly approve it.
2. **Strict separation between personal and private data.** The plugin itself and your generic review preferences can live in public dotfiles, while work- or client-specific rules, workspace paths, models, and redaction patterns stay in separate private repositories.

---

## How It Works

1. **Observe.** Whenever you send follow-up questions in a session after the assistant has edited files, the plugin marks that session as having review interaction. Once the session goes idle for a short debounce window (default: 90 seconds), it runs an out-of-band analysis. Child/subagent sessions and `/review` or `/review-prefs` turns themselves are ignored.
2. **Distill.** Using the model configured for that workspace (never a hardcoded default), the plugin reads only the new post-edit exchange since the last watermark and extracts durable, reusable review habits—ignoring one-off factual questions about the codebase.
3. **Stage.** Candidate habits are deduplicated and stored in a machine-local file (`~/.local/state/opencode/review-learner/state.json`), counting at most one hit per session. A candidate only surfaces for review once it reaches `promotionThreshold` distinct sessions (default: 4).
4. **Approve.** Running `/review-prefs` lets you inspect ready candidates and decide whether to approve each one into your generic skill, approve it into a private profile, edit its wording first, or dismiss it permanently.
5. **Apply.** The plugin enhances OpenCode's built-in `/review` command. It keeps the stock `/review [commit|branch|pr]` workflow intact and appends your generic learned preferences everywhere—plus the matched private profile's preferences when you are working inside a private workspace.

---

## Setup

### 1. Register the plugin in `opencode.jsonc`

Add the plugin directory to `"plugins"` in `~/.config/opencode/opencode.jsonc`:

```jsonc
{
  "plugins": [
    "{env:HOME}/Dotfiles/.config/opencode/review-learner"
  ]
}
```

### 2. Configure `config.json`

`config.json` lives beside `index.ts` and holds your non-sensitive defaults:

```json
{
  "promotionThreshold": 4,
  "debounceMs": 90000,
  "genericPreferencesPath": "~/.config/opencode/skills/code-review/SKILL.md",
  "privateConfigPaths": [
    "~/.private-work/opencode/review-learner/config.json"
  ]
}
```

| Field | Description |
| --- | --- |
| `promotionThreshold` | Minimum number of distinct sessions a candidate must appear in before surfacing in `/review-prefs` (default: `4`). |
| `debounceMs` | Idle wait time in milliseconds after a session settles before background distillation runs (default: `90000`). |
| `genericPreferencesPath` | Path to the Markdown file holding your generic review preferences. Rules are appended under `## Learned Preferences`. |
| `privateConfigPaths` | Array of paths to private profile configs. Missing files are silently skipped so the same dotfiles work across machines. |
| `model` *(optional)* | Distillation model in `provider/model` or `provider/model#variant` format for personal workspaces. Omit to keep distillation disabled outside private profiles. |
| `statePath` *(optional)* | Override the machine-local state file path (default: `~/.local/state/opencode/review-learner/state.json`). |

### 3. Add one or more private profiles (optional)

Each entry in `privateConfigPaths` is an independent JSON profile stored outside your public dotfiles:

```json
{
  "id": "work",
  "model": "provider/model-id",
  "roots": [
    "~/Work",
    "~/.private-work"
  ],
  "remotes": [
    "git.example.internal",
    "internal-org/"
  ],
  "preferencesPath": "~/.private-work/opencode/review-learner/preferences.md",
  "sensitivePatterns": [
    "\\binternal-project\\b",
    "\\.example\\.internal\\b"
  ]
}
```

| Field | Description |
| --- | --- |
| `id` | Unique profile name used as an approval target in `/review-prefs` (`"generic"` is reserved). |
| `model` *(optional)* | Distillation model for workspaces matching this profile. Takes precedence over `config.json`'s `model`. |
| `roots` | Local directory prefixes belonging to this profile. When multiple profiles overlap, the most specific (longest) matching path wins. |
| `remotes` | Case-insensitive substrings matched against `git remote -v` when a workspace falls outside `roots`. |
| `preferencesPath` | Markdown file for this profile's approved rules (layered into `/review` only when this profile is active). |
| `sensitivePatterns` | Regular expressions (case-insensitive; falls back to literal match if invalid) that must never be written into `genericPreferencesPath`. |

#### Model resolution (no default)

The plugin never guesses a fallback model. For any session, the distillation model resolves in this order:

1. The matched private profile's `model`, if set.
2. The base `config.json`'s `model`, if set.
3. Otherwise, distillation is disabled for that workspace (enhanced `/review` still works normally).

---

## Privacy & Storage Guarantees

Data is kept in three distinct places:

- **Generic dotfiles** (`review-learner/` and `skills/code-review/SKILL.md`): plugin code, non-sensitive settings, and approved generic rules. Never receives raw transcripts, session IDs, or unreviewed observations.
- **Private repositories** (each profile's `config.json` and `preferences.md`): private workspace roots, remotes, models, denylist patterns, and approved profile-specific rules.
- **Machine-local state** (`~/.local/state/opencode/review-learner/state.json`): untracked runtime state shared across all worktrees on the machine (session watermarks and the pending candidate queue).

When you approve a candidate toward `generic`, the plugin enforces these fail-closed checks in code before writing anything:

- **Cross-profile redaction check:** The final rule text (including any `editedRule`) is checked against the union of `sensitivePatterns`, `roots`, and `remotes` from *all* loaded private profiles. Any match blocks the write.
- **Broken config fail-closed:** If any configured private `config.json` exists on disk but fails to parse or load, all writes to `generic` are blocked until the error is fixed.
- **Unloaded origin fail-closed:** If a candidate originated in a private profile that is not currently loaded, it cannot be promoted to `generic` because its sensitive patterns cannot be verified.
- **Profile isolation during reviews:** `/review` only injects the private preferences of the *single* profile matching the active workspace, so rules from one private profile never appear in another profile or in personal repositories.

---

## Commands

| Command | What it does |
| --- | --- |
| `/review [commit\|branch\|pr]` | Runs the enhanced code review (defaults to uncommitted changes), layering generic preferences and—when applicable—the active private profile's preferences. |
| `/review-prefs` | Lists staged candidates that have reached `promotionThreshold` so you can approve, edit, or dismiss them. |
| `/review-prefs --all` | Lists all pending candidates, including those still below `promotionThreshold`. |
| `/review-prefs status` | Shows loaded configs and profiles, active workspace classification, distillation model, and rule/queue counts. |
| `/review-prefs analyze` | Runs distillation on the current session immediately (pass `--force` to ignore the session watermark). |

You can also reference your generic preferences directly in any prompt via `@code-review`.

---

## Development & Troubleshooting

The plugin is written in dependency-free TypeScript (`index.ts` and `core.ts`) and requires no build step.

### Running tests

Requires Node 22+ (tested on Node 26):

```sh
node --test ~/Dotfiles/.config/opencode/review-learner/*.test.ts
```

- `core.test.ts` covers config loading, path/remote matching, model parsing, leak checks, transcript extraction, deduplication, and Markdown updates.
- `index.test.ts` runs mocked integration tests for `/review` layering, the debounced event observer, `/review-prefs`, and fail-closed approval gates.

### Reloading & diagnostics

- Apply config or code edits live with `opencode reload`.
- Confirm the plugin is active with `opencode plugin list` (or run `/review-prefs status` in a session).
- Check server logs in `~/.local/share/opencode/log/opencode.log` (entries are prefixed with `[review-learner]`).
- If `state.json` ever becomes corrupted, the plugin backs it up to `state.json.corrupt.<timestamp>` before resetting rather than silently discarding it.
