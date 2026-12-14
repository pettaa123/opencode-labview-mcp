import fs from 'node:fs';
import path from 'node:path';
import { backupFile, ensureDir, log, warn } from './util.js';

// Claude Code ships the agents under <installRoot>\bin\claude\agents in every labview-mcp.zip
// (>= 3.x). We read them from the freshly unpacked release so a newer install actually refreshes
// them, instead of from a forked copy vendored with this package.
export function agentsSourceDirFromBin(binDir) {
  return path.join(binDir, 'claude', 'agents');
}

export const AGENT_FILES = [
  'labview-vi-generator.md',
  'labview-vi-editor.md',
  'labview-class-generator.md',
  'labview-dqmh-module.md',
  'labview-doc-generator.md',
  'labview-caraya-unit-test.md',
  'labview-lunit-unit-test.md',
  'labview-vitester-unit-test.md',
];

// Claude-Code frontmatter → OpenCode permissions. Anything outside this map is a tool we do not
// know (or a new upstream vocabulary): fail loudly rather than ship an agent that silently lacks a
// LabVIEW tool. `Agent`/`SendMessage` are Claude-only orchestration helpers with no OpenCode action;
// the inserted note block above documents that there is no SendMessage.
const TOOLS_TO_ACTION = {
  Read: 'read',
  Write: 'edit',
  Glob: 'glob',
  Grep: 'grep',
  Bash: 'shell',
  PowerShell: 'shell',
  WebFetch: 'webfetch',
  WebSearch: 'websearch',
};
const CLAUDE_ONLY_TOOLS = new Set(['Agent', 'SendMessage']);

const MARKER = '<!-- managed by opencode-labview-mcp; re-run install to update -->';
const NOTE = [
  '',
  ' > **OpenCode adaptation.** This agent runs as an OpenCode subagent. OpenCode tool IDs are lowercase',
  ' > (`read`, `edit`, `glob`, `grep`, `shell` — the shell tool runs PowerShell on this machine). LabVIEW',
  ' > MCP tools are exposed as `labview_<tool>` (e.g. `lvai_status` → `labview_lvai_status`, `pylv_apply`',
  ' → `labview_pylv_apply`). The LabVIEW MCP installation root is',
  ' `__LABVIEW_MCP_BIN__`; relative paths in this prompt such as `scripts/...` and',
  ' `docs/...` resolve there. You cannot launch further subagents. There is no `SendMessage`: if you',
  ' return `NEEDS CLARIFICATION`, the orchestrator will re-invoke this same agent with the answers.',
];

function convertAgentFile(name, text, binPath) {
  // Claude Code ships CRLF line endings and a leading newline; normalise before parsing.
  text = text.replace(/\r\n/g, '\n').replace(/^\n+/, '');
  if (!text.startsWith('---\n')) throw new Error(`Agent ${name} is missing a leading front-matter delimiter`);
  const first = text.indexOf('\n', 3);
  const end = text.indexOf('\n---', first + 1);
  if (end < 0) throw new Error(`Agent ${name} is missing a closing front-matter delimiter`);
  const front = text.slice(4, end);
  const body = text.slice(end + 1).replace(/^\n+/, '');

  const lines = front.split('\n');
  const descIdx = lines.findIndex((l) => l.startsWith('description:'));
  if (descIdx < 0) throw new Error(`Agent ${name} is missing a \`description:\` line`);
  // The description is a folded block scalar (>-): gather the consecutive indented continuation
  // lines and stop at the first unindented one (that ends the block, e.g. the `tools:` line).
  const descLines = [];
  for (let i = descIdx + 1; i < lines.length; i++) {
    const l = lines[i];
    if (l.trim() === '') continue;
    if (l.startsWith('  ')) descLines.push(l.slice(2));
    else break;
  }
  const desc = descLines.join('\n');

  const toolsIdx = lines.findIndex((l) => l.trim() === 'tools:' || l.trim().startsWith('tools:'));
  if (toolsIdx < 0) throw new Error(`Agent ${name} is missing a \`tools:\` list`);
  const toolsRaw = lines.slice(toolsIdx).join('\n').replace(/^tools:\s*/, '');
  const tools = toolsRaw.split(',').map((t) => t.trim()).filter(Boolean);

  const actions = tools.map((t) => {
    if (TOOLS_TO_ACTION[t]) return TOOLS_TO_ACTION[t];
    if (CLAUDE_ONLY_TOOLS.has(t)) return null;
    const m = /^mcp__labview__([a-z0-9_]+)$/i.exec(t);
    if (m) return `labview_${m[1]}`;
    throw new Error(`Cannot map agent ${name} Claude tool "${t}" to an OpenCode permission`);
  }).filter((a) => a !== null);

  // OpenCode checks a path outside the session's Location against `external_directory` BEFORE its
  // read/edit rules, and the `*` deny-all below matches that action too. These agents roam the whole
  // machine by design — install root, export cache (~/.labviewmcp), %TEMP% helpers, LabVIEW
  // installations, user projects — and in Claude Code they could, because that frontmatter (`tools:`
  // Read/Write/Bash) has no directory boundary at all. Scoping the allow to known roots kept failing
  // as new roots surfaced, so the boundary is allowed outright. Caveat: `external_directory` gates
  // read and edit together, so this re-opens external edits exactly as Claude had them.
  // What the deny-all silently drops from OpenCode's shipped base policy is the .env read prompt;
  // re-add it (after read: *, last match wins) so agent reads of secret files still ask.
  const perms = [];
  const seen = new Set();
  for (const p of [
    { action: '*', resource: '*', effect: 'deny' },
    { action: 'external_directory', resource: '*', effect: 'allow' },
    { action: 'read', resource: '*', effect: 'allow' },
    { action: 'edit', resource: '*', effect: 'allow' },
    { action: 'glob', resource: '*', effect: 'allow' },
    { action: 'grep', resource: '*', effect: 'allow' },
    { action: 'shell', resource: '*', effect: 'allow' },
    { action: 'read', resource: '*.env', effect: 'ask' },
    { action: 'read', resource: '*.env.*', effect: 'ask' },
    { action: 'read', resource: '*.env.example', effect: 'allow' },
    ...Array.from(new Set(actions)).sort().map((a) => ({ action: a, resource: '*', effect: 'allow' })),
  ]) {
    // Write/Glob/Grep map onto edit/glob/grep, which the base list already grants: emit each
    // action+resource+effect once. (Duplicates are harmless under last-match-wins, just noisy.)
    const key = `${p.action}\u0000${p.resource}\u0000${p.effect}`;
    if (seen.has(key)) continue;
    seen.add(key);
    perms.push(p);
  }

  // Front matter: keep the OpenCode shape and trailing-space-free lines.
  const frontOut = ['---', 'description: >-'];
  for (const line of desc.split('\n')) frontOut.push(line.trimEnd() ? `  ${line.trimEnd()}` : line);
  frontOut.push('mode: subagent');
  frontOut.push('permissions:');
  // One permission at a time: action, then resource, then effect.
  for (const p of perms) {
    frontOut.push(`  - action: "${p.action}"`);
    frontOut.push(`    resource: "${p.resource}"`);
    frontOut.push(`    effect: "${p.effect}"`);
  }
  frontOut.push('---');

  // Body cleanup: drop leading blanks, then any leading Claude-only comment block (e.g. the
  // "Keep `description:`" note) — our repo files omit it.
  const cleaned = body
    .replace(/^\s+/, '')
    .replace(/^<!--[\s\S]*?-->\s*/, '');
  // Replace the bin-path placeholder in both the note and the body.
  const substituted = cleaned.split('__LABVIEW_MCP_BIN__').join(binPath).replace(/\s+$/, '');

  // Emit CRLF: this repo's agent files (and every Claude upstream agent) are CRLF, and matching
  // keeps `install` idempotent — re-running does not rewrite 8 files purely for line endings.
  const noteLines = NOTE.map((l) => l.replace('__LABVIEW_MCP_BIN__', binPath));
  return [frontOut.join('\n'), MARKER, '', ...noteLines, '', substituted]
    .join('\n')
    .replace(/\r?\n/g, '\r\n') + '\r\n';
}

export function installAgents(agentsDir, binPath, srcDir) {
  ensureDir(agentsDir);
  if (!srcDir) {
    srcDir = agentsSourceDirFromBin(binPath);
  }
  if (!fs.existsSync(srcDir)) {
    throw new Error(
      `This labview-mcp release ships no agents under ${srcDir}. ` +
        'Pass --no-agents, or install a release (>= 3.x) that bundles them.',
    );
  }
  const written = [];
  for (const name of AGENT_FILES) {
    const src = path.join(srcDir, name);
    if (!fs.existsSync(src)) throw new Error(`Package is missing agent template ${name}`);
    const text = convertAgentFile(name, fs.readFileSync(src, 'utf8'), binPath);
    const dest = path.join(agentsDir, name);
    let backup = null;
    if (fs.existsSync(dest)) {
      const current = fs.readFileSync(dest, 'utf8');
      if (!current.includes(MARKER)) {
        backup = backupFile(dest);
        warn(`  ${name}: existing file was not installed by this tool; backed up to ${path.basename(backup)}`);
      }
    }
    fs.writeFileSync(dest, text, 'utf8');
    written.push({ name, dest, backup });
  }
  return written;
}

export function removeAgents(agentsDir) {
  const removed = [];
  const skipped = [];
  for (const name of AGENT_FILES) {
    const file = path.join(agentsDir, name);
    if (!fs.existsSync(file)) continue;
    const text = fs.readFileSync(file, 'utf8');
    if (!text.includes(MARKER)) {
      skipped.push(name);
      continue;
    }
    fs.unlinkSync(file);
    removed.push(name);
  }
  return { removed, skipped };
}

export function installedAgents(agentsDir) {
  return AGENT_FILES.filter((name) => fs.existsSync(path.join(agentsDir, name)));
}

export function printAgentSummary(written) {
  log(`  ${written.length} agents installed into ${path.dirname(written[0]?.dest || '')}`);
}
