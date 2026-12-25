/**
 * src/features/ext-quiz-center/directOpenAiQuizClient.ts
 * --------------------------------------------------------
 * 通用 OpenAI 兼容直连模式（direct_openai）：
 *   让任意支持 /chat/completions 的外部 AI（DeepSeek / 通义千问 / OpenAI / Gemini /
 *   Claude 中转 / 硅基流动 / Ollama 等）无需搭建 Webhook 中转，也能直接接入 Parro 测验中心，
 *   按与 v1.1 完全同构的 JSON 结构生成深度诊断、逐词助记/辨析/例句、错词串联短文与下次推荐词。
 */

import type { QuizAiReportResult, QuizWordOutcome } from './quizAnalytics';
import {
  GROK_PROTOCOL_SCHEMA_VERSION,
  parseGrokRemoteReport,
  type GrokWebhookQuizReportRequest,
} from './grokBotProtocol';

const DIRECT_LLM_TIMEOUT_MS = 45_000;

export interface DirectOpenAiEndpoint {
  baseUrl: string;
  model: string;
  apiKey: string;
  providerName: string;
}

export function resolveChatCompletionsUrl(baseUrl: string): string {
  const clean = baseUrl.trim().replace(/\/+$/, '');
  if (!clean) return '';
  if (/\/chat\/completions$/i.test(clean)) return clean;
  return `${clean}/chat/completions`;
}

/** 稳健提取模型返回的 JSON（自动剥离 ```json 代码块或前后解释文字） */
export function extractJsonObjectFromText(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const tryParse = (candidate: string): Record<string, unknown> | null => {
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // ignore
    }
    return null;
  };

  const direct = tryParse(trimmed);
  if (direct) return direct;

  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  if (fenced && fenced[1]) {
    const inside = tryParse(fenced[1].trim());
    if (inside) return inside;
  }

  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    return tryParse(trimmed.slice(firstBrace, lastBrace + 1));
  }
  return null;
}

const SYSTEM_PROMPT = [
  '你是 Parro 英语背词 App 的专属测验诊断教练。',
  '你将收到用户刚完成的一场词汇测验 JSON（含方案 A 多轮加权错误率、每轮收敛轨迹、错拼原样 wrong_attempts、听音提示词 audio_hint_words、隐性卡壳词 slow_words、以及逐词小动作轨迹 action_trace）。',
  '请重点结合用户的真实小动作（例如：盯题很久、点听音频后才写出、具体拼错成什么字形、看正确答案重拼是否成功、中途反复退格修改）做精准点评。',
  '请严格只输出一个合法 JSON 对象（不要输出 Markdown 解释文字），字段必须严格匹配以下结构：',
  '{',
  '  "schema_version": "1.1",',
  '  "status": "ready",',
  '  "overview": "2~4句中文总评，点出核心失分原因与作答行为习惯（如听音依赖/拼写漏字/形近混淆）",',
  '  "weak_patterns": ["薄弱规律标签1", "薄弱规律标签2"],',
  '  "word_details": [',
  '    {',
  '      "word": "英文原词",',
  '      "mnemonic": "简明词根词缀或针对用户具体错拼字形的纠偏助记",',
  '      "confusable": "易混词及中文辨析（无则留空字符串）",',
  '      "example_en": "1句地道简洁英文例句",',
  '      "example_zh": "对应中文译文"',
  '    }',
  '  ],',
  '  "short_story": {',
  '    "title": "错词串联短文",',
  '    "content_en": "用本次最薄弱的词串联成一段 60~110 词自然英文小短文",',
  '    "content_zh": "对应自然中文翻译"',
  '  },',
  '  "recommended_next_words": ["建议下次优先抽测的英文单词，按优先级排序，最多15个"],',
  '  "next_review_plan": "1~2句具体可执行的下一步复习建议"',
  '}',
  '要求：word_details 优先覆盖错词与听音提示词（最多 10 词，保持精炼）；所有字段必须是中文点评 + 地道英文例句/短文。',
].join('\n');

/** 压缩要发给直连 LLM 的 JSON（避免超长 200 词测验超出 token 限制或拖慢响应） */
function buildCompactPromptPayload(req: GrokWebhookQuizReportRequest) {
  return {
    schema_version: req.schema_version,
    quiz_id: req.quiz_id,
    summary: req.summary,
    behavior_summary: req.behavior_summary,
    wrong_words: req.wrong_words.slice(0, 15),
    audio_hint_words: (req.audio_hint_words ?? []).slice(0, 10),
    slow_words: req.slow_words.slice(0, 8),
  };
}

/** 直接调用任意 OpenAI 兼容 /chat/completions 接口生成与 v1.1 完全同构的深度测验报告 */
export async function generateDirectOpenAiQuizReport(
  request: GrokWebhookQuizReportRequest,
  endpoint: DirectOpenAiEndpoint,
  options: {
    outcomes?: readonly QuizWordOutcome[];
    signal?: AbortSignal;
    timeoutMs?: number;
    fetchImpl?: typeof fetch;
  } = {}
): Promise<QuizAiReportResult> {
  const url = resolveChatCompletionsUrl(endpoint.baseUrl);
  if (!url || !endpoint.model.trim() || !endpoint.apiKey.trim()) {
    throw new Error('直连 AI 接口配置不完整，请检查 BaseURL、Model 与 API Key。');
  }

  const fetchFn = options.fetchImpl ?? fetch;
  const controller = new AbortController();
  const onExternalAbort = () => controller.abort();
  if (options.signal) {
    if (options.signal.aborted) controller.abort();
    else options.signal.addEventListener('abort', onExternalAbort, { once: true });
  }
  const timer = setTimeout(
    () => controller.abort(),
    Math.max(5000, options.timeoutMs ?? DIRECT_LLM_TIMEOUT_MS)
  );

  try {
    const compactInput = buildCompactPromptPayload(request);
    const bodyObj: Record<string, unknown> = {
      model: endpoint.model.trim(),
      temperature: 0.4,
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: JSON.stringify(compactInput) },
      ],
    };

    const res = await fetchFn(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${endpoint.apiKey.trim()}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(bodyObj),
      signal: controller.signal,
    });

    if (!res.ok) {
      let detail = '';
      try {
        const txt = (await res.text()).trim();
        if (txt) detail = `（${txt.slice(0, 140)}）`;
      } catch {
        // ignore
      }
      throw new Error(`直连 AI 接口返回 HTTP ${res.status}${detail}`);
    }

    const json = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const content = json?.choices?.[0]?.message?.content;
    if (typeof content !== 'string' || !content.trim()) {
      throw new Error('直连 AI 返回内容为空');
    }

    const extracted = extractJsonObjectFromText(content);
    if (!extracted) {
      // 若模型未严格输出 JSON，兜底直接把原文当作 overview 展示，绝不白费这次生成
      return {
        status: 'ready',
        providerName: endpoint.providerName,
        generatedAt: Date.now(),
        summary: content.trim(),
        weaknessPatterns: [],
        focusNotes: [],
        nextActionTip: '',
        recommendedWordIds: [],
        schemaVersion: GROK_PROTOCOL_SCHEMA_VERSION,
        remoteQuizId: request.quiz_id,
        pollExhausted: false,
      };
    }

    const normalizedRaw: Record<string, unknown> = {
      schema_version: GROK_PROTOCOL_SCHEMA_VERSION,
      quiz_id: request.quiz_id,
      status: 'ready',
      generated_at: new Date().toISOString(),
      ...extracted,
    };
    const parsed = parseGrokRemoteReport(
      normalizedRaw,
      request.quiz_id,
      options.outcomes ?? [],
      endpoint.providerName
    );
    if (parsed.state === 'ready') {
      return parsed.report;
    }
    throw new Error(
      parsed.state === 'failed'
        ? parsed.report.errorMessage || '模型返回失败状态'
        : '模型返回结构无法解析'
    );
  } finally {
    clearTimeout(timer);
    if (options.signal) {
      options.signal.removeEventListener('abort', onExternalAbort);
    }
  }
}
