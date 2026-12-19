import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import dns from 'node:dns';
import { EventEmitter } from 'node:events';
import https from 'node:https';
import { isIP } from 'node:net';
import { Readable } from 'node:stream';
import test, { type TestContext } from 'node:test';
import sharp from 'sharp';
import { loadConfig, type QwenRegion } from '../server/config.js';
import { MAX_IMAGE_BYTES, MAX_WEBP_BYTES, processImage } from '../server/images/codec.js';
import {
  downloadPixabay,
  generateQwenImage,
  ImageProviderError,
  qwenImageMicro,
  searchPixabay,
  type PixabayCandidate,
} from '../server/images/providers.js';

const apiKey = 'test-private-credential';
const draw = { apiKey, prompt: '咖啡馆的首屏', ratio: '16:9' as const };
const search = { apiKey, query: '黑咖啡 & 茶', orientation: 'horizontal' as const };
const hit = {
  id: 195893,
  tags: 'coffee, tea',
  user: 'example',
  imageWidth: 4000,
  imageHeight: 2250,
  pageURL: 'https://pixabay.com/en/blossom-bloom-flower-195893/',
  largeImageURL: 'https://pixabay.com/get/ed6a99fd0a76647_1280.jpg',
};
const candidate: PixabayCandidate = {
  id: hit.id,
  tags: hit.tags,
  author: hit.user,
  pageUrl: hit.pageURL,
  downloadUrl: hit.largeImageURL,
  width: hit.imageWidth,
  height: hit.imageHeight,
  license: 'Pixabay Content License',
  licenseUrl: 'https://pixabay.com/service/license-summary/',
};
const create = { width: 48, height: 24, channels: 4 as const, background: '#ff000088' };
const png = await sharp({ create }).withMetadata().png().toBuffer();
const asDataUrl = 'data:image/png;base64,' + png.toString('base64');
const qwenReply = (...images: string[]) =>
  Response.json({
    request_id: 'job-1',
    output: { choices: [{ message: { role: 'assistant', content: images.map((image) => ({ image })) } }] },
  });

test('isolated decoder auto-orients, removes metadata and preserves transparent pixels', async () => {
  const result = await processImage(png);
  assert.equal(result.mime, 'image/webp');
  const decoded = await sharp(result.bytes).metadata();
  assert.equal(decoded.format, 'webp');
  assert.equal(decoded.hasAlpha, true);
  assert.equal(decoded.exif, undefined);
  assert.equal(decoded.icc, undefined);
  assert.equal(decoded.width, result.width);
  assert.equal(decoded.height, result.height);
  const jpeg = await sharp({ create }).withMetadata({ orientation: 6 }).jpeg().toBuffer();
  const rotated = await processImage(jpeg);
  assert.deepEqual([rotated.width, rotated.height], [24, 48]);
  const webp = await processImage(rotated.bytes);
  assert.equal(webp.width, 24);
});

test('decoder caps even high-entropy images and rejects invalid, oversized and truncated files', async () => {
  const pixels = randomBytes(1700 * 1200 * 3);
  const noisy = await sharp(pixels, { raw: { width: 1700, height: 1200, channels: 3 } })
    .png()
    .toBuffer();
  const compressed = await processImage(noisy);
  assert.ok(compressed.bytes.length <= MAX_WEBP_BYTES);
  assert.ok(compressed.width <= 1600);
  const huge = await sharp({ create: { ...create, width: 4000, height: 3000 } })
    .png()
    .toBuffer();
  for (const bad of [
    Buffer.from('<svg><script>secret()</script></svg>'),
    Buffer.from('<html/>'),
    Buffer.from('GIF89a'),
    Buffer.from('RIFFxxxxWEBP'),
    png.subarray(0, 35),
    Buffer.concat([png, Buffer.alloc(MAX_IMAGE_BYTES)]),
    huge,
  ])
    await assert.rejects(processImage(bad), /图片/);
  await assert.rejects(processImage(png, AbortSignal.abort(apiKey)), { name: 'AbortError' });
  const aborter = new AbortController();
  const decoding = processImage(noisy, aborter.signal);
  aborter.abort(apiKey);
  await assert.rejects(decoding, { name: 'AbortError' });
});

test('Qwen uses the default Beijing endpoint and one base64 result for both generation and editing', async (t) => {
  const requests: { url: string; options: RequestInit }[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    requests.push({ url, options });
    return qwenReply(asDataUrl);
  });
  for (const reference of [undefined, png]) {
    const result = await generateQwenImage({ ...draw, reference });
    assert.equal(result.requestId, 'job-1');
    assert.equal(result.mime, 'image/webp');
    const { url, options } = requests.at(-1)!;
    assert.equal(url, 'https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation');
    assert.equal(options.method, 'POST');
    assert.equal(options.redirect, 'error');
    assert.equal(new Headers(options.headers).get('authorization'), 'Bearer ' + apiKey);
    const body = JSON.parse(String(options.body));
    assert.equal(body.model, 'qwen-image-2.1-turbo');
    assert.deepEqual(body.parameters, {
      n: 1,
      size: '1536*864',
      response_format: 'b64_json',
      prompt_extend: false,
      watermark: false,
    });
    assert.equal(body.input.messages.length, 1);
    const [{ role, content }] = body.input.messages;
    assert.equal(role, 'user');
    assert.deepEqual(content.at(-1), { text: draw.prompt });
    if (!reference) assert.equal(content.length, 1);
    else {
      assert.equal(content.length, 2);
      assert.match(content[0].image, /^data:image\/webp;base64,/);
      const sanitized = await sharp(Buffer.from(content[0].image.split(',')[1], 'base64')).metadata();
      assert.equal(sanitized.exif, undefined);
      assert.equal(sanitized.format, 'webp');
    }
  }
  assert.equal(requests.length, 2);
  assert.equal(loadConfig({}).qwenRegion, 'beijing');
  assert.equal(qwenImageMicro(loadConfig({ PROOF_QWEN_REGION: 'beijing' }).qwenRegion), 100_000);
});

test('Singapore uses its fixed endpoint for both generation and editing, with no untrusted region fallback', async (t) => {
  const calls = t.mock.method(globalThis, 'fetch', async () => qwenReply(asDataUrl));
  const { qwenRegion: region } = loadConfig({ PROOF_QWEN_REGION: 'singapore' });
  assert.equal(qwenImageMicro(region), 113_362);
  for (const reference of [undefined, png]) {
    await generateQwenImage({ ...draw, reference, region });
    const [url, options] = calls.mock.calls.at(-1)!.arguments;
    assert.equal(url, 'https://dashscope-intl.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation');
    assert.equal(options?.method, 'POST');
    assert.equal(options?.redirect, 'error');
    assert.equal(new Headers(options?.headers).get('authorization'), 'Bearer ' + apiKey);
    const body = JSON.parse(String(options?.body));
    assert.equal(body.model, 'qwen-image-2.1-turbo');
    assert.equal(body.parameters.n, 1);
    assert.equal(body.parameters.response_format, 'b64_json');
    assert.equal(body.input.messages[0].content.length, reference ? 2 : 1);
  }
  for (const invalid of ['', ' singapore', 'Beijing', 'us', 'toString', '__proto__', 'https://attacker.invalid']) {
    assert.throws(() => loadConfig({ PROOF_QWEN_REGION: invalid }));
    await assert.rejects(generateQwenImage({ ...draw, region: invalid as QwenRegion }), { confirmedFailure: true });
  }
  assert.equal(calls.mock.callCount(), 2);
});

test('input validation and cancellation happen before a billable request', async (t) => {
  const calls = t.mock.method(globalThis, 'fetch', () => {
    throw new Error(apiKey);
  });
  for (const override of [
    { prompt: ' ' },
    { prompt: '茶'.repeat(4501) },
    { apiKey: '' },
    { signal: AbortSignal.abort() },
    { reference: Buffer.from('https://attacker.invalid/') },
    { ratio: 'toString' as '16:9' },
  ])
    await assert.rejects(generateQwenImage({ ...draw, ...override }), { confirmedFailure: true });
  await assert.rejects(searchPixabay({ ...search, query: 'x'.repeat(101) }));
  await assert.rejects(searchPixabay({ ...search, signal: AbortSignal.abort() }));
  assert.equal(calls.mock.callCount(), 0);
});

test('no retry or URL fallback for unknown paid outcomes, no leakage of provider diagnostics', async (t) => {
  const responses = [
    new Response(apiKey, { status: 403 }),
    new Response(apiKey, { status: 500 }),
    qwenReply('https://attacker.invalid/' + apiKey),
    qwenReply('data:image/png;base64,!!' + png.toString('base64')),
    qwenReply(asDataUrl.replace('image/png', 'image/jpeg')),
    qwenReply(asDataUrl, asDataUrl),
    Response.json({}, { headers: { 'content-length': String(MAX_IMAGE_BYTES * 2) } }),
  ];
  const attempts = responses.length + 1;
  const calls = t.mock.method(globalThis, 'fetch', async () => {
    if (responses.length) return responses.shift();
    throw new Error('https://unknown.invalid/?key=' + apiKey);
  });
  for (let i = 0; i < attempts; ++i) {
    await assert.rejects(generateQwenImage(draw), (error) => {
      assert.ok(error instanceof ImageProviderError);
      assert.equal(error.confirmedFailure, i === 0);
      assert.ok(!String(error.stack).includes(apiKey));
      assert.equal(error.cause, undefined);
      return true;
    });
  }
  await assert.rejects(searchPixabay(search), (error) => !String(error).includes(apiKey));
  assert.equal(calls.mock.callCount(), attempts + 1);
});

test('Pixabay encodes search terms, limits results, retains credits and filters untrusted links', async (t) => {
  let request: URL;
  let redirect: string;
  t.mock.method(globalThis, 'fetch', async (url: URL, options: RequestInit) => {
    request = url;
    redirect = options.redirect!;
    return Response.json({
      hits: [
        hit,
        { ...hit, pageURL: 'https://attacker.invalid/photos/thing-195893/' },
        { ...hit, largeImageURL: 'http://localhost/private' },
        { ...hit, user: '' },
        null,
        {},
        hit,
      ],
    });
  });
  assert.deepEqual(await searchPixabay(search), [candidate]);
  assert.equal(redirect!, 'error');
  assert.equal(request!.origin + request!.pathname, 'https://pixabay.com/api/');
  assert.deepEqual(Object.fromEntries(request!.searchParams), {
    key: apiKey,
    q: search.query,
    orientation: 'horizontal',
    image_type: 'photo',
    safesearch: 'true',
    lang: 'zh',
    per_page: '6',
  });
});

test('invalid download paths are rejected before opening a socket', async (t) => {
  const calls = t.mock.method(https, 'get', () => {
    throw new Error();
  });
  for (const downloadUrl of [
    'http://pixabay.com/get/a.jpg',
    'https://pixabay.com:8443/get/a.jpg',
    'https://127.0.0.1/get/a.jpg',
    'https://pixabay.com.attacker.invalid/get/a.jpg',
    'https://bad@pixabay.com/get/a.jpg',
    'https://pixabay.com/get/a.jpg?key=x',
    'https://pixabay.com/get/../api/',
    'https://pixabay.com/get/a.svg',
    'https://pixabay.com/api/',
    'https://cdn.pixabay.com/photo/2013/10/15/09/12/../a.jpg',
    'file:///etc/passwd',
  ])
    await assert.rejects(downloadPixabay({ candidate: { ...candidate, downloadUrl } }));
  await assert.rejects(downloadPixabay({ candidate, signal: AbortSignal.abort() }));
  assert.equal(calls.mock.callCount(), 0);
});

function mockDownload(t: TestContext) {
  const response = {
    addresses: ['142.250.72.196', '2606:4700::1111'],
    statusCode: 200,
    headers: { 'content-type': 'image/png' } as Record<string, string>,
    chunks: [png],
    pinned: [] as unknown[],
  };
  const resolver = t.mock.method(
    dns,
    'lookup',
    (
      host: string,
      options: dns.LookupOptions,
      done: (error: null, addresses: dns.LookupAddress[]) => void,
    ) => {
      assert.equal(host, 'pixabay.com');
      assert.equal(options.all, true);
      done(
        null,
        response.addresses.map((address) => ({ address, family: isIP(address) })),
      );
    },
  );
  const calls = t.mock.method(https, 'get', (url: URL, options: https.RequestOptions, resolve: Function) => {
    assert.equal(options.agent, false);
    assert.equal(options.rejectUnauthorized, true);
    assert.equal(options.headers, undefined);
    const request = new EventEmitter();
    queueMicrotask(() =>
      options.lookup!(url.hostname, { all: true }, (error, address) => {
        if (error) return request.emit('error', error);
        response.pinned.push(address);
        resolve(
          Object.assign(Readable.from(response.chunks), {
            headers: response.headers,
            statusCode: response.statusCode,
          }),
        );
      }),
    );
    return request;
  });
  return { response, calls, resolver };
}

test('the HTTPS connection pins one approved public IP and rejects mixed private DNS answers', async (t) => {
  const { response, resolver } = mockDownload(t);
  const image = await downloadPixabay({ candidate });
  assert.equal(image.mime, 'image/webp');
  assert.equal(resolver.mock.callCount(), 1);
  assert.deepEqual(response.pinned, [[{ address: '142.250.72.196', family: 4 }]]);
  for (const bad of [
    '0.0.0.0',
    '127.0.0.1',
    '192.168.1.1',
    '10.2.0.1',
    '172.31.0.1',
    '169.254.169.254',
    '100.100.100.200',
    '198.18.1.3',
    '168.63.129.16',
    '::1',
    'fe80::1',
    'fc00::1',
    '::ffff:127.0.0.1',
    '64:ff9b::7f00:1',
    '2001:db8::1',
    '2002:7f00:1::',
  ]) {
    response.addresses = ['142.250.72.196', bad];
    await assert.rejects(downloadPixabay({ candidate }));
  }
  assert.equal(response.pinned.length, 1);
});

test('a redirect, false MIME type or excessive byte count cannot be imported', async (t) => {
  const { response, calls } = mockDownload(t);
  response.statusCode = 302;
  response.headers.location = 'https://pixabay.com/get/second.jpg';
  await assert.rejects(downloadPixabay({ candidate }));
  assert.equal(calls.mock.callCount(), 1);
  response.statusCode = 200;
  for (const type of ['image/jpeg', 'image/svg+xml', 'text/html']) {
    response.headers['content-type'] = type;
    await assert.rejects(downloadPixabay({ candidate }));
  }
  response.headers['content-type'] = 'image/png';
  response.headers['content-length'] = String(MAX_IMAGE_BYTES + 1);
  await assert.rejects(downloadPixabay({ candidate }));
  delete response.headers['content-length'];
  response.chunks = [png, Buffer.alloc(MAX_IMAGE_BYTES)];
  await assert.rejects(downloadPixabay({ candidate }));
});
