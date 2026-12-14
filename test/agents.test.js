import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AGENT_FILES, agentsSourceDirFromBin, installAgents, installedAgents, removeAgents } from '../src/agents.js';

const MARKER = '<!-- managed by opencode-labview-mcp; re-run install to update -->';
const BIN = 'C:\\Users\\test\\.local\\labview-mcp\\bin';

// Build a temp directory of *Claude Code*-shaped agent sources (the shape we read from a release
// before converting to OpenCode dialect), then return its path as installAgents()'s srcDir.
function makeClaudeSrc() {
  const src = fs.mkdtempSync(path.join(os.tmpdir(), 'olm-claude-'));
  for (const name of AGENT_FILES) {
    const tools = ['Read', 'Write', 'Glob', 'Grep', 'Bash', 'PowerShell', 'WebFetch', 'WebSearch']
      .concat(['mcp__labview__lvai_status', 'mcp__labview__lvai_describe_vi'])
      .join(', ');
    const body = [
      `<!-- Keep \`description:\` folded. -->`,
      `# ${name}`,
      ``,
      `This agent runs via __LABVIEW_MCP_BIN__; see scripts/... there.`,
      `via SendMessage, never re-spawn.`,
      ``,
      `> **OpenCode adaptation.** This agent runs as an OpenCode subagent. OpenCode tool IDs are lowercase`,
      `> \`(\`read\`, \`write\`, \`glob\`, \`grep\`, \`bash\` — the shell tool runs PowerShell on this machine). LabVIEW`,
      `> MCP tools are exposed as \`labview_<tool>\` (e.g. \`lvai_status\` → \`labview_lvai_status\`, \`pylv_apply\``,
      `> → \`labview_pylv_apply\`). The LabVIEW MCP installation root is`,
      `> \`__LABVIEW_MCP_BIN__\`; relative paths in this prompt such as \`scripts/...\` and`,
      `> \`docs/...\` resolve there. You cannot launch further subagents. There is no \`SendMessage\`: if you`,
      `> return \`NEEDS CLARIFICATION\`, the orchestrator will re-invoke this same agent with the answers.`,
    ].join('\n');
    fs.writeFileSync(
      path.join(src, name),
      `---\nname: ${name.replace('.md', '')}\ndescription: >-\n  MUST BE USED for ${name}. Delegate.\nmode: subagent\ntools: ${tools}\n---\n\n${body}\n`,
    );
  }
  return src;
}

function tempAgentsDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'olm-agents-'));
}

test('installs all eight agent definitions', () => {
  const dir = tempAgentsDir();
  const src = makeClaudeSrc();
  const written = installAgents(dir, BIN, src);
  assert.equal(written.length, 8);
  assert.equal(AGENT_FILES.length, 8);
  for (const name of AGENT_FILES) {
    const text = fs.readFileSync(path.join(dir, name), 'utf8');
    assert.ok(text.startsWith('---'), `${name} keeps front matter at the top`);
    assert.ok(text.includes(MARKER), `${name} carries the managed marker`);
  }
});

test('emits a permissions: key with parseable front matter', () => {
  const dir = tempAgentsDir();
  installAgents(dir, BIN, makeClaudeSrc());
  for (const name of AGENT_FILES) {
    const text = fs.readFileSync(path.join(dir, name), 'utf8').replace(/\r\n/g, '\n');
    // No permissions: line means the rules dangle under mode: and OpenCode drops the agent.
    const modeIdx = text.indexOf('mode: subagent');
    const permsIdx = text.indexOf('permissions:');
    assert.ok(modeIdx >= 0 && permsIdx > modeIdx, `${name} has a permissions: line after mode: subagent`);
    assert.ok(permsIdx > text.indexOf('description:'), `${name} permissions come after the description`);
  }
});

// OpenCode checks `external_directory` before `read` for any path outside the session Location, so
// the deny-all must be re-allowed outright: these agents read the install root, the export cache
// (~/.labviewmcp), %TEMP% helpers and arbitrary project paths, exactly as Claude's Read/Write/Bash
// allowed them to. The .env read prompt from OpenCode's base policy must survive the deny-all.
test('allows the external_directory boundary the deny-all catches, and keeps the .env prompt', () => {
  const dir = tempAgentsDir();
  installAgents(dir, BIN, makeClaudeSrc());
  for (const name of AGENT_FILES) {
    const text = fs.readFileSync(path.join(dir, name), 'utf8').replace(/\r\n/g, '\n');
    const denyAll = text.indexOf('action: "*"');
    const external = text.indexOf('action: "external_directory"');
    const read = text.indexOf('action: "read"');
    assert.ok(external > denyAll && denyAll >= 0, `${name} re-allows external_directory after the deny-all`);
    assert.ok(/action: "external_directory"\r?\n\s+resource: "\*"/.test(text), `${name} allows every external directory`);
    assert.ok(read > external, `${name} checks read after the external boundary`);
    // Last match wins: the .env asks must come AFTER `read: * allow` to take effect.
    const envAsk = text.indexOf('{ action: "read"');
    assert.ok(text.includes('resource: "*.env"'), `${name} keeps the .env read prompt`);
    assert.ok(envAsk < 0, `${name} emits .env rules in block style`);
    const envIdx = text.search(/- action: "read"\r?\n\s+resource: "\*\.env"/);
    assert.ok(envIdx > read, `${name} asks for .env after the blanket read allow`);
  }
});

test('each permission rule is emitted once', () => {
  const dir = tempAgentsDir();
  installAgents(dir, BIN, makeClaudeSrc());
  for (const name of AGENT_FILES) {
    const text = fs.readFileSync(path.join(dir, name), 'utf8').replace(/\r\n/g, '\n');
    // Write/Glob/Grep map onto the base edit/glob/grep grants and must not duplicate them.
    for (const action of ['edit', 'glob', 'grep', 'external_directory']) {
      const hits = text.match(new RegExp(`- action: "${action}"`, 'g')) || [];
      assert.equal(hits.length, 1, `${name} emits "${action}" exactly once`);
    }
    // Two read rules are expected besides `read: *`: the blanket allow plus the .env trio.
    const reads = text.match(/- action: "read"\r?\n\s+resource: "([^"]+)"/g) || [];
    assert.equal(reads.length, new Set(reads).size, `${name} has no duplicated read rule`);
    assert.equal(reads.length, 4, `${name} emits read: * plus the .env/.env.*/.env.example trio`);
  }
});

test('replaces the bin path placeholder with the install path', () => {
  const dir = tempAgentsDir();
  installAgents(dir, BIN, makeClaudeSrc());
  for (const name of AGENT_FILES) {
    const text = fs.readFileSync(path.join(dir, name), 'utf8');
    assert.equal(text.includes('__LABVIEW_MCP_BIN__'), false, `${name} has no placeholder left`);
    assert.ok(text.includes(BIN), `${name} references ${BIN}`);
  }
});

test('does not use an absolute path from the build machine', () => {
  const dir = tempAgentsDir();
  installAgents(dir, BIN, makeClaudeSrc());
  for (const name of AGENT_FILES) {
    const text = fs.readFileSync(path.join(dir, name), 'utf8');
    assert.equal(text.includes('C:\\Users\\Loren'), false, `${name} leaks no build-machine path`);
  }
});

test('re-running overwrites managed files without creating backups', () => {
  const dir = tempAgentsDir();
  installAgents(dir, BIN, makeClaudeSrc());
  const second = installAgents(dir, BIN, makeClaudeSrc());
  assert.equal(second.filter((w) => w.backup).length, 0);
  assert.equal(fs.readdirSync(dir).filter((f) => f.includes('.bak-')).length, 0);
});

test('a hand-written agent with the same name is backed up, not clobbered silently', () => {
  const dir = tempAgentsDir();
  const name = AGENT_FILES[0];
  const original = '---\ndescription: mine\n---\n\nhand written\n';
  fs.writeFileSync(path.join(dir, name), original, 'utf8');
  const written = installAgents(dir, BIN, makeClaudeSrc());
  const entry = written.find((w) => w.name === name);
  assert.ok(entry.backup);
  assert.equal(fs.readFileSync(entry.backup, 'utf8'), original);
  assert.ok(fs.readFileSync(path.join(dir, name), 'utf8').includes(MARKER));
});

test('removeAgents only deletes managed files', () => {
  const dir = tempAgentsDir();
  installAgents(dir, BIN, makeClaudeSrc());
  const foreign = 'labview-vi-generator-copy.md';
  fs.writeFileSync(path.join(dir, foreign), 'not managed\n', 'utf8');
  const result = removeAgents(dir);
  assert.equal(result.removed.length, 8);
  assert.deepEqual(result.skipped, []);
  assert.deepEqual(installedAgents(dir), []);
  assert.ok(fs.existsSync(path.join(dir, foreign)));
});

test('removeAgents skips an unmanaged file that reuses a managed name', () => {
  const dir = tempAgentsDir();
  const name = AGENT_FILES[1];
  fs.writeFileSync(path.join(dir, name), '---\ndescription: mine\n---\n', 'utf8');
  const result = removeAgents(dir);
  assert.deepEqual(result.removed, []);
  assert.deepEqual(result.skipped, [name]);
  assert.ok(fs.existsSync(path.join(dir, name)));
});
