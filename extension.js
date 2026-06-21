const vscode = require('vscode');
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

// Output channel — visible in VS Code under: View → Output → "AutoComplete".
let log;
function logLine(msg) {
  if (log) log.appendLine(`[${new Date().toLocaleTimeString()}] ${msg}`);
}

// Resolves true after `ms`, or false if the editor cancels (= user kept typing).
// This is the debounce: each keystroke cancels the pending request, so claude
// only fires once typing pauses for `ms`.
function delay(ms, token) {
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve(true), ms);
    if (token) token.onCancellationRequested(() => { clearTimeout(t); resolve(false); });
  });
}

// Tiny cache so VS Code's duplicate calls for the same position don't double-spawn.
let lastResult = { prompt: null, text: undefined, time: 0 };

const SYSTEM_PROMPT = `You are a code autocomplete engine running inside a text editor.
The user message contains a source file with the marker <CURSOR> at exactly one position.
Output ONLY the code that should be inserted at <CURSOR> so the file continues naturally.
Rules:
- No explanations. No prose. No markdown code fences (no \`\`\`).
- Do NOT repeat code that already appears before or after <CURSOR>.
- Return raw text only; it will be inserted verbatim at the cursor.`;

let systemPromptFile;

// Write the system prompt to a temp file once, so we never have to escape it
// on the command line (avoids Windows quoting headaches with `spawn`).
function getSystemPromptFile() {
  if (!systemPromptFile || !fs.existsSync(systemPromptFile)) {
    systemPromptFile = path.join(os.tmpdir(), 'claude-autocomplete-system.txt');
    fs.writeFileSync(systemPromptFile, SYSTEM_PROMPT, 'utf8');
  }
  return systemPromptFile;
}

// Haiku sometimes wraps output in ```lang fences despite instructions — strip them.
function cleanCompletion(raw) {
  let t = raw;
  const fenced = t.match(/^\s*```[^\n]*\n([\s\S]*?)\n?```\s*$/);
  if (fenced) t = fenced[1];
  t = t.replace(/```[a-zA-Z0-9]*\n?/g, '').replace(/```/g, '');
  return t.replace(/\s+$/, '');
}

function buildPrompt(document, position, cfg) {
  const startLine = Math.max(0, position.line - cfg.prefixLines);
  const endLine = Math.min(document.lineCount - 1, position.line + cfg.suffixLines);
  const prefix = document.getText(
    new vscode.Range(new vscode.Position(startLine, 0), position)
  );
  const suffix = document.getText(
    new vscode.Range(position, new vscode.Position(endLine, document.lineAt(endLine).text.length))
  );
  return `Language: ${document.languageId}\n\n${prefix}<CURSOR>${suffix}`;
}

function runClaude(prompt, cfg, token) {
  return new Promise((resolve) => {
    const spFile = getSystemPromptFile();
    const cmdline =
      `${cfg.command} -p --model ${cfg.model} --tools "" ` +
      `--no-session-persistence --output-format text ` +
      `--system-prompt-file "${spFile}"`;

    // shell:true so the npm shim (claude.cmd / claude.ps1) resolves on PATH.
    // MAX_THINKING_TOKENS=0 disables extended thinking -> ~1.5s faster per call
    // (measured: 4.9s -> 3.2s). --effort low does NOT disable it; the env var does.
    logLine(`spawn: ${cmdline}  (MAX_THINKING_TOKENS=0)`);
    const t0 = Date.now();
    const child = spawn(cmdline, {
      shell: true,
      env: { ...process.env, MAX_THINKING_TOKENS: '0' },
    });

    let out = '';
    let err = '';
    let settled = false;
    const done = (v) => { if (!settled) { settled = true; resolve(v); } };

    token.onCancellationRequested(() => {
      logLine('cancelled by editor — killing process');
      try { child.kill(); } catch (_) {}
      done(undefined);
    });
    child.stdout.on('data', (d) => { out += d.toString(); });
    child.stderr.on('data', (d) => { err += d.toString(); });
    child.on('error', (e) => { logLine(`spawn error: ${e.message}`); done(undefined); });
    child.on('close', (code) => {
      logLine(`exit ${code} in ${Date.now() - t0}ms (stdout ${out.length}B, stderr ${err.length}B)`);
      if (err.trim()) logLine(`stderr: ${err.trim()}`);
      done(out);
    });

    child.stdin.write(prompt);
    child.stdin.end();
  });
}

async function getCompletion(document, position, token) {
  const c = vscode.workspace.getConfiguration('claudeAutocomplete');
  const cfg = {
    command: c.get('command', 'claude'),
    model: c.get('model', 'haiku'),
    prefixLines: c.get('prefixLines', 80),
    suffixLines: c.get('suffixLines', 20),
  };
  const prompt = buildPrompt(document, position, cfg);
  if (lastResult.prompt === prompt && Date.now() - lastResult.time < 10000) {
    logLine('cache hit');
    return lastResult.text;
  }
  logLine(`request: lang=${document.languageId}, model=${cfg.model}, prompt ${prompt.length}B`);
  const raw = await runClaude(prompt, cfg, token);
  if (!raw) { logLine('result: (empty / cancelled)'); return undefined; }
  const text = cleanCompletion(raw);
  logLine(`raw  : ${JSON.stringify(raw.slice(0, 200))}`);
  logLine(`clean: ${JSON.stringify(text.slice(0, 200))}`);
  const result = text.length ? text : undefined;
  lastResult = { prompt, text: result, time: Date.now() };
  return result;
}

function activate(context) {
  log = vscode.window.createOutputChannel('AutoComplete');
  context.subscriptions.push(log);
  logLine('AutoComplete extension activated.');

  const provider = {
    async provideInlineCompletionItems(document, position, ctx, token) {
      const cfg = vscode.workspace.getConfiguration('claudeAutocomplete');
      const isAuto = ctx.triggerKind === vscode.InlineCompletionTriggerKind.Automatic;
      if (isAuto && !cfg.get('automatic', true)) return;

      // Debounce automatic triggers; manual (Ctrl+Alt+\) fires immediately.
      if (isAuto) {
        const survived = await delay(cfg.get('debounceMs', 500), token);
        if (!survived || token.isCancellationRequested) return;
      }

      logLine(`--- trigger (${isAuto ? 'auto' : 'manual'}) @ ${document.fileName}:${position.line + 1} ---`);
      const status = vscode.window.setStatusBarMessage('$(sync~spin) Claude completing…');
      try {
        const text = await getCompletion(document, position, token);
        if (!text || token.isCancellationRequested) return;
        return [new vscode.InlineCompletionItem(text, new vscode.Range(position, position))];
      } catch (e) {
        logLine(`ERROR: ${e && e.stack ? e.stack : e}`);
      } finally {
        status.dispose();
      }
    },
  };

  context.subscriptions.push(
    vscode.languages.registerInlineCompletionItemProvider({ pattern: '**' }, provider),
    vscode.commands.registerCommand('claudeAutocomplete.trigger', () => {
      vscode.commands.executeCommand('editor.action.inlineSuggest.trigger');
    }),
    vscode.commands.registerCommand('claudeAutocomplete.showLog', () => log.show(true))
  );
}

function deactivate() {}

module.exports = { activate, deactivate };
