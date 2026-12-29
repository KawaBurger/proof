import type { StreamFn } from '@earendil-works/pi-agent-core';
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type Model,
  type Usage,
} from '@earendil-works/pi-ai';
import { stream } from '@earendil-works/pi-ai/api/openai-completions';
import { BudgetError, reserveCharge, type Settle } from '../budget.js';
import { containsProviderKey } from '../credentials.js';
import { MAX_WEBP_BYTES } from '../images/codec.js';

// Only this adapter receives the credential. Neither the agent transcript nor
// the generated project contains a provider client or a configurable endpoint.
export const flash: Model<'openai-completions'> = {
  api: 'openai-completions',
  baseUrl: 'https://api.deepseek.com',
  provider: 'deepseek',
  id: 'deepseek-flash',
  name: 'DeepSeek Flash',
  reasoning: true,
  input: ['text', 'image'],
  contextWindow: 1_000_000,
  maxTokens: 9000,
  cost: { input: 0.15, output: 0.6, cacheRead: 0.003, cacheWrite: 0.15 },
  compat: {
    maxTokensField: 'max_tokens',
    supportsStore: false,
    supportsDeveloperRole: false,
    supportsStrictMode: false,
    supportsUsageInStreaming: true,
    thinkingFormat: 'deepseek',
  },
};

// Only the planner's single recovery attempt uses this text-only model.
export const planPro: Model<'openai-completions'> = {
  ...flash,
  id: 'deepseek-v4-pro',
  name: 'DeepSeek V4 Pro',
  input: ['text'],
  maxTokens: 2048,
  cost: { input: 0.66, output: 1.98, cacheRead: 0.022, cacheWrite: 0.66 },
};

export class GenerationError extends Error {}

// Pi turns transport exceptions into assistant messages. Only show errors
// originating in our own budget checks, never provider-controlled text.
const budgetErrors = new WeakMap<AssistantMessage, GenerationError>();
export const budgetFailure = (message: AssistantMessage) => budgetErrors.get(message);

export type UsageRecord = Pick<Usage, 'input' | 'output' | 'cacheRead' | 'cacheWrite'> & { costUsd: number };

// USD estimate at the request's time, ignoring holiday discounts. Source:
// https://api-docs.deepseek.com/quick_start/pricing/ (2026-12-29).
export function charge(
  { input, output, cacheRead, cacheWrite }: Usage,
  date: Date,
  model = flash,
): UsageRecord {
  const day = date.getUTCDay(),
    hour = date.getUTCHours();
  const peak = day >= 1 && day <= 5 && ((hour >= 1 && hour < 4) || (hour >= 6 && hour < 10));
  const cost =
    (input + cacheWrite) * model.cost.input + output * model.cost.output + cacheRead * model.cost.cacheRead;
  return { input, output, cacheRead, cacheWrite, costUsd: (cost * (peak ? 2 : 1)) / 1e6 };
}

// Peak CNY prices throughout, including weekends. Round fractional micro-yuan up.
// https://api-docs.deepseek.com/zh-cn/quick_start/pricing/
const flashRates = { input: 2, output: 8, cachePercent: 4 };
const profiles = {
  general: { model: flash, rates: flashRates, limit: flash.maxTokens, images: 1 },
  visual: { model: flash, rates: flashRates, limit: 2048, images: 4 },
  planRetry: {
    model: planPro,
    rates: { input: 9, output: 27, cachePercent: 30 },
    limit: planPro.maxTokens,
    images: 0,
  },
};
type Purpose = keyof typeof profiles;

export function deepSeekCostMicro(
  { input, output, cacheRead, cacheWrite, totalTokens }: Usage,
  purpose: Purpose = 'general',
) {
  if (
    [input, output, cacheRead, cacheWrite, totalTokens].some((n) => !Number.isSafeInteger(n) || n < 0) ||
    input + cacheRead + cacheWrite === 0 ||
    !output ||
    input + cacheRead + cacheWrite + output !== totalTokens
  )
    return undefined;
  const { rates } = profiles[purpose];
  return (
    (input + cacheWrite) * rates.input +
    output * rates.output +
    Math.ceil((cacheRead * rates.cachePercent) / 100)
  );
}

// Bound text by its serialized UTF-8 bytes plus framing/tool overhead. Subtract
// only actual inline vision blocks, never data URLs embedded in untrusted text.
// https://api-docs.deepseek.com/zh-cn/guides/vision/ caps each at 1,024 tokens.
export function deepSeekReservation(json: string, purpose: Purpose = 'general') {
  const visual = purpose === 'visual';
  const { model, rates, limit, images } = profiles[purpose];
  const prefix = 'data:image/webp;base64,';
  const maxImage = prefix.length + 4 * Math.ceil(MAX_WEBP_BYTES / 3);
  const maxText = visual ? 65_536 : 196_608;
  if (Buffer.byteLength(json) > (visual ? maxText + 4 * maxImage : 640_000))
    throw new Error('Request rejected');
  const body = JSON.parse(json);
  if (body.model !== model.id || body.max_tokens !== limit || (body.n ?? 1) !== 1)
    throw new Error('Request rejected');
  let pictures = 0;
  for (const message of body.messages) {
    if (!Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (part.type !== 'image_url') continue;
      const url = part.image_url.url;
      if (
        ++pictures > images ||
        typeof url !== 'string' ||
        (visual && (message.role !== 'user' || url.length > maxImage)) ||
        !/^data:image\/webp;base64,[A-Za-z0-9+/=]+$/.test(url)
      )
        throw new Error('Request rejected');
      part.image_url.url = '';
    }
  }
  const bytes = Buffer.byteLength(JSON.stringify(body));
  if (bytes > maxText || (visual && !pictures)) throw new Error('Request rejected');
  return (bytes + 8192 + pictures * 1024) * rates.input + limit * rates.output;
}

export function deepSeek(apiKey: string, mode: 'general' | 'visual' = 'general'): StreamFn {
  const key = apiKey.trim();
  if (!key) throw new GenerationError('请先配置 DeepSeek 密钥。');
  return (requested, context, options) => {
    // Never accept endpoints, token limits or billing rates from the caller.
    const purpose = mode === 'general' && requested.id === planPro.id ? 'planRetry' : mode;
    const { model, limit } = profiles[purpose];
    let reserveMicro = 0,
      status = 0;
    let settle: Settle | undefined, failure: BudgetError | undefined;
    const source = stream(model, context, {
      ...options,
      apiKey: key,
      maxRetries: 0,
      timeoutMs: 120_000,
      maxTokens: limit,
      temperature: purpose === 'visual' ? 0 : 0.35,
      fetch: async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        if (url.href !== model.baseUrl + '/chat/completions' || !reserveMicro)
          throw new Error('Invalid model request');
        const amount = reserveMicro;
        reserveMicro = 0; // No SDK retry may spend the same reservation twice.
        try {
          settle = await reserveCharge('deepseek', amount);
        } catch (error) {
          if (error instanceof BudgetError) failure = error;
          throw error;
        }
        const response = await fetch(input, { ...init, redirect: 'error' });
        status = response.status;
        return response;
      },
      onPayload(body) {
        const json = JSON.stringify(body);
        if (json.includes(key) || containsProviderKey(json)) throw new Error('Request rejected');
        reserveMicro = deepSeekReservation(json, purpose);
      },
    });
    // Forward deltas immediately. Settle before Pi executes any tools or
    // starts the next turn, even if a consumer stops reading on cancellation.
    const events = createAssistantMessageEventStream();
    void (async () => {
      for await (const event of source) {
        if (event.type === 'done' || event.type === 'error') {
          const message = event.type === 'done' ? event.message : event.error;
          try {
            const rejected = [400, 401, 402, 403, 404, 413, 422, 429].includes(status);
            await settle?.(
              rejected ? 0 : event.type === 'done' ? deepSeekCostMicro(message.usage, purpose) : undefined,
            );
          } catch (error) {
            failure = error instanceof BudgetError ? error : new BudgetError('无法记录本次费用。');
          }
          if (failure) {
            const error = { ...message, stopReason: 'error' as const, errorMessage: failure.message };
            budgetErrors.set(error, new GenerationError(failure.message));
            events.push({ type: 'error', reason: 'error', error });
            break;
          }
        }
        events.push(event);
      }
      events.end();
    })();
    return events;
  };
}
