import { createHash } from 'node:crypto';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import { Type, type Static, type TSchema } from 'typebox';
import { Check } from 'typebox/value';
import { encodeSources, isSourcePath } from '../snapshots.js';

const maxBytes = 1024 * 1024;
const maxFiles = 64;
const maxEdits = 8;
const maxRead = 16_000;
const directoryPattern = /^src(?:\/[a-zA-Z0-9_-]+)*$/;
const path = Type.String({ minLength: 1, maxLength: 160 });
const line = Type.Optional(Type.Integer({ minimum: 1, maximum: maxBytes + 1 }));
const strict = { additionalProperties: false };
const change = Type.Object(
  {
    path,
    content: Type.Optional(Type.String({ maxLength: maxBytes })),
    oldText: Type.Optional(Type.String({ minLength: 1, maxLength: maxBytes })),
    remove: Type.Optional(Type.Boolean()),
  },
  strict,
);
const batch = Type.Object(
  {
    revision: Type.String({ pattern: '^[0-9a-f]{16}$' }),
    files: Type.Array(change, { minItems: 1, maxItems: maxFiles }),
  },
  strict,
);

function checkPath(name: string) {
  if (!isSourcePath(name)) throw new Error('仅允许 src 目录下的 .tsx、.ts 和 .css 文件，使用项目相对路径。');
}

function directoryPrefix(dir = '.') {
  if (dir === '.') return '';
  const clean = dir.endsWith('/') ? dir.slice(0, -1) : dir;
  if (!directoryPattern.test(clean) || clean.split('/').includes('node_modules')) {
    throw new Error('仅允许访问项目目录。');
  }
  return clean + '/';
}

function fingerprint(value: string) {
  return createHash('sha256').update(value).digest('hex').slice(0, 16);
}

function apply(files: Map<string, string>, { path, content, oldText, remove }: Static<typeof change>) {
  checkPath(path);
  const before = files.get(path);
  if (remove) {
    if (content !== undefined || oldText !== undefined || before === undefined || path === 'src/App.tsx') {
      throw new Error('删除仅传 path 与 remove:true，须指定存在的非入口文件。');
    }
    files.delete(path);
    return;
  }
  if (content === undefined || content.includes('\0')) throw new Error('需要纯文本 content。');
  if (oldText === undefined) {
    files.set(path, content);
    return;
  }
  const at = before?.indexOf(oldText) ?? -1;
  if (before === undefined || at === -1 || before.indexOf(oldText, at + 1) !== -1) {
    throw new Error('oldText 必须在指定文件中恰好出现一次。请先 read，再复制包含上下文的原文。');
  }
  // Slicing preserves literal replacement text such as "$&" in generated source.
  files.set(path, before.slice(0, at) + content + before.slice(at + oldText.length));
}

type Output = { text: string; truncated?: boolean };

export function createWorkspace(
  initial: Record<string, string>,
  signal: AbortSignal,
  patchOnly?: 'css' | 'existing',
) {
  // Paths are only keys in this map. No filesystem, subprocess or network adapters exist here.
  let files = new Map(Object.entries(initial));
  let encoded = encodeSources(initial, { partial: true });
  let count = 0;
  let revision = fingerprint(encoded);

  function scoped<S extends TSchema>(
    name: string,
    description: string,
    parameters: S,
    run: (args: Static<S>) => Output,
  ): AgentTool<any> {
    return {
      name,
      label: name,
      description,
      parameters,
      executionMode: 'sequential',
      replay: name === 'edit_files' ? 'never' : 'safe',
      async execute(_id, args: unknown, callSignal) {
        signal.throwIfAborted();
        callSignal?.throwIfAborted();
        if (!Check(parameters, args)) throw new Error('工具参数无效，请按工具定义填写。');
        const result = run(args);
        const truncated = result.truncated || result.text.length > maxRead;
        const text =
          'revision=' + revision + '\n' + result.text.slice(0, maxRead) + (truncated ? '\n[已截断]' : '');
        return { content: [{ type: 'text', text }], details: { revision, truncated } };
      },
    };
  }

  const ls = scoped(
    'ls',
    '列出项目目录的直接子项，返回当前 revision。默认根目录 .，可传 src 或其子目录。',
    Type.Object({ path: Type.Optional(path) }, strict),
    ({ path }) => {
      const prefix = directoryPrefix(path);
      const names = new Set<string>();
      for (const name of files.keys()) {
        if (!name.startsWith(prefix)) continue;
        const relative = name.slice(prefix.length);
        const slash = relative.indexOf('/');
        names.add(slash < 0 ? relative : relative.slice(0, slash + 1));
      }
      return { text: [...names].sort().join('\n') || '(empty)' };
    },
  );

  const read = scoped(
    'read',
    '按项目相对路径读源码。可传从 1 开始的 startLine 与 endLine，含首尾行。返回 revision 和文件摘要。',
    Type.Object({ path, startLine: line, endLine: line }, strict),
    ({ path, startLine = 1, endLine }) => {
      checkPath(path);
      const source = files.get(path);
      if (source === undefined) throw new Error('项目中没有此文件。');
      const lines = source.split('\n');
      const end = Math.min(endLine ?? lines.length, lines.length);
      if (startLine > end) throw new Error('读取范围无效或超过文件行数。');
      const header =
        path + ' digest=' + fingerprint(source) + ' lines=' + startLine + '-' + end + '/' + lines.length;
      return { text: header + '\n' + lines.slice(startLine - 1, end).join('\n') };
    },
  );

  const grep = scoped(
    'grep',
    '按字面文本搜索项目，返回文件、行号和匹配片段，最多 40 行。可传相对目录或文件路径。',
    Type.Object({ query: Type.String({ minLength: 1, maxLength: 160 }), path: Type.Optional(path) }, strict),
    ({ query, path }) => {
      const file = path && files.has(path) ? path : undefined;
      const prefix = file ? '' : directoryPrefix(path);
      const hits: string[] = [];
      for (const [name, source] of files) {
        if (file ? file !== name : !name.startsWith(prefix)) continue;
        const lines = source.split('\n');
        for (let i = 0; i < lines.length; i++) {
          const at = lines[i].indexOf(query);
          if (at < 0) continue;
          if (hits.length === 40) return { text: hits.join('\n'), truncated: true };
          const snippet = lines[i].slice(Math.max(0, at - 60), at + query.length + 70);
          hits.push(name + ':' + (i + 1) + ':' + snippet);
        }
      }
      return { text: hits.join('\n') || '(no matches)' };
    },
  );

  const edit = scoped(
    'edit_files',
    (patchOnly
      ? '用最新 revision 提交局部修复。files 数组每项必须为 {path,oldText,content} 唯一原文替换。仅可修改现有的' +
        (patchOnly === 'css' ? ' CSS 文件。' : '项目文件。')
      : '用最新 revision 一次提交多项修改。files 数组每项为 {path,content} 新建或完整覆盖，' +
        '{path,oldText,content} 唯一原文替换，或 {path,remove:true} 删除。路径仅限 src 下 TS、TSX、CSS。') +
      '按顺序原子应用，失败时都不写入。每轮最多成功编辑 8 批，返回新 revision。',
    batch,
    (args) => {
      if (args.revision !== revision) throw new Error('revision 已过期，请重新 ls 或 read 后再编辑。');
      if (count >= maxEdits) throw new Error('本轮已达到 8 批编辑上限。');
      const draft = new Map(files);
      let submittedBytes = 0;
      for (const item of args.files) {
        if (patchOnly === 'css' && !item.path.endsWith('.css'))
          throw new Error('本轮只允许在已有 CSS 文件中局部调整布局。');
        if (patchOnly && (item.remove || !item.oldText || !draft.has(item.path)))
          throw new Error('本轮仅允许用 oldText 对现有文件做局部替换。');
        submittedBytes += Buffer.byteLength(item.content ?? '') + Buffer.byteLength(item.oldText ?? '');
        if (submittedBytes > 2 * maxBytes) throw new Error('单批提交内容超过 2 MiB。');
        apply(draft, item);
      }
      const next = encodeSources(Object.fromEntries(draft), { partial: true });
      if (next === encoded) throw new Error('文件没有变化，请检查修改内容。');
      // No await occurs between checking the revision and committing the full batch.
      files = draft;
      encoded = next;
      // An edit followed by an undo still invalidates the old revision.
      revision = fingerprint(++count + ':' + encoded);
      return { text: '已应用 ' + args.files.length + ' 项修改，当前共 ' + files.size + ' 个文件。' };
    },
  );

  return {
    tools: [ls, read, grep, edit],
    files: () => Object.fromEntries(files),
    revision: () => revision,
    edits: () => count,
  };
}
