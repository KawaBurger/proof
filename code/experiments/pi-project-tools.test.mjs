// Proof of concept: real Pi tool dispatch, in-memory project files, no LLM calls.
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  createAgentSession, createExtensionRuntime, SessionManager, SettingsManager,
} from '@earendil-works/pi-coding-agent';

// The platform supplies one revision's allowed text files. A model-provided
// string is only ever a lookup key. It cannot become a host path or command.
function projectTools(files, mayRead) {
  const path = { type: 'string', maxLength: 240 };
  const query = { type: 'string', minLength: 1, maxLength: 120 };
  function tool(name, description, properties, required, run) {
    return {
      name, label: name, description,
      parameters: { type: 'object', properties, required, additionalProperties: false },
      async execute(_id, args, signal) {
        signal?.throwIfAborted();
        if (!mayRead()) throw new Error('Project access revoked');
        const dir = args.path ?? '.';
        if (typeof dir !== 'string' || dir.length > 240 ||
            (dir !== '.' && dir.split('/').some(part => !part || part.startsWith('.') || part.includes('\\')))) {
          throw new Error('Invalid project path');
        }
        const text = run(dir, args);
        return { content: [{ type: 'text', text: text.slice(0, 8000) }], details: { truncated: text.length > 8000 } };
      },
    };
  }
  const prefix = dir => dir === '.' ? '' : dir + '/';
  return [
    tool('ls', 'List one project directory.', { path }, [], dir => {
      const p = prefix(dir);
      const names = new Set();
      for (const name of files.keys()) {
        if (name.startsWith(p)) names.add(name.slice(p.length).split('/')[0]);
      }
      return [...names].sort().join('\n') || '(empty)';
    }),
    tool('read', 'Read a project text file.', { path }, ['path'], name => {
      if (!files.has(name)) throw new Error('Not in project');
      return files.get(name);
    }),
    tool('grep', 'Find literal text in a project directory.', { path, query }, ['query'], (dir, { query }) => {
      if (typeof query !== 'string' || !query || query.length > 120) throw new Error('Invalid query');
      const hits = [];
      for (const [name, source] of files) {
        if (!name.startsWith(prefix(dir))) continue;
        for (const [index, line] of source.split('\n').entries()) {
          if (line.includes(query)) hits.push(`${name}:${index + 1}:${line.slice(0, 200)}`);
          if (hits.length === 40) return hits.join('\n');
        }
      }
      return hits.join('\n') || '(no matches)';
    }),
  ];
}

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'proof-pi-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'host-only.txt'), 'This file is outside the project view.');
  const files = new Map([
    ['src/App.tsx', 'export const title = "Sunday Coffee"'],
    ['src/menu.ts', 'export const latte = 26;\nexport const discount = 5;'],
    ['src/styles/menu.css', '.item { color: green }'],
  ]);
  let readable = true;
  const tools = projectTools(files, () => readable);
  const empty = () => [];
  const { session } = await createAgentSession({
    cwd: dir, agentDir: join(dir, 'agent'),
    // No provider request is needed to exercise the registered tool wrappers.
    model: {
      id: 'offline', name: 'Offline test', provider: 'fixture', api: 'openai-completions',
      baseUrl: 'http://127.0.0.1:1', reasoning: false, input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 8192, maxTokens: 1024,
    },
    resourceLoader: {
      getExtensions: () => ({ extensions: [], errors: [], runtime: createExtensionRuntime() }),
      getSkills: () => ({ skills: [], diagnostics: [] }),
      getPrompts: () => ({ prompts: [], diagnostics: [] }),
      getThemes: () => ({ themes: [], diagnostics: [] }),
      getAgentsFiles: () => ({ agentsFiles: [] }),
      getSystemPrompt: () => 'Use only the supplied project tools.',
      getSystemPromptSource: () => undefined,
      getAppendSystemPrompt: empty, getAppendSystemPromptSources: empty,
      extendResources() {}, async reload() {},
    },
    sessionManager: SessionManager.inMemory(dir),
    settingsManager: SettingsManager.inMemory({ retry: { enabled: false } }),
    tools: tools.map(tool => tool.name), customTools: tools,
  });
  t.after(() => session.dispose());
  const active = new Map(session.agent.state.tools.map(tool => [tool.name, tool]));
  const invoke = async (name, args) => (await active.get(name).execute('test', args)).content[0].text;
  return { session, invoke, revoke() { readable = false; session.setActiveToolsByName([]); } };
}

test('Pi exposes exactly three scoped tools and reads the selected revision', async t => {
  const { session, invoke } = await fixture(t);
  assert.deepEqual(session.getActiveToolNames().sort(), ['grep', 'ls', 'read']);
  assert.equal(await invoke('ls', {}), 'src');
  assert.equal(await invoke('ls', { path: 'src' }), 'App.tsx\nmenu.ts\nstyles');
  assert.match(await invoke('read', { path: 'src/menu.ts' }), /latte = 26/);
  assert.equal(await invoke('grep', { query: 'discount' }), 'src/menu.ts:2:export const discount = 5;');
  assert.equal(await invoke('grep', { query: '.*' }), '(no matches)');
});

test('the SDK process directory is outside the project namespace', async t => {
  const { session, invoke } = await fixture(t);
  await assert.rejects(invoke('read', { path: 'host-only.txt' }), /Not in project/);
  for (const path of ['/tmp', '..', 'src/../other', '.env', 'src/.pi', 'src\\item']) {
    await assert.rejects(invoke('ls', { path }), /Invalid project path/);
  }
  session.setActiveToolsByName(['bash', 'edit', 'write']);
  assert.deepEqual(session.getActiveToolNames(), []);
});

test('changing phases also revokes previously captured tool references', async t => {
  const { session, invoke, revoke } = await fixture(t);
  revoke();
  assert.deepEqual(session.getActiveToolNames(), []);
  await assert.rejects(invoke('read', { path: 'src/menu.ts' }), /revoked/);
});
