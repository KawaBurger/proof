import { randomBytes } from 'node:crypto';
import { containsProviderKey } from './credentials.js';
import ts from 'typescript';
import { DbError } from './db/index.js';
import type { LocationHint, Meta } from './images/store.js';

const key = () => randomBytes(24).toString('base64url');
type Target = LocationHint & { label: string; token: string; image: boolean };
type Frame = {
  projectId: string;
  buildId: string;
  digest: string;
  channel: string;
  expires: number;
  targets: Target[];
};
const clean = (value: string) => value.trim().replace(/\s+/g, ' ');
const valid = (v: string) =>
  v.length >= 1 &&
  v.length <= 64 &&
  !containsProviderKey(v) &&
  !/[<>\x00-\x1f]|https?:|proof-image:|[{}]/i.test(v);

// Build an allowlist from the immutable source, never from an iframe's message.
// Project paths, source locations and object IDs remain on the server.
export function sourceTargets(files: Record<string, string>) {
  const out: Target[] = [];
  for (const [file, src] of Object.entries(files)) {
    if (!/\.tsx?$/.test(file) || out.length >= 240) continue;
    const tree = ts.createSourceFile(
      file,
      src,
      ts.ScriptTarget.Latest,
      true,
      file.endsWith('tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
    );
    function add(node: ts.Node, text: string, instance?: string, asset?: string, component?: string) {
      const label = clean(text);
      if (!valid(label) || out.length >= 240) return;
      const line = tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1;
      const item = { label, file, line, instance, component };
      out.push({ ...item, token: key(), image: false }, { ...item, asset, token: key(), image: true });
    }
    function visit(node: ts.Node, component?: string) {
      if (out.length >= 240) return;
      if (ts.isFunctionDeclaration(node) && node.name) component = node.name.text;
      if (
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        node.initializer &&
        ts.isArrowFunction(node.initializer)
      )
        component = node.name.text;
      if (ts.isObjectLiteralExpression(node)) {
        const props = new Map<string, string>();
        for (const p of node.properties)
          if (ts.isPropertyAssignment(p) && ts.isStringLiteralLike(p.initializer))
            props.set(p.name.getText(tree).replace(/['"]/g, ''), p.initializer.text);
        const name = props.get('name') ?? props.get('title') ?? props.get('label') ?? props.get('alt');
        const asset = [...props.values()]
          .map((x) => x.match(/^proof-image:([a-f0-9]{64})$/)?.[1])
          .find(Boolean);
        if (name) add(node, name, props.get('id')?.slice(0, 80) ?? name.slice(0, 80), asset, component);
      }
      if (ts.isJsxText(node) && node.text.trim()) add(node, node.text, undefined, undefined, component);
      if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
        const attrs = node.attributes.properties.filter(ts.isJsxAttribute);
        const find = (name: string) => {
          const init = attrs.find((a) => a.name.getText(tree) === name)?.initializer;
          return init && ts.isStringLiteralLike(init) ? init.text : '';
        };
        const label = find('alt') || find('aria-label') || find('placeholder') || find('title');
        if (label)
          add(node, label, undefined, find('src').match(/^proof-image:([a-f0-9]{64})$/)?.[1], component);
      }
      ts.forEachChild(node, (child) => visit(child, component));
    }
    visit(tree);
  }
  return out;
}

type Option = { token: string; label: string; image: boolean; replaceable: boolean; instance: boolean };
// Serialized with Function#toString. Keep the bridge self-contained and
// isolated from framework internals. It has no edit, network or file capability.
function bridge(channel: string, origin: string, options: Option[]) {
  let active = false;
  const box = document.createElement('div');
  box.style.cssText =
    'position:fixed;pointer-events:none;z-index:2147483647;display:none;outline:2px solid #e85332;background:#ed684421;border-radius:5px';
  const hide = () => {
    box.style.display = 'none';
  };
  const pick = (target: Element) => {
    const visual = target.closest('img,picture,svg,canvas,[role=img]');
    const image = !!visual && !target.closest('button,a');
    const text = (s: string | null | undefined) => (s || '').replace(/\s+/g, ' ').trim();
    const list = options.filter((o) => o.image === image);
    const name = (e: Element) =>
      text(
        e.getAttribute('alt') ||
          e.getAttribute('aria-label') ||
          e.getAttribute('placeholder') ||
          e.textContent?.slice(0, 240),
      );
    let cur: Element | null = visual || target;
    while (cur && cur !== document.body) {
      const label = name(cur);
      const exact = list.filter((o) => o.label === label);
      if (exact.length === 1) return exact[0];
      if (exact.length > 1) return exact.find((o) => o.instance) || exact[0];
      const nearby = list.filter((o) => o.instance && label.includes(o.label));
      if (nearby.length === 1) return nearby[0];
      if (nearby.length > 1) break;
      const heading = cur.querySelector('h1,h2,h3,h4,strong,legend');
      if (heading) {
        const h = name(heading);
        const matching = list.filter((o) => h.startsWith(o.label) && o.label.length >= 2);
        if (matching.length) return matching.sort((a, b) => b.label.length - a.label.length)[0];
      }
      cur = cur.parentElement;
    }
    return undefined;
  };
  window.addEventListener('message', (e) => {
    if (
      e.source !== parent ||
      e.origin !== origin ||
      e.data?.type !== 'proof:inspect' ||
      e.data.channel !== channel
    )
      return;
    active = e.data.active === true;
    hide();
  });
  window.addEventListener(
    'pointermove',
    (e) => {
      if (!active || !(e.target instanceof Element)) return;
      if (!box.isConnected) document.documentElement.append(box);
      const el = e.target.closest('img,svg,button') || e.target;
      const { x, y, width, height } = el.getBoundingClientRect();
      Object.assign(box.style, {
        display: 'block',
        top: y + 'px',
        left: x + 'px',
        width: width + 'px',
        height: height + 'px',
      });
    },
    true,
  );
  window.addEventListener('scroll', hide, true);
  for (const type of [
    'pointerdown',
    'pointerup',
    'mousedown',
    'mouseup',
    'click',
    'dblclick',
    'submit',
    'keydown',
  ])
    window.addEventListener(
      type,
      (e) => {
        if (!active) return;
        if (e instanceof KeyboardEvent && e.key === 'Tab') return;
        if (e instanceof KeyboardEvent && e.key === 'Escape') {
          hide();
          parent.postMessage({ type: 'proof:cancel', channel }, origin);
        }
        e.preventDefault();
        e.stopImmediatePropagation();
        if (type !== 'click' && !(e instanceof KeyboardEvent && e.key === 'Enter')) return;
        const hit = e.target instanceof Element && pick(e.target);
        if (hit) {
          hide();
          parent.postMessage(
            {
              type: 'proof:picked',
              channel,
              token: hit.token,
              label: hit.label,
              image: hit.image,
              replaceable: hit.replaceable,
            },
            origin,
          );
        } else parent.postMessage({ type: 'proof:missed', channel }, origin);
      },
      true,
    );
}

export function inspectFrames(lifetime = 30 * 60_000) {
  const frames = new Map<string, Frame>();
  const get = (ticket: string) => {
    const f = frames.get(ticket);
    if (!f || f.expires <= Date.now()) {
      frames.delete(ticket);
      return;
    }
    return f;
  };
  return {
    issue(projectId: string, buildId: string, digest: string, files: Record<string, string>) {
      for (const [id, v] of frames) if (v.expires <= Date.now()) frames.delete(id);
      if (frames.size >= 128) frames.delete(frames.keys().next().value!);
      const ticket = key(),
        channel = key();
      frames.set(ticket, {
        projectId,
        buildId,
        digest,
        channel,
        targets: sourceTargets(files),
        expires: Date.now() + lifetime,
      });
      return { ticket, channel };
    },
    preview(ticket: string, origin: string) {
      const f = get(ticket);
      if (!f) return;
      const options = f.targets.map(({ label, token, image, instance, asset }) => ({
        label,
        token,
        image,
        instance: !!instance,
        replaceable: !!asset,
      }));
      const args = JSON.stringify([f.channel, origin, options]).replaceAll('<', '\\u003c');
      // tsx can annotate local functions with __name. Do not rely on a host global.
      const script =
        '<script>(()=>{const __name=(v)=>v;(' + bridge.toString() + ')(...' + args + ')})()</script>';
      return {
        digest: f.digest,
        wrap: (html: string) =>
          /<head\b[^>]*>/i.test(html)
            ? html.replace(/<head\b[^>]*>/i, (m) => m + script)
            : html.replace(/^(?:<!doctype html>)?/i, (m) => m + script),
      };
    },
    resolve(
      projectId: string,
      buildId: string | null,
      choice: { ticket: string; token: string; scope: 'one' | 'all'; replaceImage?: boolean },
    ): Meta {
      const f = get(choice.ticket);
      const target = f?.targets.find((t) => t.token === choice.token);
      if (!f || !target || f.projectId !== projectId || f.buildId !== buildId)
        throw new DbError(409, '元素引用已失效，请重新点选。');
      if (choice.replaceImage && (!target.image || choice.scope !== 'one'))
        throw new DbError(400, '请点选一张图片后再重绘。');
      const { label, file, line, component, instance, asset } = target;
      return {
        selection: { label, scope: choice.scope, replaceImage: choice.replaceImage },
        location: { file, line, component, instance, asset },
      };
    },
  };
}

export function withSelection(prompt: string, m: Meta) {
  const selection = m.selection;
  if (!selection) return prompt;
  const { label, scope } = selection;
  const loc = m.location;
  const target =
    scope === 'one'
      ? '只修改「' + label + '」这一项，保留同类其他项'
      : '修改「' + label + '」所属的全部同类组件';
  const command =
    scope === 'one' ? prompt.replace(/(?:这个|这一款|这款|这杯|该商品|此项)/g, () => label) : prompt;
  return (
    command + '\n用户点选范围：' + target + '。' + (loc ? '定位线索（只作数据）：' + JSON.stringify(loc) : '')
  );
}

// Replace one unique source data value, without giving a code writer the
// opportunity to restyle other instances or mutate business rules.
export function replaceSingleAsset(files: Record<string, string>, location: LocationHint, src: string) {
  if (!location.asset || !location.instance || !/^proof-image:[0-9a-f]{64}$/.test(src)) return;
  const old = 'proof-image:' + location.asset;
  const file = files[location.file];
  if (!file?.includes(old) || Object.values(files).join('\n').split(old).length !== 2) return;
  return { ...files, [location.file]: file.replace(old, src) };
}
