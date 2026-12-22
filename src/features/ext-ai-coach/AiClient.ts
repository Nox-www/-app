/**
 * 插件 · ext-ai-coach · AiClient.ts
 * --------------------------------------------------------
 * 通用 OpenAI Chat Completions 兼容客户端（零第三方依赖，纯 fetch）：
 *   ✅ DeepSeek    https://api.deepseek.com/v1          deepseek-chat
 *   ✅ 通义千问     https://dashscope.aliyuncs.com/compatible-mode/v1  qwen-plus
 *   ✅ MiniMax     https://api.minimax.chat/v1          MiniMax-Text-01
 *   ✅ Kimi        https://api.moonshot.cn/v1           moonshot-v1-8k
 *   ✅ 智谱 GLM    https://open.bigmodel.cn/api/paas/v4 glm-4-flash
 *   ✅ 任何自建中转 / Ollama / vLLM / OneAPI（只要兼容 /chat/completions）
 *
 * 设计要点：
 *   1. BaseURL 智能补全：填 .../v1、直接填 .../chat/completions 都能跑。
 *   2. 超时 + 取消 + 中文可执行错误提示（401/404/429/5xx 分别给出下一步动作）。
 *   3. chatJson 内置「去 ```json 围栏 / 截取平衡括号 / 修尾逗号」三级 JSON 容错。
 *   4. 不做任何日志打印 API Key，绝不把密钥写进错误信息。
 */

import type { AiChatMessage, AiChatOptions, AiClientConfig } from './types';

export type AiErrorCode =
  | 'not_configured'
  | 'network'
  | 'timeout'
  | 'http'
  | 'empty_response'
  | 'json_parse'
  | 'aborted';

export class AiClientError extends Error {
  public readonly code: AiErrorCode;
  public readonly status?: number;
  public readonly detail?: string;
  /** 模型原始输出片段（JSON 解析失败时供 UI/降级逻辑使用） */
  public readonly rawText?: string;

  constructor(
    code: AiErrorCode,
    message: string,
    extra: { status?: number; detail?: string; rawText?: string } = {}
  ) {
    super(message);
    this.name = 'AiClientError';
    this.code = code;
    this.status = extra.status;
    this.detail = extra.detail;
    this.rawText = extra.rawText;
  }
}

/** 任意异常 -> 一句人话（UI 直接展示） */
export function describeAiError(error: unknown): string {
  if (error instanceof AiClientError) return error.message;
  if (error instanceof Error) {
    if (error.name === 'AbortError') return '请求已取消。';
    return error.message;
  }
  return String(error);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function compactSnippet(text: string, maxLength = 260): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, maxLength);
}

/**
 * BaseURL -> 完整的 chat/completions 地址。
 * - https://api.deepseek.com/v1           -> .../v1/chat/completions
 * - https://api.deepseek.com              -> .../v1/chat/completions
 * - https://open.bigmodel.cn/api/paas/v4  -> .../v4/chat/completions
 * - https://xx.com/v1/chat/completions    -> 原样返回
 */
export function resolveChatCompletionsUrl(baseUrl: string): string {
  let url = baseUrl.trim();
  if (url.length === 0) {
    throw new AiClientError('not_configured', '尚未填写 API BaseURL。请到「我的 / 设置 → AI 教练」配置。');
  }
  if (!/^https?:\/\//i.test(url)) {
    url = 'https://' + url;
  }
  url = url.replace(/\/+$/, '');
  if (/\/chat\/completions$/i.test(url)) return url;
  if (/\/v\d+(\.\d+)?$/i.test(url)) return url + '/chat/completions';
  return url + '/v1/chat/completions';
}

/** 平铺任意 OpenAI 兼容响应中的正文（choices/message/content 数组等） */
function contentToText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    return value.map((item) => contentToText(item)).filter((item) => item.length > 0).join('');
  }
  const record = asRecord(value);
  if (record === null) return '';
  return contentToText(record.text ?? record.content ?? record.value ?? '');
}

export function extractMessageContent(data: unknown): string {
  if (typeof data === 'string') return data.trim();
  const root = asRecord(data);
  if (root === null) return '';

  const choices = root.choices;
  if (Array.isArray(choices) && choices.length > 0) {
    const first = asRecord(choices[0]);
    if (first !== null) {
      const message = asRecord(first.message);
      if (message !== null) {
        const text = contentToText(message.content);
        if (text.length > 0) return text.trim();
      }
      const text = contentToText(first.text);
      if (text.length > 0) return text.trim();
    }
  }

  for (const key of ['output_text', 'reply', 'response', 'content', 'text', 'answer']) {
    const text = contentToText(root[key]);
    if (text.length > 0) return text.trim();
  }

  const nested = asRecord(root.data);
  if (nested !== null) {
    return extractMessageContent(nested);
  }
  return '';
}

function friendlyHttpMessage(status: number, snippet: string): string {
  if (status === 401 || status === 403) {
    return 'API Key 无效或没有该模型权限（' + String(status) + '）。请检查 Key 是否复制完整、模型是否已开通。';
  }
  if (status === 404) {
    return '接口地址或模型名不存在（404）。请确认 BaseURL 形如 https://xxx/v1，并核对模型名拼写。';
  }
  if (status === 429) {
    return '请求太频繁或账户额度不足（429）。等几秒再试，或到服务商控制台确认余额。';
  }
  if (status === 400) {
    return '模型拒绝了这次请求（400）：' + (snippet.length > 0 ? snippet : '请检查模型名与参数');
  }
  if (status >= 500) {
    return '模型服务暂时不可用（' + String(status) + '），稍后重试即可。';
  }
  return '请求失败（HTTP ' + String(status) + '）：' + (snippet.length > 0 ? snippet : '未知错误');
}

/** 截取第一个平衡的 JSON 对象 / 数组（自动跳过前置寒暄与 ``` 围栏） */
function sliceBalancedJson(text: string): string | null {
  const startObject = text.indexOf('{');
  const startArray = text.indexOf('[');
  let start = -1;
  if (startObject === -1) start = startArray;
  else if (startArray === -1) start = startObject;
  else start = Math.min(startObject, startArray);
  if (start === -1) return null;

  const open = text.charAt(start);
  const close = open === '{' ? '}' : ']';
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = start; i < text.length; i += 1) {
    const ch = text.charAt(i);
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === open) {
      depth += 1;
      continue;
    }
    if (ch === close) {
      depth -= 1;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

type ParseAttempt = { ok: true; value: unknown } | { ok: false };

function tryParseJson(candidate: string): ParseAttempt {
  try {
    return { ok: true, value: JSON.parse(candidate) as unknown };
  } catch {
    // 修一次尾逗号（模型最爱犯的 JSON 小毛病）
    const repaired = candidate.replace(/,\s*([}\]])/g, '$1');
    try {
      return { ok: true, value: JSON.parse(repaired) as unknown };
    } catch {
      return { ok: false };
    }
  }
}

/** 把模型输出解析成 JSON（失败抛 AiClientError，rawText 保留原文供降级） */
export function extractJson<T = unknown>(raw: string): T {
  const cleaned = raw.replace(/^\uFEFF/, '').trim();
  const unfenced = cleaned
    .replace(/^```[a-zA-Z]*\s*/, '')
    .replace(/\s*```$/, '')
    .trim();

  const candidates: string[] = [unfenced];
  const sliced = sliceBalancedJson(unfenced);
  if (sliced !== null && sliced !== unfenced) candidates.push(sliced);

  for (const candidate of candidates) {
    const attempt = tryParseJson(candidate);
    if (attempt.ok) return attempt.value as T;
  }

  throw new AiClientError(
    'json_parse',
    'AI 返回的内容不是合法 JSON，点「重新生成」再试一次即可。',
    { rawText: cleaned.slice(0, 1200) }
  );
}

function isAbortError(error: unknown): boolean {
  if (error instanceof Error) return error.name === 'AbortError';
  return false;
}

/** 会话级能力降级记忆：记录不支持 enable_thinking 或 response_format 的 (baseUrl|model)，避免重复 400 往返 */
const unsupportedEnableThinkingKeys = new Set<string>();
const unsupportedJsonFormatKeys = new Set<string>();

function modelCapabilityKey(baseUrl: string, model: string): string {
  return baseUrl.trim().toLowerCase() + '|' + model.trim().toLowerCase();
}

function shouldSendDisableThinking(baseUrl: string, model: string): boolean {
  if (unsupportedEnableThinkingKeys.has(modelCapabilityKey(baseUrl, model))) return false;
  const isHybridProvider = /dashscope|siliconflow/i.test(baseUrl);
  const isHybridModel = /(qwen|qwq|glm-4\.[56]|glm-5|deepseek|kimi|hunyuan)/i.test(model);
  return isHybridProvider && isHybridModel;
}

/** 从 SSE 数据块中提取 OpenAI delta.content（自动跳过 reasoning_content，仅输出正文） */
function extractSseChunkDelta(dataLine: string): string {
  const payload = dataLine.trim();
  if (!payload || payload === '[DONE]') return '';
  try {
    const parsed = JSON.parse(payload) as Record<string, unknown>;
    const choices = parsed.choices;
    if (Array.isArray(choices) && choices.length > 0) {
      const first = asRecord(choices[0]);
      if (first) {
        const delta = asRecord(first.delta);
        if (delta) {
          const text = contentToText(delta.content);
          if (text.length > 0) return text;
        }
        const msg = asRecord(first.message);
        if (msg) {
          const text = contentToText(msg.content);
          if (text.length > 0) return text;
        }
      }
    }
  } catch {
    // 忽略半截 JSON 分片，等后续行补齐
  }
  return '';
}

function parseSseBuffer(
  buffer: string,
  flushAll = false
): { deltas: string; remainder: string; sawSse: boolean } {
  const lines = buffer.split(/\r?\n/);
  const remainder = flushAll ? '' : (lines.pop() ?? '');
  let deltas = '';
  let sawSse = false;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('data:')) {
      sawSse = true;
      deltas += extractSseChunkDelta(line.slice(5));
    }
  }
  return { deltas, remainder, sawSse };
}

/**
 * 通用客户端本体：一个实例 = 一套 BaseURL / Key / Model。
 * 业务层通常不直接 new，而是用 aiSettings.getAiClient() 拿带缓存的上游单例。
 */
export class AiClient {
  private readonly config: AiClientConfig;

  constructor(config: AiClientConfig) {
    this.config = config;
  }

  private buildRequestBody(
    messages: AiChatMessage[],
    options: AiChatOptions,
    stream: boolean
  ): {
    url: string;
    apiKey: string;
    model: string;
    capKey: string;
    body: Record<string, unknown>;
  } {
    const apiKey = this.config.apiKey.replace(/[\s\u200B-\u200D\uFEFF]/g, '');
    const model = (options.model ?? this.config.model).trim();
    const baseUrl = this.config.baseUrl.trim();

    if (apiKey.length === 0) {
      throw new AiClientError(
        'not_configured',
        '尚未配置 API Key。请到「我的 / 设置 → 🤖 AI 教练」填写后再试。'
      );
    }
    if (model.length === 0) {
      throw new AiClientError(
        'not_configured',
        '尚未填写模型名（Model）。请到「我的 / 设置 → 🤖 AI 教练」填写，如 deepseek-chat。'
      );
    }

    const url = resolveChatCompletionsUrl(baseUrl);
    const capKey = modelCapabilityKey(baseUrl, model);
    const body: Record<string, unknown> = {
      model,
      messages,
      stream,
    };
    // 混合思考模型（Qwen / QwQ / GLM / DeepSeek / Kimi 等）在百炼与硅基流动上显式关闭思考链，大幅缩短耗时
    if (shouldSendDisableThinking(baseUrl, model)) {
      body.enable_thinking = false;
    }
    if (options.responseFormatJson === true && !unsupportedJsonFormatKeys.has(capKey)) {
      body.response_format = { type: 'json_object' };
    }
    const temperature = options.temperature ?? this.config.temperature;
    if (typeof temperature === 'number' && Number.isFinite(temperature)) {
      body.temperature = temperature;
    }
    if (typeof options.maxTokens === 'number' && options.maxTokens > 0) {
      body.max_tokens = Math.floor(options.maxTokens);
    }

    return { url, apiKey, model, capKey, body };
  }

  /** 纯文本对话 */
  public async chat(messages: AiChatMessage[], options: AiChatOptions = {}): Promise<string> {
    const { url, apiKey, capKey, body } = this.buildRequestBody(messages, options, false);
    const timeoutMs = Math.max(3000, options.timeoutMs ?? this.config.timeoutMs ?? 45000);
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);

    const externalSignal = options.signal;
    const onExternalAbort = (): void => {
      controller.abort();
    };
    if (externalSignal !== undefined) {
      if (externalSignal.aborted) controller.abort();
      else externalSignal.addEventListener('abort', onExternalAbort);
    }

    try {
      let response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          Authorization: 'Bearer ' + apiKey,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      let rawBody = await response.text();

      // 若个别模型不支持 enable_thinking 或 response_format 返回 400，移除后透明重试并记忆，避免后续重复往返
      if (!response.ok && response.status === 400 && ('enable_thinking' in body || 'response_format' in body)) {
        const retryBody = { ...body };
        if ('enable_thinking' in retryBody) {
          delete retryBody.enable_thinking;
          unsupportedEnableThinkingKeys.add(capKey);
        }
        if ('response_format' in retryBody) {
          delete retryBody.response_format;
          unsupportedJsonFormatKeys.add(capKey);
        }
        response = await fetch(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
            Authorization: 'Bearer ' + apiKey,
          },
          body: JSON.stringify(retryBody),
          signal: controller.signal,
        });
        rawBody = await response.text();
      }

      if (!response.ok) {
        throw new AiClientError('http', friendlyHttpMessage(response.status, compactSnippet(rawBody)), {
          status: response.status,
          detail: compactSnippet(rawBody, 600),
        });
      }

      let data: unknown = null;
      try {
        data = JSON.parse(rawBody) as unknown;
      } catch {
        throw new AiClientError('http', '模型返回了无法解析的响应，可能是中转网关报错。请检查 BaseURL。', {
          detail: compactSnippet(rawBody, 600),
        });
      }

      const content = extractMessageContent(data);
      if (content.length === 0) {
        throw new AiClientError('empty_response', '模型返回了空内容。请重试，或换一个模型名。', {
          detail: compactSnippet(rawBody, 600),
        });
      }
      return content;
    } catch (error: unknown) {
      if (error instanceof AiClientError) throw error;
      if (timedOut) {
        throw new AiClientError(
          'timeout',
          '请求超时（' + String(Math.round(timeoutMs / 1000)) + ' 秒）。可能是网络慢或模型排队，稍后重试。'
        );
      }
      if (isAbortError(error)) {
        throw new AiClientError('aborted', '请求已取消。');
      }
      const message = error instanceof Error ? error.message : String(error);
      throw new AiClientError(
        'network',
        '网络请求失败：' + message + '。请检查网络，或确认 BaseURL 在浏览器能打开。'
      );
    } finally {
      clearTimeout(timer);
      if (externalSignal !== undefined) {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
    }
  }

  /**
   * 流式对话（SSE 实时增量回传，首段 1~1.5s 即显）：
   * - Web 端优先用 fetch ReadableStream；Android/iOS 原生端用 XMLHttpRequest onprogress 实时接收 chunk
   * - 若服务端不支持流式或返回 400 可选参数错误，自动透明降级到普通 chat()，永不中断业务
   */
  public async chatStream(
    messages: AiChatMessage[],
    options: AiChatOptions = {},
    onDelta?: (accumulatedText: string) => void
  ): Promise<string> {
    const { url, apiKey, capKey, body } = this.buildRequestBody(messages, options, true);
    const timeoutMs = Math.max(3000, options.timeoutMs ?? this.config.timeoutMs ?? 30000);

    // React Native 原生端或不支持 fetch ReadableStream 时走 XMLHttpRequest onprogress 流式读取
    const canUseXhr = typeof XMLHttpRequest !== 'undefined';
    const isWebStreamable =
      typeof ReadableStream !== 'undefined' &&
      typeof TextDecoder !== 'undefined' &&
      typeof navigator !== 'undefined' &&
      navigator.product !== 'ReactNative';

    if (isWebStreamable) {
      const controller = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, timeoutMs);
      const externalSignal = options.signal;
      const onExternalAbort = (): void => controller.abort();
      if (externalSignal !== undefined) {
        if (externalSignal.aborted) controller.abort();
        else externalSignal.addEventListener('abort', onExternalAbort);
      }
      try {
        const response = await fetch(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'text/event-stream, application/json',
            Authorization: 'Bearer ' + apiKey,
          },
          body: JSON.stringify(body),
          signal: controller.signal,
        });
        if (!response.ok) {
          const errText = await response.text().catch(() => '');
          if (response.status === 400 && ('enable_thinking' in body || 'response_format' in body)) {
            if ('enable_thinking' in body) unsupportedEnableThinkingKeys.add(capKey);
            if ('response_format' in body) unsupportedJsonFormatKeys.add(capKey);
            return await this.chat(messages, options);
          }
          throw new AiClientError('http', friendlyHttpMessage(response.status, compactSnippet(errText)), {
            status: response.status,
            detail: compactSnippet(errText, 600),
          });
        }
        const reader = response.body?.getReader();
        if (!reader) {
          const text = await response.text();
          const parsed = parseSseBuffer(text, true);
          if (parsed.sawSse && parsed.deltas.trim().length > 0) {
            onDelta?.(parsed.deltas);
            return parsed.deltas.trim();
          }
          const jsonContent = extractMessageContent(JSON.parse(text));
          if (jsonContent) {
            onDelta?.(jsonContent);
            return jsonContent;
          }
          throw new AiClientError('empty_response', '模型返回了空内容。请重试。');
        }
        const decoder = new TextDecoder('utf-8');
        let sseBuf = '';
        let accumulated = '';
        let sawSse = false;
        let rawAll = '';
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          const chunk = decoder.decode(value, { stream: true });
          rawAll += chunk;
          sseBuf += chunk;
          const parsed = parseSseBuffer(sseBuf, false);
          sseBuf = parsed.remainder;
          if (parsed.sawSse) sawSse = true;
          if (parsed.deltas.length > 0) {
            accumulated += parsed.deltas;
            onDelta?.(accumulated);
          }
        }
        const tail = parseSseBuffer(sseBuf + decoder.decode(), true);
        if (tail.sawSse) sawSse = true;
        if (tail.deltas.length > 0) {
          accumulated += tail.deltas;
          onDelta?.(accumulated);
        }
        if (sawSse && accumulated.trim().length > 0) {
          return accumulated.trim();
        }
        try {
          const fallbackContent = extractMessageContent(JSON.parse(rawAll));
          if (fallbackContent.length > 0) {
            onDelta?.(fallbackContent);
            return fallbackContent;
          }
        } catch {
          // ignore
        }
        throw new AiClientError('empty_response', '模型返回了空内容。请重试。');
      } catch (error: unknown) {
        if (error instanceof AiClientError) throw error;
        if (timedOut) {
          throw new AiClientError('timeout', '请求超时（' + String(Math.round(timeoutMs / 1000)) + ' 秒）。');
        }
        if (isAbortError(error)) {
          throw new AiClientError('aborted', '请求已取消。');
        }
        // 流式传输通道受限时静默退回普通 chat
        return this.chat(messages, options);
      } finally {
        clearTimeout(timer);
        if (externalSignal !== undefined) {
          externalSignal.removeEventListener('abort', onExternalAbort);
        }
      }
    }

    if (canUseXhr) {
      try {
        return await new Promise<string>((resolve, reject) => {
          const xhr = new XMLHttpRequest();
          let processedLen = 0;
          let sseBuf = '';
          let accumulated = '';
          let sawSse = false;
          let settled = false;

          const finishErr = (err: AiClientError) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (options.signal) options.signal.removeEventListener('abort', onAbort);
            reject(err);
          };

          const finishOk = (text: string) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (options.signal) options.signal.removeEventListener('abort', onAbort);
            resolve(text);
          };

          const onAbort = () => {
            try {
              xhr.abort();
            } catch {
              // ignore
            }
            finishErr(new AiClientError('aborted', '请求已取消。'));
          };

          const timer = setTimeout(() => {
            try {
              xhr.abort();
            } catch {
              // ignore
            }
            finishErr(
              new AiClientError('timeout', '请求超时（' + String(Math.round(timeoutMs / 1000)) + ' 秒）。')
            );
          }, timeoutMs);

          if (options.signal) {
            if (options.signal.aborted) {
              onAbort();
              return;
            }
            options.signal.addEventListener('abort', onAbort);
          }

          xhr.open('POST', url, true);
          xhr.setRequestHeader('Content-Type', 'application/json');
          xhr.setRequestHeader('Accept', 'text/event-stream, application/json');
          xhr.setRequestHeader('Authorization', 'Bearer ' + apiKey);

          const consumeProgress = (flushAll: boolean) => {
            const full = xhr.responseText ?? '';
            if (full.length > processedLen) {
              sseBuf += full.slice(processedLen);
              processedLen = full.length;
            }
            const parsed = parseSseBuffer(sseBuf, flushAll);
            sseBuf = parsed.remainder;
            if (parsed.sawSse) sawSse = true;
            if (parsed.deltas.length > 0) {
              accumulated += parsed.deltas;
              onDelta?.(accumulated);
            }
          };

          xhr.onprogress = () => {
            if (xhr.status >= 200 && xhr.status < 300) {
              consumeProgress(false);
            }
          };

          xhr.onload = () => {
            if (xhr.status < 200 || xhr.status >= 300) {
              const snippet = compactSnippet(xhr.responseText ?? '', 600);
              finishErr(
                new AiClientError('http', friendlyHttpMessage(xhr.status, snippet), {
                  status: xhr.status,
                  detail: snippet,
                })
              );
              return;
            }
            consumeProgress(true);
            if (sawSse && accumulated.trim().length > 0) {
              finishOk(accumulated.trim());
              return;
            }
            try {
              const fallbackContent = extractMessageContent(JSON.parse(xhr.responseText ?? ''));
              if (fallbackContent.length > 0) {
                onDelta?.(fallbackContent);
                finishOk(fallbackContent);
                return;
              }
            } catch {
              // ignore
            }
            finishErr(new AiClientError('empty_response', '模型返回了空内容。请重试。'));
          };

          xhr.onerror = () => {
            finishErr(new AiClientError('network', '网络请求失败，请检查网络连接或 API 地址。'));
          };

          xhr.send(JSON.stringify(body));
        });
      } catch (err: unknown) {
        if (err instanceof AiClientError && err.code === 'http' && err.status === 400 && ('enable_thinking' in body || 'response_format' in body)) {
          if ('enable_thinking' in body) unsupportedEnableThinkingKeys.add(capKey);
          if ('response_format' in body) unsupportedJsonFormatKeys.add(capKey);
          return this.chat(messages, options);
        }
        throw err;
      }
    }

    const plain = await this.chat(messages, options);
    onDelta?.(plain);
    return plain;
  }

  /** 要求模型输出 JSON 并自动解析（带三级容错） */
  public async chatJson<T = unknown>(
    messages: AiChatMessage[],
    options: AiChatOptions = {}
  ): Promise<T> {
    const raw = await this.chat(messages, options);
    return extractJson<T>(raw);
  }

  /** 连通性自检：返回毫秒延迟；失败抛 AiClientError */
  public async testConnection(): Promise<number> {
    const startedAt = Date.now();
    await this.chat(
      [
        { role: 'system', content: '你是接口连通性检测助手，只回复用户要求的内容。' },
        { role: 'user', content: '只回复两个字：可用' },
      ],
      { temperature: 0, maxTokens: 16, timeoutMs: 20000 }
    );
    return Date.now() - startedAt;
  }

  /** 只读副本（不含 API Key，可安全打日志） */
  public describe(): { baseUrl: string; model: string } {
    return { baseUrl: this.config.baseUrl, model: this.config.model };
  }
}

export default AiClient;
