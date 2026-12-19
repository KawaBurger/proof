import dns from 'node:dns';
import https from 'node:https';
import type { IncomingMessage } from 'node:http';
import { isIP, type LookupFunction } from 'node:net';
import ipaddr from 'ipaddr.js';
import type { QwenRegion } from '../config.js';
import { containsProviderKey } from '../credentials.js';
import { imageMime, MAX_IMAGE_BYTES, processImage, type ProcessedImage } from './codec.js';

export const QWEN_MODEL = 'qwen-image-2.1-turbo';
const regions = {
  beijing: { origin: 'https://dashscope.aliyuncs.com', micro: 100_000 },
  singapore: { origin: 'https://dashscope-intl.aliyuncs.com', micro: 113_362 },
} as const satisfies Record<QwenRegion, { origin: string; micro: number }>;

function qwenSettings(region: QwenRegion = 'beijing') {
  if (typeof region !== 'string' || !Object.hasOwn(regions, region))
    throw new ImageProviderError('千问生图地域无效。', true);
  return regions[region];
}

export const qwenImageMicro = (region: QwenRegion) => qwenSettings(region).micro;
export const IMAGE_SIZES = Object.freeze({
  '16:9': '1536x864',
  '16:10': '1440x900',
  '9:16': '864x1536',
  '1:1': '1024x1024',
  '4:3': '1152x864',
  '3:4': '864x1152',
});
export type ImageRatio = keyof typeof IMAGE_SIZES;
export type PixabayOrientation = 'all' | 'horizontal' | 'vertical';
export type PixabayCandidate = {
  id: number;
  tags: string;
  author: string;
  pageUrl: string;
  license: string;
  licenseUrl: string;
  width: number;
  height: number;
  downloadUrl: string; // Server-only, never include this field in tool output.
};

export class ImageProviderError extends Error {
  constructor(
    message: string,
    readonly confirmedFailure = false,
  ) {
    super(message);
    this.name = 'ImageProviderError';
  }
}

function deadline(signal: AbortSignal | undefined, ms: number) {
  const timer = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([timer, signal]) : timer;
}

async function boundedBody(response: Response, limit: number) {
  if (!response.body || Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel();
    throw new Error();
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) return Buffer.concat(chunks, length);
      length += value.length;
      if (length > limit) throw new Error();
      chunks.push(value);
    }
  } finally {
    await reader.cancel();
  }
}

// Only fixed provider routes ever receive credentials. Never log a
// transport exception, provider response, query string or temporary image URL.
async function providerJson(response: Response, limit: number) {
  if (
    response.status !== 200 ||
    !/^application\/json(?:;|$)/i.test(response.headers.get('content-type') ?? '')
  ) {
    await response.body?.cancel();
    throw new ImageProviderError(
      '图片服务未能返回结果。',
      [400, 401, 403, 404, 413, 422, 429].includes(response.status),
    );
  }
  return JSON.parse((await boundedBody(response, limit)).toString('utf8'));
}

export async function generateQwenImage({
  apiKey,
  region,
  prompt,
  ratio,
  reference,
  signal,
}: {
  apiKey: string;
  region?: QwenRegion;
  prompt: string;
  ratio: ImageRatio;
  reference?: Buffer;
  signal?: AbortSignal;
}): Promise<ProcessedImage & { requestId?: string }> {
  const { origin } = qwenSettings(region);
  if (
    typeof apiKey !== 'string' ||
    !apiKey.trim() ||
    typeof prompt !== 'string' ||
    !prompt.trim() ||
    prompt.length > 4500 ||
    containsProviderKey(prompt) ||
    typeof ratio !== 'string' ||
    !Object.hasOwn(IMAGE_SIZES, ratio)
  ) {
    throw new ImageProviderError('请检查生图凭据、提示词及画幅。', true);
  }
  let sent = false;
  try {
    const input = reference === undefined ? undefined : await processImage(reference, signal);
    signal?.throwIfAborted();
    const text = { text: prompt.trim() };
    const content = input
      ? [{ image: 'data:image/webp;base64,' + input.bytes.toString('base64') }, text]
      : [text];
    const body = JSON.stringify({
      model: QWEN_MODEL,
      input: { messages: [{ role: 'user', content }] },
      parameters: {
        n: 1,
        size: IMAGE_SIZES[ratio].replace('x', '*'),
        response_format: 'b64_json',
        prompt_extend: false,
        watermark: false,
      },
    });
    sent = true;
    const response = await fetch(
      origin + '/api/v1/services/aigc/multimodal-generation/generation',
      {
        method: 'POST',
        redirect: 'error',
        signal: deadline(signal, 150_000),
        headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
        body,
      },
    );
    const result = await providerJson(response, Math.ceil(MAX_IMAGE_BYTES / 3) * 4 + 65536);
    const choices = result.output?.choices;
    if (!Array.isArray(choices) || choices.length !== 1) throw new Error();
    const parts = choices[0]?.message?.content;
    if (!Array.isArray(parts) || parts.length !== 1) throw new Error();
    const data = parts[0]?.image;
    const prefix = typeof data === 'string' && /^data:(image\/(?:png|jpeg|webp));base64,/.exec(data);
    if (!prefix) throw new Error();
    const encoded = data.slice(prefix[0].length);
    if (encoded.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4) throw new Error();
    const bytes = Buffer.from(encoded, 'base64');
    if (imageMime(bytes) !== prefix[1] || bytes.toString('base64') !== encoded) throw new Error();
    const image = await processImage(bytes, signal);
    const id = response.headers.get('x-request-id') ?? result.request_id;
    return typeof id === 'string' &&
      !id.includes(apiKey) &&
      !containsProviderKey(id) &&
      /^[a-zA-Z0-9_-]{1,128}$/.test(id)
      ? { ...image, requestId: id }
      : image;
  } catch (error) {
    // A timeout, corrupted output or an interrupted response can still have
    // incurred a charge. Only a definite rejection is eligible for retry.
    if (error instanceof ImageProviderError) throw error;
    throw new ImageProviderError(
      sent ? '无法确认生图结果，请勿重复提交。' : '参考图无效或请求已取消。',
      !sent,
    );
  }
}

// Whitelist only actual image paths returned by the photo API. No credentials,
// ports, fragments, query strings, path escapes or arbitrary Pixabay endpoints.
function validDownload(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= 2048 &&
    /^https:\/\/(?:pixabay\.com\/get\/|cdn\.pixabay\.com\/photo\/(?:[0-9]+\/){5})[a-zA-Z0-9_-]+\.(?:jpe?g|png|webp)$/i.test(
      value,
    )
  );
}

function photo(hit: Record<string, unknown>): PixabayCandidate | undefined {
  const { id, user, pageURL, tags, imageWidth, imageHeight, largeImageURL, webformatURL } = hit;
  const downloadUrl = validDownload(largeImageURL) ? largeImageURL : webformatURL;
  if (
    typeof id !== 'number' ||
    !Number.isSafeInteger(id) ||
    id < 1 ||
    typeof user !== 'string' ||
    !user.trim() ||
    user.length > 100 ||
    typeof tags !== 'string' ||
    typeof pageURL !== 'string' ||
    pageURL.length > 1024 ||
    !/^https:\/\/pixabay\.com\/[\p{L}\p{N}_%/-]+\/$/u.test(pageURL) ||
    !pageURL.endsWith('-' + id + '/') ||
    /[<>\x00-\x1f]/.test(user + tags) ||
    [user, tags, pageURL].some(containsProviderKey) ||
    !validDownload(downloadUrl) ||
    typeof imageWidth !== 'number' ||
    typeof imageHeight !== 'number' ||
    !Number.isSafeInteger(imageWidth) ||
    !Number.isSafeInteger(imageHeight) ||
    imageWidth < 1 ||
    imageHeight < 1
  )
    return;
  return {
    id,
    author: user.trim(),
    pageUrl: pageURL,
    tags: tags.slice(0, 200),
    width: imageWidth,
    height: imageHeight,
    downloadUrl,
    license: 'Pixabay Content License',
    licenseUrl: 'https://pixabay.com/service/license-summary/',
  };
}

export async function searchPixabay({
  apiKey,
  query,
  orientation = 'all',
  signal,
}: {
  apiKey: string;
  query: string;
  orientation?: PixabayOrientation;
  signal?: AbortSignal;
}): Promise<PixabayCandidate[]> {
  if (
    typeof apiKey !== 'string' ||
    !apiKey.trim() ||
    typeof query !== 'string' ||
    !query.trim() ||
    query.length > 100 ||
    containsProviderKey(query) ||
    !['all', 'horizontal', 'vertical'].includes(orientation)
  ) {
    throw new ImageProviderError('请检查图库凭据、关键词及方向。', true);
  }
  try {
    signal?.throwIfAborted();
    const url = new URL('https://pixabay.com/api/');
    url.search = new URLSearchParams({
      key: apiKey,
      q: query.trim(),
      orientation,
      image_type: 'photo',
      safesearch: 'true',
      lang: /\p{Script=Han}/u.test(query) ? 'zh' : 'en',
      per_page: '6',
    }).toString();
    const response = await fetch(url, { redirect: 'error', signal: deadline(signal, 15_000) });
    const { hits } = await providerJson(response, 256 * 1024);
    if (!Array.isArray(hits)) throw new Error();
    const candidates: PixabayCandidate[] = [];
    for (const hit of hits.slice(0, 6)) {
      const item = hit && photo(hit);
      if (item) candidates.push(item);
    }
    return candidates;
  } catch {
    throw new ImageProviderError('图库检索失败。', true);
  }
}

function publicAddress(address: string) {
  if (!isIP(address) || address.includes('%') || address === '168.63.129.16') return false;
  const ip = ipaddr.parse(address);
  return ip.range() === 'unicast' && (ip.kind() === 'ipv4' || ip.match(ipaddr.parse('2000::'), 3));
}

// The socket itself uses the validated address. Keep the original host as TLS
// server name and never reuse a connection resolved by a different policy.
const publicLookup: LookupFunction = (hostname, options, callback) => {
  dns.lookup(hostname, { all: true }, (error, addresses) => {
    if (error || !addresses.length || !addresses.every(({ address }) => publicAddress(address))) {
      return callback(new Error('无可用公网地址。'), '', 4);
    }
    const pinned = addresses.find((a) => a.family === 4) ?? addresses[0];
    if (options.all) callback(null, [pinned]);
    else callback(null, pinned.address, pinned.family);
  });
};

export async function downloadPixabay({
  candidate,
  signal,
}: {
  candidate: PixabayCandidate;
  signal?: AbortSignal;
}): Promise<ProcessedImage> {
  const target = candidate?.downloadUrl;
  if (!validDownload(target)) throw new ImageProviderError('图库地址无效。', true);
  const url = new URL(target);
  const timeout = deadline(signal, 20_000);
  let response: IncomingMessage | undefined;
  try {
    timeout.throwIfAborted();
    response = await new Promise<IncomingMessage>((resolve, reject) => {
      https
        .get(
          url,
          {
            agent: false,
            lookup: publicLookup,
            rejectUnauthorized: true,
            signal: timeout,
          },
          resolve,
        )
        .on('error', reject);
    });
    const mime = response.headers['content-type']?.split(';')[0].trim().toLowerCase();
    if (
      response.statusCode !== 200 ||
      !mime ||
      !['image/jpeg', 'image/png', 'image/webp'].includes(mime) ||
      Number(response.headers['content-length']) > MAX_IMAGE_BYTES
    )
      throw new Error();
    const chunks: Buffer[] = [];
    let length = 0;
    for await (const chunk of response) {
      length += chunk.length;
      if (length > MAX_IMAGE_BYTES) throw new Error();
      chunks.push(chunk);
    }
    const bytes = Buffer.concat(chunks, length);
    if (imageMime(bytes) !== mime) throw new Error();
    return await processImage(bytes, signal);
  } catch {
    throw new ImageProviderError('图库图片下载或校验失败。', true);
  } finally {
    response?.destroy();
  }
}
