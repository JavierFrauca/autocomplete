# Claude Autocomplete

Inline ("ghost text") code completion in VS Code powered by your **local Claude
Code CLI** (`claude -p`). Uses your existing Claude subscription login — **no API
key required**.

## How it works

On a manual trigger the extension grabs the code around your cursor, sends it to
`claude -p` with a strict "output only the insertion" system prompt, and shows the
result as inline ghost text. Accept with `Tab`.

```
editor context  ──►  claude -p --model haiku --tools "" --system-prompt-file ...  ──►  ghost text
```

## Try it (no build needed)

1. Open this folder in VS Code.
2. Press `F5` → a second VS Code window ("Extension Development Host") opens.
3. In that window open any code file, put the cursor where you want a completion.
4. Press `Ctrl+Alt+\` to request a completion (~4–5 s the first time).
5. Press `Tab` to accept, `Esc` to dismiss.

## Settings

| Setting | Default | Notes |
|---|---|---|
| `claudeAutocomplete.command` | `claude` | Path to the CLI if not on PATH. |
| `claudeAutocomplete.model` | `haiku` | Fastest model; change at your own latency risk. |
| `claudeAutocomplete.prefixLines` | `80` | Lines of context before the cursor. |
| `claudeAutocomplete.suffixLines` | `20` | Lines of context after the cursor. |
| `claudeAutocomplete.automatic` | `false` | `true` = also fire on typing (more quota). |

## Install permanently

```powershell
npm install -g @vscode/vsce
vsce package --allow-missing-repository
code --install-extension claude-autocomplete-0.0.1.vsix
```

## Known trade-offs

- **Latency:** ~3.2 s per request (with thinking disabled). Fine for a manual
  trigger, too slow for type-as-you-go. This is a hard floor of using the Claude
  CLI for completion — see "Why not a persistent process" below.
- **Quota:** each trigger counts against your Claude subscription limits. Manual
  trigger keeps this sane; turn on `automatic` only if you have headroom.

## Why not a persistent / pre-warmed process

The obvious optimization — keep one `claude -p --input-format stream-json` process
alive and feed it completions — was investigated and **rejected** after measuring:

- **No real pre-warming.** In stream-json mode `claude` does not initialize until
  it receives the first stdin message, so a "waiting" process is not warm; the
  first real request still pays the full init cost. (A process left waiting for
  init dead-locks.)
- **Context accumulates.** Each message is a turn in one growing conversation, so
  latency *degrades* with use — measured 5.6 s → 4.2 s → 14 s over three calls —
  and completions cross-contaminate.
- **Thinking can't be disabled per-turn there**, but `MAX_THINKING_TOKENS=0` (set
  as an env var on the spawn) cuts the one-shot path from ~4.9 s to ~3.2 s.

Net: the stateless one-shot used here is the same latency band but **stable, clean,
and far simpler**. The pool buys ~0 s for a lot of lifecycle complexity.
