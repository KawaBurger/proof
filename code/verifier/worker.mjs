// The only I/O channel out of this disposable, networkless container is a
// size-bounded request/response protocol on stdin/stdout. No HTML reaches a
// process interpreter. The browser is the only code that loads a project.
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { chromium } from 'playwright-core';

const exec = promisify(execFile);
// Only the local CLI explicitly selects demo mode. Socket clients cannot
// control process arguments or weaken the production sandbox.
const sandbox = process.argv[2] !== '--local-demo';
const fps = 12;
const viewport = { width: 960, height: 800 };
const videoPath = '/tmp/replay.webm';
const appUrl = 'http://127.0.0.1/';
const csp =
  "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; base-uri 'none'; form-action 'none'";
const keys = new Set([
  'Enter',
  'Space',
  'Tab',
  'Escape',
  'Backspace',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
]);
const tag = 'data-proof-' + randomUUID();
let browser, page, cdp, world, recorder, project;
let visualStarted = false,
  enteredText = false;
let steps = 0,
  checkpoints = 0;

// The observation registry lives in Chromium's isolated world. The project
// cannot call into the worker or replace the DOM methods used by the observer.
function isolated(fn, ...args) {
  return inWorld(cdp, world, fn, ...args);
}
async function inWorld(client, contextId, fn, ...args) {
  const result = await client.send('Runtime.callFunctionOn', {
    executionContextId: contextId,
    awaitPromise: true,
    functionDeclaration: fn.toString(),
    arguments: args.map((value) => ({ value })),
    returnByValue: true,
  });
  if (result.exceptionDetails) throw new Error('target');
  return result.result.value;
}

function inspect(checkpoint = false) {
  const state = (globalThis.proof ??= { ids: new WeakMap(), next: 1 });
  state.targets = new Map();
  const controls = [];
  const clean = (text) => (text ?? '').trim().replace(/\s+/g, ' ').slice(0, 240);
  const selector =
    'button, a[href], input, textarea, select, [contenteditable="true"], [role="button"], [role="tab"], [role="checkbox"], [role="radio"], [role="switch"], [role="option"], [role="menuitem"], [role="slider"]';
  for (const node of document.querySelectorAll(selector)) {
    if (controls.length >= 100) break;
    const disabled = node.matches('button:disabled');
    if (
      (!disabled && node.matches(':disabled,[aria-disabled="true"]')) ||
      node.matches('[type="hidden"],[type="file"],[type="password"]') ||
      node.closest('[inert],[aria-hidden="true"]') ||
      !node.checkVisibility({ opacityProperty: true, visibilityProperty: true })
    )
      continue;
    const box = node.getBoundingClientRect();
    if (box.width < 1 || box.height < 1) continue;
    const type = node.type ?? '';
    const role =
      node.getAttribute('role') ||
      (node.localName === 'select'
        ? 'combobox'
        : node.localName === 'a'
          ? 'link'
          : ['checkbox', 'radio'].includes(type)
            ? type
            : type === 'number'
              ? 'spinbutton'
              : type === 'range'
                ? 'slider'
                : node.localName === 'button' || ['submit', 'reset', 'button'].includes(type)
                  ? 'button'
                  : 'textbox');
    const refs = (node.getAttribute('aria-labelledby') || '').split(/\s+/g).filter(Boolean);
    // Do not duplicate an editable value in the checkpoint's control name.
    // The server filters the value independently before sharing the state.
    const editable =
      checkpoint && node.matches('textarea,input:not([type=submit],[type=reset],[type=button])');
    const label =
      refs
        .map((id) => document.getElementById(id)?.innerText)
        .join(' ')
        .trim() ||
      node.getAttribute('aria-label') ||
      node.labels?.[0]?.innerText ||
      node.title ||
      node.getAttribute('placeholder') ||
      (!editable && (node.innerText || node.value)) ||
      node.name ||
      (editable ? '输入框' : '');
    let name = clean(label);
    if (!name || /^[+−×–-]$/.test(name)) {
      const context = node.closest('article,li,tr,section,fieldset') ?? node.parentElement?.parentElement;
      name = clean(
        name + ' ' + (context?.querySelector('h1,h2,h3,h4,legend')?.innerText || context?.innerText || ''),
      ).slice(0, 110);
    }
    if (node.localName === 'select') {
      name = clean(
        name +
          ' (' +
          Array.from(node.options)
            .slice(0, 16)
            .map((item) => item.label)
            .join(' / ') +
          ')',
      );
    }
    const id = state.ids.get(node) ?? 'e' + state.next++;
    state.ids.set(node, id);
    state.targets.set(id, { node, disabled });
    const control = { id, role: role.slice(0, 36), name };
    if (disabled) control.disabled = true;
    if (type === 'checkbox' || type === 'radio') control.value = String(node.checked);
    else if (role === 'combobox') control.value = clean(node.selectedOptions?.[0]?.label || node.value);
    else if (node.localName === 'input' || node.localName === 'textarea')
      control.value = node.value.slice(0, 400);
    controls.push(control);
  }
  return { text: (document.body?.innerText ?? '').slice(0, 16000), controls };
}

function mark(id, attr, kind) {
  const target = globalThis.proof?.targets?.get(id);
  if (!target?.node.isConnected || target.disabled !== target.node.matches('button:disabled')) return false;
  if (target.disabled && kind !== 'click') return false;
  target.node.setAttribute(attr, '');
  return target.disabled ? 'disabled' : 'active';
}
function hitsDisabledButton(id, x, y) {
  const node = globalThis.proof?.targets?.get(id)?.node;
  const hit = document.elementFromPoint(x, y);
  return !!(
    node?.matches('button:disabled') &&
    !node.closest('[inert],[aria-hidden="true"]') &&
    node.checkVisibility({ opacityProperty: true, visibilityProperty: true }) &&
    hit &&
    node.contains(hit)
  );
}
function pointer(x, y) {
  const dot = document.createElement('div');
  dot.setAttribute('aria-hidden', 'true');
  dot.style.cssText =
    'all:initial!important;position:fixed!important;pointer-events:none!important;z-index:2147483647!important;border:2px solid white!important;background:#e64227!important;box-shadow:0 0 0 8px #e6422755,0 1px 5px #0005!important;width:12px!important;height:12px!important;border-radius:100%!important;left:' +
    (x - 8) +
    'px!important;top:' +
    (y - 8) +
    'px!important';
  document.documentElement.append(dot);
  globalThis.proof.dot = dot;
}
function clearMarker(id, attr, keepPointer = false) {
  if (!keepPointer) globalThis.proof?.dot?.remove();
  globalThis.proof?.targets?.get(id)?.node.removeAttribute(attr);
}

// CDP supplies real compositor frames. Sample that live stream at 12 fps
// during user-visible actions only. Model round trips do not consume video time.
async function record() {
  let latest,
    frames = 0,
    timer,
    failed = false;
  const ff = spawn(
    'ffmpeg',
    [
      '-nostdin',
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'image2pipe',
      '-framerate',
      String(fps),
      '-vcodec',
      'mjpeg',
      '-i',
      'pipe:0',
      '-an',
      '-c:v',
      'libvpx',
      '-threads',
      '2',
      '-deadline',
      'realtime',
      '-cpu-used',
      '6',
      '-g',
      String(fps),
      '-pix_fmt',
      'yuv420p',
      '-crf',
      '14',
      '-b:v',
      '2100k',
      '-cluster_time_limit',
      '1000',
      '-reserve_index_space',
      '4096',
      '-fs',
      '16M',
      videoPath,
    ],
    { stdio: ['pipe', 'ignore', 'ignore'] },
  );
  ff.stdin.on('error', () => {
    failed = true;
  });
  const done = new Promise((resolve) => {
    ff.once('error', () => resolve(false));
    ff.once('exit', (code) => resolve(code === 0));
  });
  cdp.on('Page.screencastFrame', ({ sessionId, data }) => {
    void cdp.send('Page.screencastFrameAck', { sessionId }).catch(() => {});
    latest = Buffer.from(data, 'base64');
  });
  await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 92, everyNthFrame: 1 });
  for (let i = 0; i < 40 && !latest; i++) await delay(25);
  if (!latest) throw new Error('media');
  const write = () => {
    if (failed || !ff.stdin.writable || frames >= fps * 85 || ff.stdin.writableLength > 4 * 1024 * 1024) {
      failed = true;
      return;
    }
    ff.stdin.write(latest);
    frames++;
  };
  const pause = () => {
    clearInterval(timer);
    timer = undefined;
  };
  const start = () => {
    if (failed) throw new Error('media');
    if (!timer) {
      write();
      timer = setInterval(write, 1000 / fps);
    }
  };
  start();
  await delay(500);
  pause();
  return {
    start,
    pause,
    time: () => Math.round((frames * 1000) / fps),
    async finish() {
      start();
      await delay(600);
      pause();
      await cdp.send('Page.stopScreencast');
      ff.stdin.end();
      if (!(await done) || failed) throw new Error('media');
      const size = (await stat(videoPath)).size;
      if (size < 1024 || size > 16 * 1024 * 1024) throw new Error('media');
      const probe = await exec(
        'ffprobe',
        [
          '-v',
          'error',
          '-select_streams',
          'v:0',
          '-show_entries',
          'stream=codec_name,width,height:format=duration',
          '-of',
          'json',
          videoPath,
        ],
        { timeout: 5000, maxBuffer: 8192 },
      );
      const {
        streams: [track],
        format,
      } = JSON.parse(probe.stdout);
      const durationMs = Math.round(Number(format.duration) * 1000);
      if (
        track.codec_name !== 'vp8' ||
        track.width !== viewport.width ||
        track.height !== viewport.height ||
        !Number.isFinite(durationMs) ||
        Math.abs(durationMs - (frames * 1000) / fps) > 300
      )
        throw new Error('media');
      // Decode the entire bounded clip before any attempt may receive credit.
      await exec('ffmpeg', ['-v', 'error', '-xerror', '-threads', '2', '-i', videoPath, '-f', 'null', '-'], {
        timeout: 12000,
        maxBuffer: 8192,
      });
      return { durationMs, video: (await readFile(videoPath)).toString('base64') };
    },
  };
}

async function checkSandbox() {
  // Verify the blank renderer before serving any project data. Compare to
  // our own namespace depth and seccomp filter count (Docker already adds
  // one filter, as can the service manager).
  const session = await browser.newBrowserCDPSession();
  const { processInfo } = await session.send('SystemInfo.getProcessInfo');
  await session.detach();
  const renderers = processInfo.filter((item) => item.type === 'renderer');
  if (!renderers.length) throw new Error('session');
  const status = async (pid) => {
    const text = await readFile('/proc/' + pid + '/status', 'utf8');
    return {
      depth:
        text
          .match(/^NSpid:\s+(.+)$/m)?.[1]
          .trim()
          .split(/\s+/).length ?? 0,
      filters: Number(text.match(/^Seccomp_filters:\s+(\d+)$/m)?.[1]),
      restricted:
        /^NoNewPrivs:\s+1$/m.test(text) && /^CapEff:\s+0+$/m.test(text) && /^Seccomp:\s+2$/m.test(text),
    };
  };
  const parent = await status('self');
  if (!parent.restricted || !parent.depth || !parent.filters) throw new Error('session');
  for (const { id } of renderers) {
    const child = await status(id);
    if (!child.restricted || child.depth <= parent.depth || !(child.filters > parent.filters))
      throw new Error('session');
  }
}

async function loadPage(html, viewport, still = false) {
  const context = await browser.newContext({
    viewport,
    ...(still && { reducedMotion: 'reduce' }),
    deviceScaleFactor: 1,
    locale: 'zh-CN',
    acceptDownloads: false,
    serviceWorkers: 'block',
  });
  try {
    const page = await context.newPage();
    if (sandbox) await checkSandbox();
    page.setDefaultTimeout(2500);
    let served = false;
    // Fulfil only the one top-level navigation, without binding a TCP socket.
    await context.route('**/*', async (route) => {
      if (!served && route.request().isNavigationRequest() && route.request().url() === appUrl) {
        served = true;
        return route.fulfill({
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': csp },
          body: html,
        });
      }
      return route.abort('blockedbyclient');
    });
    await page.goto(appUrl, { waitUntil: 'load', timeout: 7000 });
    await delay(240);
    const cdp = await context.newCDPSession(page);
    const { frameTree } = await cdp.send('Page.getFrameTree');
    const { executionContextId: world } = await cdp.send('Page.createIsolatedWorld', {
      frameId: frameTree.frame.id,
      worldName: 'Proof verifier',
    });

    return { context, page, cdp, world };
  } catch (error) {
    await context.close().catch(() => {});
    throw error;
  }
}

async function start(html) {
  if (browser || typeof html !== 'string' || Buffer.byteLength(html) > 2 * 1024 * 1024)
    throw new Error('limit');
  browser = await chromium.launch({
    executablePath: '/usr/bin/chromium-headless-shell',
    headless: true,
    chromiumSandbox: sandbox,
    args: [
      '--disable-dev-shm-usage',
      '--disable-gpu',
      '--disable-background-networking',
      '--no-first-run',
      '--disable-extensions',
    ],
  });
  project = html;
  ({ page, cdp, world } = await loadPage(html, viewport));
  recorder = await record();
  return sandbox ? { ready: true, sandbox: true } : { ready: true };
}

// These probes execute in a new isolated world, never in the generated
// application's JavaScript environment. No text from the DOM leaves them.
function sensitivePage(masked = false, checkpoint = false) {
  const privatePattern =
    /[\w.+-]{1,100}@[\w.-]{1,100}\.[a-z]{2,15}\b|(?<!\d)1[3-9]\d{9}(?!\d)|\+\d[ \d()-]{8,20}\d|\b\d{3}[- ]\d{3}[- ]\d{4}\b|\d{14,}|(?:sk-|#invite\/|bearer\s+)[\w.-]{10,}|-----BEGIN [\w ]*PRIVATE KEY/i;
  const text = document.body?.innerText ?? '';
  if (text.length > 100000 || privatePattern.test(text)) return true;
  const fields = document.querySelectorAll('input,textarea,select,[contenteditable],[data-private],img[alt]');
  if (fields.length > 250) return true;
  for (const el of fields) {
    if (el.matches('[data-private],[contenteditable]:not([contenteditable="false"])')) return true;
    if (
      el.matches(
        'input[type=hidden],input[type=checkbox],input[type=radio],input[type=range],input[type=color]',
      )
    )
      continue;
    if (
      checkpoint &&
      el.matches('input:is([type=password],[type=file],[type=email],[type=tel])') &&
      (el.value || el.checkVisibility({ opacityProperty: true, visibilityProperty: true }))
    )
      return true;
    if (privatePattern.test(el.placeholder ?? '') || privatePattern.test(el.alt ?? '')) return true;
    // Stills mask typed fields. The original functional evidence does not.
    if (el.value && (!masked || privatePattern.test(el.value))) return true;
  }
  return false;
}

// Checkpoints use the active page without scrolling, changing motion settings
// or recording an extra action. Never send the original replay frame as a
// substitute for a masked still. The caller separately filters control values.
async function checkpoint() {
  if (++checkpoints > 12) throw new Error('limit');
  const sensitive = await isolated(sensitivePage, true, true);
  const observation = await isolated(inspect, true);
  const screenshot = await page.screenshot({
    type: 'png',
    timeout: 3200,
    mask: [
      page.locator(
        '[data-private], [contenteditable]:not([contenteditable="false"]), select, textarea, input:not([type=hidden],[type=button],[type=submit],[type=reset])',
      ),
    ],
    maskColor: '#dedad1',
  });
  if (screenshot.length > 4 * 1024 * 1024) throw new Error('limit');
  return {
    observation,
    screenshot: screenshot.toString('base64'),
    ...(sensitive || (await isolated(sensitivePage, true, true)) ? { sensitive: true } : {}),
  };
}

async function settled() {
  await Promise.race([document.fonts.ready, new Promise((resolve) => setTimeout(resolve, 750))]);
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
}

function visualChecks() {
  const width = document.documentElement.clientWidth,
    height = innerHeight;
  if (!width || !height) throw new Error('target');
  const area = (rect) => {
    const coord = (n, max) => Math.round(1000 * Math.max(0, Math.min(n / max, 1)));
    const x = coord(rect.left, width),
      y = coord(rect.top, height);
    const w = coord(rect.right, width) - x,
      h = coord(rect.bottom, height) - y;
    return w > 0 && h > 0 ? { x, y, w, h } : undefined;
  };
  const issues = [];
  const visible = (node) =>
    !node.closest('[inert],[aria-hidden="true"]') &&
    node.checkVisibility({ opacityProperty: true, visibilityProperty: true });
  const hasScrollParent = (node, axis) => {
    for (let el = node.parentElement; el && el !== document.body; el = el.parentElement) {
      const css = getComputedStyle(el);
      const style = axis === 'x' ? css.overflowX : css.overflowY;
      if (
        style !== 'visible' &&
        (axis === 'x' ? el.scrollWidth > el.clientWidth : el.scrollHeight > el.clientHeight)
      )
        return true;
    }
    return false;
  };
  // Empty React mounts count as blank. A background, pseudo-element,
  // custom element, canvas or SVG may be the entire intended composition.
  const body = document.body;
  if (!body?.innerText.trim() && body?.childElementCount < 100) {
    const nodes = document.querySelectorAll('*');
    const painted =
      nodes.length >= 160 ||
      Array.from(nodes).some((node) => {
        if (!visible(node)) return false;
        if (
          node.localName.includes('-') ||
          node.matches('svg,canvas,img,picture,video,input,textarea,button,select,iframe,progress,meter')
        )
          return true;
        const style = getComputedStyle(node);
        return (
          style.backgroundImage !== 'none' ||
          style.backgroundColor !== 'rgba(0, 0, 0, 0)' ||
          parseFloat(style.borderTopWidth) > 0 ||
          style.boxShadow !== 'none' ||
          ['::before', '::after'].some((pseudo) => getComputedStyle(node, pseudo).content !== 'none')
        );
      });
    if (!painted) return [{ kind: 'blank' }];
  }
  const page = document.scrollingElement ?? document.documentElement;
  const overflow =
    page.scrollWidth - width > Math.max(16, width * 0.04) &&
    ![document.documentElement, body].some(
      (el) => el && ['hidden', 'clip'].includes(getComputedStyle(el).overflowX),
    );
  const canScroll = page.scrollHeight > height + 2;
  const modal = document.querySelector('dialog[open],[role=dialog],[aria-modal=true],[popover]:popover-open');
  const controls = document.querySelectorAll('button,input[type=submit],input[type=button],[role=button]');
  let overflowFound = false;
  const candidates = document.querySelectorAll(
    'button,img,input,select,textarea,h1,h2,h3,p,a,table,article,main,[role=button]',
  );
  for (let index = 0; index < Math.min(candidates.length, 400) && issues.length < 8; index++) {
    const node = candidates[index];
    if (!visible(node)) continue;
    const rect = node.getBoundingClientRect();
    const box = area(rect);
    if (!box || rect.width < 16 || rect.height < 12) continue;
    if (
      overflow &&
      !overflowFound &&
      rect.right > width + 16 &&
      rect.left < width - 16 &&
      !node.closest('[aria-roledescription="carousel"],[role=listbox]') &&
      !hasScrollParent(node, 'x')
    ) {
      issues.push({ kind: 'overflow', box });
      overflowFound = true;
    }
    if (
      node.localName === 'img' &&
      node.loading !== 'lazy' &&
      (node.getAttribute('src')?.trim() || node.getAttribute('srcset')?.trim()) &&
      node.complete &&
      !node.naturalWidth &&
      rect.width >= 32 &&
      rect.height >= 32
    ) {
      issues.push({ kind: 'missing_image', box });
    }
    // A header covering a control at one scroll position does not prove
    // it is unreachable. Require a non-scrollable surface and a fixed
    // edge occluder covering five points of an otherwise enabled action.
    if (
      modal ||
      canScroll ||
      !node.matches('button,input[type=submit],input[type=button],[role=button]') ||
      !(controls.length === 1 || (node.type === 'submit' && node.form)) ||
      node.matches(':disabled,[aria-disabled="true"]') ||
      getComputedStyle(node).pointerEvents === 'none' ||
      rect.left < 0 ||
      rect.right > width ||
      rect.top < 0 ||
      rect.bottom > height ||
      rect.width < 32 ||
      rect.height < 24 ||
      hasScrollParent(node, 'y')
    )
      continue;
    const blocked = [
      [0.5, 0.5],
      [0.15, 0.2],
      [0.85, 0.2],
      [0.15, 0.8],
      [0.85, 0.8],
    ].every(([x, y]) => {
      let hit = document.elementFromPoint(rect.left + rect.width * x, rect.top + rect.height * y);
      if (!hit || node.contains(hit)) return false;
      while (hit && !hit.contains(node)) {
        if (getComputedStyle(hit).position === 'fixed') {
          const panel = hit.getBoundingClientRect();
          return panel.height < height * 0.4 && (panel.top <= 1 || panel.bottom >= height - 1);
        }
        hit = hit.parentElement;
      }
      return false;
    });
    if (blocked) issues.push({ kind: 'blocked_control', box });
  }
  return issues.slice(0, 8);
}

async function visual() {
  if (visualStarted) throw new Error('limit');
  visualStarted = true;
  const frames = [];
  for (const [view, width, height] of [
    ['desktop', 1440, 900],
    ['mobile', 390, 844],
  ]) {
    const still = await loadPage(project, { width, height }, true);
    try {
      const probe = (fn, ...args) => inWorld(still.cdp, still.world, fn, ...args);
      await probe(settled);
      const initial = await probe(visualChecks);
      const sensitive = await probe(sensitivePage, true);
      const mask = still.page.locator(
        '[data-private], [contenteditable]:not([contenteditable="false"]), select, textarea:not(:placeholder-shown), input:is([type=password],[type=email],[type=tel],[type=file]), input:not([type=checkbox],[type=radio],[type=range],[type=hidden],[type=color],[type=button],[type=submit],[type=reset]):not(:placeholder-shown)',
      );
      if (initial.length) await delay(200);
      const screenshot = await still.page.screenshot({
        type: 'png',
        timeout: 3200,
        mask: [mask],
        maskColor: '#dedad1',
        animations: 'disabled',
      });
      if (screenshot.length > 4 * 1024 * 1024) throw new Error('limit');
      const issues = initial.length
        ? (await probe(visualChecks)).filter((issue) =>
            initial.some(
              (item) => item.kind === issue.kind && JSON.stringify(item.box) === JSON.stringify(issue.box),
            ),
          )
        : [];
      frames.push({
        view,
        issues,
        screenshot: screenshot.toString('base64'),
        ...(sensitive || (await probe(sensitivePage, true)) ? { sensitive: true } : {}),
      });
    } finally {
      await still.context.close();
    }
  }
  return frames;
}

async function act({ kind, id, value }) {
  if (++steps > 40) throw new Error('limit');
  if (
    !['observe', 'click', 'fill', 'select', 'press'].includes(kind) ||
    (kind === 'press' && !keys.has(value)) ||
    (['fill', 'select'].includes(kind) && (typeof value !== 'string' || value.length > 500))
  )
    throw new Error('target');
  recorder.start();
  let performed = false;
  try {
    if (kind === 'fill') enteredText = true;
    let disabled = false;
    if (kind !== 'observe') {
      const state = /^e\d+$/.test(id) && (await isolated(mark, id, tag, kind));
      if (!state) throw new Error('target');
      disabled = state === 'disabled';
      const target = page.locator('[' + tag + ']');
      await target.scrollIntoViewIfNeeded();
      // A disabled button cannot satisfy Playwright's enabled check. Hover
      // still verifies visibility, stability and whether it receives events.
      if (disabled) await target.hover();
      const rect = await target.boundingBox();
      if (!rect) throw new Error('target');
      const x = Math.round(rect.x + rect.width / 2);
      const y = Math.round(rect.y + rect.height / 2);
      if (disabled) await page.mouse.move(x, y);
      await isolated(pointer, x, y);
      await delay(300);
      if (disabled) {
        // Recheck the exact hit point after hover effects and layout changes.
        // Send native input and let Chromium decide whether to emit a click.
        if (!(await isolated(hitsDisabledButton, id, x, y))) throw new Error('target');
        await page.mouse.down();
        await delay(85);
        await page.mouse.up();
      } else if (kind === 'click') await target.click({ delay: 85 });
      if (kind === 'fill') await target.fill(value);
      if (kind === 'select') {
        const choice = await target.evaluate(
          (el, val) =>
            Array.from(el.options ?? []).find((option) => option.value === val || option.label === val)
              ?.value,
          value,
        );
        if (choice === undefined) throw new Error('target');
        await target.selectOption(choice);
      }
      if (kind === 'press') await target.press(value);
    }
    // A click may already have submitted a form. A failed screenshot or
    // readback after that point must never request another click here.
    performed = true;
    await delay(290);
    const atMs = recorder.time();
    await isolated(clearMarker, id, tag, disabled);
    await delay(340);
    const observation = await isolated(inspect);
    const sensitive = enteredText || (await isolated(sensitivePage));
    const screenshot = await page.screenshot({ type: 'png', timeout: 2800 });
    if (screenshot.length > 4 * 1024 * 1024) throw new Error('limit');
    await delay(270);
    return {
      observation,
      screenshot: screenshot.toString('base64'),
      atMs,
      ...(sensitive || (await isolated(sensitivePage)) ? { sensitive: true } : {}),
    };
  } catch (error) {
    if (performed && error.message !== 'limit') throw new Error('media');
    throw error;
  } finally {
    recorder.pause();
    await isolated(clearMarker, id, tag).catch(() => {});
  }
}

const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of input) {
  let op, reply;
  try {
    const request = JSON.parse(line);
    op = request.op;
    if (op === 'start') reply = await start(request.html);
    else if (op === 'observe') reply = await isolated(inspect);
    else if (op === 'checkpoint') reply = await checkpoint();
    else if (op === 'act') reply = await act(request.action);
    else if (op === 'visual') reply = await visual();
    else if (op === 'finish') reply = await recorder.finish();
    else throw new Error('session');
  } catch (error) {
    reply = {
      error: ['limit', 'media', 'target'].includes(error.message)
        ? error.message
        : op === 'act' || op === 'visual' || op === 'checkpoint'
          ? 'target'
          : op === 'finish'
            ? 'media'
            : 'session',
    };
  }
  await new Promise((resolve) => process.stdout.write(JSON.stringify(reply) + '\n', resolve));
  if (op === 'finish' || (op === 'start' && reply.error)) break;
}
await browser?.close().catch(() => {});
