// Container entrypoint. Project files only live in a virtual esbuild namespace.
// Never run a generated script or import a project's configuration.
import { createRequire } from 'node:module';
import { posix } from 'node:path';
import { build, stop } from 'esbuild';

const require = createRequire(import.meta.url);
const dependencies = new Map(
  ['react', 'react/jsx-runtime', 'react-dom/client'].map(name => [name, require.resolve(name)]),
);
const entry = `
  import { createRoot } from 'react-dom/client';
  import App from './src/App.tsx';
  createRoot(document.getElementById('root')).render(<App />);
`;

function projectFiles(files) {
  return {
    name: 'proof',
    setup(ctx) {
      ctx.onResolve({ filter: /^proof-entry$/ }, ({ kind }) =>
        kind === 'entry-point' ? { path: 'entry.tsx', namespace: 'project' } : undefined);
      ctx.onResolve({ filter: /.*/, namespace: 'project' }, ({ path, importer, kind }) => {
        const dep = dependencies.get(path);
        if (dep && kind !== 'import-rule' && kind !== 'url-token') return { path: dep };
        if (kind === 'url-token' && /^#[a-zA-Z0-9_-]+$/.test(path)) return { path, external: true };
        if (kind !== 'url-token' && /^\.{1,2}\//.test(path)) {
          const base = posix.join(posix.dirname(importer), path);
          const target = [base, base + '.ts', base + '.tsx', base + '/index.ts', base + '/index.tsx']
            .find(file => Object.hasOwn(files, file));
          if (target) return { path: target, namespace: 'project' };
        }
        return { errors: [{ text: 'invalid_import' }] };
      });
      ctx.onLoad({ filter: /.*/, namespace: 'project' }, ({ path }) => ({
        contents: path === 'entry.tsx' ? entry : files[path],
        loader: posix.extname(path).slice(1),
      }));
    },
  };
}

async function compile(files) {
  const result = await build({
    entryPoints: ['proof-entry'], outfile: 'app.js', bundle: true, write: false, logLevel: 'silent',
    plugins: [projectFiles(files)], platform: 'browser', format: 'iife', target: 'es2020',
    tsconfigRaw: { compilerOptions: { verbatimModuleSyntax: true } },
    jsx: 'automatic', minify: true, legalComments: 'none', define: { 'process.env.NODE_ENV': '"production"' },
    logOverride: { 'unsupported-dynamic-import': 'error', 'unsupported-require-call': 'error' },
  });
  const js = result.outputFiles.find(f => f.path.endsWith('.js')).text;
  const css = result.outputFiles.find(f => f.path.endsWith('.css'))?.text ?? '';
  // esbuild escapes the closing tags with its default inline-script and inline-style settings.
  if (/<\/script\b/i.test(js) || /<\/style\b/i.test(css)) return { error: 'unsafe_markup' };
  const html = `<!doctype html><html lang="zh-CN"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Proof</title><style>${css}</style></head><body><div id="root"></div><script>${js}</script></body></html>`;
  if (Buffer.byteLength(html) > 2 * 1024 * 1024) return { error: 'output_limit' };
  return { html };
}

async function main() {
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > 1024 * 1024) return { error: 'invalid_source' };
    chunks.push(chunk);
  }
  return compile(JSON.parse(Buffer.concat(chunks).toString('utf8')));
}

try {
  process.stdout.write(JSON.stringify(await main()));
} catch (err) {
  const issue = err.errors?.[0];
  const loc = issue?.location;
  process.stdout.write(JSON.stringify({
    error: issue?.text === 'invalid_import' ? 'invalid_import' : 'compile_failed',
    file: loc?.file?.replace(/^project:/, ''), line: loc?.line, column: loc?.column + 1,
  }));
} finally {
  stop();
}
