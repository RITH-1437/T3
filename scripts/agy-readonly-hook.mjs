#!/usr/bin/env node
// agy PreToolUse hook: when T3 runs agy for a read-only step it sets T3_AGY_READONLY=1, and this
// hook denies every tool that can change the workspace. agy's --mode plan does not block edits
// in print mode, so this is what keeps review, audit and chat steps read-only.
// Contract (agy hooks.json): JSON payload on stdin, {"decision": "allow" | "deny", "reason"} on stdout.
import path from 'node:path';
import { appendFileSync } from 'node:fs';

// Tools that edit files, run commands or otherwise change state outside agy's own notes.
const FILE_WRITE_TOOLS = new Set([
  'write_file', 'write_to_file', 'replace_file_content', 'multi_replace_file_content',
  'sed_file', 'notebook_edit', 'generate_image',
]);
const ALWAYS_DENY = new Set([
  'run_command', 'send_command_input', 'notebook_execution', 'execute_browser_javascript',
  'browser_input', 'browser_click_element', 'click_browser_pixel', 'run_workflow', 'schedule',
  'invoke_subagent', 'browser_subagent', 'manage_task',
]);

function decide(payload) {
  if (process.env.T3_AGY_READONLY !== '1') return { decision: 'allow' };
  const name = String(payload?.toolCall?.name || '').toLowerCase();
  const args = payload?.toolCall?.args || {};
  const reason = 'T3 runs this step read-only: editing files and running shell commands are blocked, so do not retry this. To read, use view_file, read_file, list_dir, find_by_name or grep_search. To suggest changes, describe them in your reply.';
  if (ALWAYS_DENY.has(name)) return { decision: 'deny', reason };
  if (FILE_WRITE_TOOLS.has(name)) {
    // agy keeps its own plans/notes in its artifact folder; writing there does not touch the workspace.
    const target = String(args.Path || args.AbsolutePath || args.TargetFile || args.file_path || args.path || '');
    const artifactDir = String(payload?.artifactDirectoryPath || '');
    const inside = (dir) => {
      if (!dir || !target) return false;
      const rel = path.relative(path.resolve(dir), path.resolve(target));
      return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
    };
    if (target && inside(artifactDir)) return { decision: 'allow' };
    if (target && /[\\/]\.gemini[\\/]antigravity-cli[\\/]brain[\\/]/i.test(path.resolve(target))) return { decision: 'allow' };
    return { decision: 'deny', reason };
  }
  return { decision: 'allow' };
}

// Answer as soon as the payload parses: don't depend on agy closing stdin. A hook that times out
// fails open, so being quick is part of being safe.
let input = '';
let done = false;
function finish(payload) {
  if (done) return;
  done = true;
  const out = payload ? decide(payload) : (process.env.T3_AGY_READONLY === '1' ? { decision: 'deny', reason: 'T3 read-only step.' } : { decision: 'allow' });
  if (process.env.T3_AGY_HOOK_LOG) {
    try { appendFileSync(process.env.T3_AGY_HOOK_LOG, `${new Date().toISOString()} ${payload?.toolCall?.name || '?'} ${out.decision} ${Math.round(performance.now())}ms\n`); } catch {}
  }
  process.stdout.write(JSON.stringify(out), () => process.exit(0));
}
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => {
  input += c;
  try { finish(JSON.parse(input)); } catch {}
});
process.stdin.on('end', () => {
  let payload = null;
  try { payload = JSON.parse(input || '{}'); } catch {}
  finish(payload);
});
