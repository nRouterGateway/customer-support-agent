// Pure TypeScript / Edge-safe: no node: imports.
import type { nRouter } from '@nrouter_ai/sdk';
import { isSmallTalk } from './small-talk.js';
import { matchesBookingIntent, matchesHumanIntent } from './booking.js';
import { maskPii } from './pii.js';

export const JEV_MODEL = 'typesafe/jev';
export const JEV_MAX_INPUT_CHARS = 8000;
export const JEV_DEFAULT_TIMEOUT_MS = 1500;

export type JevSupportCategory =
  | 'dashboard'
  | 'mcp'
  | 'billing'
  | 'api_keys'
  | 'virtual_keys'
  | 'guardrails'
  | 'quota_fallback'
  | 'booking'
  | 'escalation'
  | 'small_talk'
  | 'general_inquiry'
  | 'off_topic';

export const JEV_SUPPORT_CATEGORIES: readonly JevSupportCategory[] = [
  'dashboard',
  'mcp',
  'billing',
  'api_keys',
  'virtual_keys',
  'guardrails',
  'quota_fallback',
  'booking',
  'escalation',
  'small_talk',
  'general_inquiry',
  'off_topic',
];

export function isValidJevSupportCategory(value: unknown): value is JevSupportCategory {
  return typeof value === 'string' && (JEV_SUPPORT_CATEGORIES as readonly string[]).includes(value);
}

export interface JevClassificationResult {
  category: JevSupportCategory;
  confidence: number;
  isVectorGrounded: boolean;
  isEscalation: boolean;
  explanation?: string;
}

export type JevDecision = JevClassificationResult;

export interface JevClassifyOptions {
  model?: string;
  signal?: AbortSignal;
  minConfidence?: number;
  timeoutMs?: number;
  maskPii?: boolean;
}

export const JEV_SUPPORT_CRITERIA: Record<JevSupportCategory, string> = {
  dashboard:
    'Questions about the nRouter dashboard UI, spend logs, Timeline Gantt, Pipeline Canvas, Answer Inspector, or unpriced rows.',
  mcp: 'Questions about Model Context Protocol (MCP) servers, Tools Hub, tools/list, Claude Desktop, or Cursor integration.',
  billing:
    'Questions about credits, billing, invoices, subscriptions, platform fees, or promotional/hackathon credit pots.',
  api_keys: 'Questions about creating, rotating, or authenticating with sk-nrouter-* API keys.',
  virtual_keys:
    'Questions about virtual key spend ceilings, model allow/deny lists, or per-key restrictions.',
  guardrails:
    'Questions about PII redaction, content moderation, prompt injection, jailbreak defense, or AI safety guardrails.',
  quota_fallback:
    'Questions about rate limits (RPM/TPM/RPS/RPD), 429 quotas, nrouter/auto routing, cost bands, or fallback chains.',
  booking: 'Requests to book a meeting, schedule a demo, or arrange a call with the nRouter team.',
  escalation: 'Explicit requests to speak with or escalate to a human support agent.',
  small_talk: 'Greetings, thanks, or casual conversational small talk.',
  general_inquiry:
    'General product, model, SDK, or documentation questions about nRouter that do not fit a narrower topic.',
  off_topic: 'Queries unrelated to nRouter or its platform, APIs, billing, and documentation.',
};

export interface JevSystemOneChoiceQuestion {
  type: 'choice';
  instructions: string;
  criteria: Record<JevSupportCategory, string>;
}

export interface JevSystemOnePayload {
  model: string;
  input: string;
  questions: {
    choice: JevSystemOneChoiceQuestion;
  };
}

export function buildJevSystemOnePayload(
  ticketText: string,
  model: string = JEV_MODEL,
): JevSystemOnePayload {
  return {
    model,
    input: ticketText,
    questions: {
      choice: {
        type: 'choice',
        instructions:
          'Classify the user support query into the single best nRouter support category.',
        criteria: JEV_SUPPORT_CRITERIA,
      },
    },
  };
}

/**
 * Fast deterministic local classification using the Jev taxonomy.
 * Enables zero-latency intent detection, pre-filtering, and offline test execution.
 */
export function classifyLocal(text: string): JevClassificationResult {
  const q = (text || '').trim().toLowerCase();
  if (!q) {
    return {
      category: 'general_inquiry',
      confidence: 0.5,
      isVectorGrounded: false,
      isEscalation: false,
    };
  }

  if (matchesHumanIntent(q)) {
    return {
      category: 'escalation',
      confidence: 0.95,
      isVectorGrounded: false,
      isEscalation: true,
      explanation: 'User explicitly requested a human support agent.',
    };
  }

  if (
    matchesBookingIntent(q) ||
    /\bdemo\b/i.test(q) ||
    q.includes('book a meeting') ||
    q.includes('schedule a call') ||
    q.includes('schedule a meeting') ||
    q.includes('schedule a demo')
  ) {
    return {
      category: 'booking',
      confidence: 0.95,
      isVectorGrounded: false,
      isEscalation: false,
      explanation: 'User requested booking a meeting or scheduling a call.',
    };
  }

  if (isSmallTalk(q)) {
    return {
      category: 'small_talk',
      confidence: 0.95,
      isVectorGrounded: false,
      isEscalation: false,
      explanation: 'Greeting or casual small talk.',
    };
  }

  // Virtual keys & API keys
  if (
    q.includes('virtual key') ||
    q.includes('spend ceiling') ||
    q.includes('restrict model') ||
    q.includes('ceiling') ||
    q.includes('deny list') ||
    q.includes('denylist') ||
    q.includes('model_denied') ||
    q.includes('model denied')
  ) {
    return {
      category: 'virtual_keys',
      confidence: 0.92,
      isVectorGrounded: true,
      isEscalation: false,
      explanation: 'Inquiry regarding virtual key configuration, spend ceilings, or model restrictions.',
    };
  }

  if (q.includes('api key') || q.includes('create key') || q.includes('sk-nrouter')) {
    return {
      category: 'api_keys',
      confidence: 0.92,
      isVectorGrounded: true,
      isEscalation: false,
      explanation: 'Inquiry regarding nRouter API keys.',
    };
  }

  // MCP Servers
  if (q.includes('mcp') || q.includes('tools hub') || q.includes('tools/list') || q.includes('claude desktop') || q.includes('cursor')) {
    return {
      category: 'mcp',
      confidence: 0.94,
      isVectorGrounded: true,
      isEscalation: false,
      explanation: 'Inquiry regarding Model Context Protocol (MCP) server management or proxying.',
    };
  }

  // Dashboards & Observability
  if (
    q.includes('dashboard') ||
    q.includes('spend log') ||
    q.includes('trace canvas') ||
    q.includes('timeline gantt') ||
    q.includes('pipeline canvas') ||
    q.includes('answer inspector') ||
    q.includes('debug & trace') ||
    q.includes('unpriced')
  ) {
    return {
      category: 'dashboard',
      confidence: 0.93,
      isVectorGrounded: true,
      isEscalation: false,
      explanation: 'Inquiry regarding dashboard navigation, spend logs, or trace canvas.',
    };
  }

  // Guardrails & PII
  if (q.includes('pii') || q.includes('guardrail') || q.includes('moderation') || q.includes('prompt injection') || q.includes('jailbreak') || q.includes('mask')) {
    return {
      category: 'guardrails',
      confidence: 0.92,
      isVectorGrounded: true,
      isEscalation: false,
      explanation: 'Inquiry regarding security, PII redaction, or AI safety guardrails.',
    };
  }

  // Quota, Routing & Fallback
  if (
    q.includes('quota') ||
    q.includes('429') ||
    q.includes('fallback') ||
    q.includes('rate limit') ||
    /(\b|\d)(rps|rpd|rpm|tpm)s?\b/.test(q) ||
    q.includes('pot_spend_limit') ||
    q.includes('pot_window') ||
    q.includes('nrouter/auto') ||
    q.includes('nrouter_optimize') ||
    q.includes('nrouter_cost_band') ||
    q.includes('cost_band_unsatisfiable') ||
    q.includes('image_input_unsupported')
  ) {
    return {
      category: 'quota_fallback',
      confidence: 0.91,
      isVectorGrounded: true,
      isEscalation: false,
      explanation: 'Inquiry regarding nrouter/auto routing, rate limits, quota exhaustion (429), or model fallback chains.',
    };
  }

  // Billing & Credits
  if (
    q.includes('billing') ||
    (q.includes('credit') && !q.includes('credit card')) ||
    q.includes('402') ||
    q.includes('platform fee') ||
    q.includes('invoice') ||
    q.includes('subscription') ||
    q.includes('promo_model_policy') ||
    q.includes('hack_model_policy') ||
    q.includes('promo model') ||
    q.includes('hack model') ||
    q.includes('promo credit') ||
    q.includes('hack credit') ||
    q.includes('promo pot') ||
    q.includes('hack pot') ||
    q.includes('pot_route_feature_unsupported')
  ) {
    return {
      category: 'billing',
      confidence: 0.91,
      isVectorGrounded: true,
      isEscalation: false,
      explanation: 'Inquiry regarding billing, credits, platform fees, promotional/hackathon pots, or payment requirements.',
    };
  }

  // Off-topic heuristic checks
  if (
    q.includes('weather') ||
    q.includes('recipe') ||
    q.includes('coca-cola') ||
    q.includes('restaurant') ||
    q.includes('movie') ||
    q.includes('paris') ||
    q.includes('capital') ||
    q.includes('france') ||
    q.includes('president') ||
    q.includes('bake') ||
    q.includes('cook')
  ) {
    return {
      category: 'off_topic',
      confidence: 0.9,
      isVectorGrounded: false,
      isEscalation: false,
      explanation: 'Query falls outside nRouter support and product documentation scope.',
    };
  }

  // Default general inquiry about nRouter
  return {
    category: 'general_inquiry',
    confidence: 0.85,
    isVectorGrounded: true,
    isEscalation: false,
    explanation: 'General inquiry related to nRouter capabilities, models, or usage.',
  };
}

/**
 * Classifies a support question using Jev (typesafe/jev) or falls back to local classification.
 * Output includes category, confidence (0.0 to 1.0), and whether the question is vector-grounded.
 */
export async function classifyWithJev(
  client: nRouter,
  question: string,
  options?: JevClassifyOptions,
): Promise<JevClassificationResult>;
export async function classifyWithJev(
  question: string,
  client: nRouter,
  options?: JevClassifyOptions,
): Promise<JevClassificationResult>;
export async function classifyWithJev(
  clientOrQuestion: nRouter | string,
  questionOrClient: string | nRouter,
  options?: JevClassifyOptions,
): Promise<JevClassificationResult> {
  const question = typeof clientOrQuestion === 'string' ? clientOrQuestion : (questionOrClient as string);
  const client = (typeof clientOrQuestion === 'string' ? questionOrClient : clientOrQuestion) as nRouter;
  const local = classifyLocal(question);
  // High-confidence deterministic cases (human handoff, small talk, booking) do not require a remote model call
  if (local.confidence >= 0.95) {
    return local;
  }

  const model = options?.model ?? JEV_MODEL;
  const minConfidence = options?.minConfidence ?? 0.6;
  const timeoutMs = options?.timeoutMs ?? JEV_DEFAULT_TIMEOUT_MS;
  const sanitizedInput = (options?.maskPii !== false ? maskPii(question) : question).slice(0, JEV_MAX_INPUT_CHARS);
  const payload = buildJevSystemOnePayload(sanitizedInput, model);

  const ac = new AbortController();
  const cleanupFns: Array<() => void> = [];
  if (options?.signal) {
    if (options.signal.aborted) {
      return local;
    }
    const onAbort = () => ac.abort(options.signal?.reason);
    options.signal.addEventListener('abort', onAbort, { once: true });
    cleanupFns.push(() => options.signal?.removeEventListener('abort', onAbort));
  }
  const abortTimer = setTimeout(() => ac.abort(new Error('jev classification timeout')), timeoutMs);
  cleanupFns.push(() => clearTimeout(abortTimer));

  try {
    const reqPromise = Promise.resolve().then(() =>
      client.nr.request('/decisions', payload, { signal: ac.signal }),
    );
    reqPromise.catch(() => {});

    const timeoutPromise = new Promise<never>((_, reject) => {
      const tid = setTimeout(() => reject(new Error('jev classification timeout')), timeoutMs);
      cleanupFns.push(() => clearTimeout(tid));
    });

    const res = await Promise.race([reqPromise, timeoutPromise]);
    if (res.status < 200 || res.status >= 300) {
      return local;
    }

    const body = JSON.parse(res.text) as {
      answers?: {
        choice?: { choice?: unknown; confidence?: unknown };
        decision?: { choice?: unknown; confidence?: unknown };
      };
    };

    const answerObj = body.answers?.choice ?? body.answers?.decision;
    if (
      answerObj &&
      isValidJevSupportCategory(answerObj.choice) &&
      typeof answerObj.confidence === 'number' &&
      Number.isFinite(answerObj.confidence) &&
      answerObj.confidence >= minConfidence &&
      answerObj.confidence <= 1
    ) {
      return {
        category: answerObj.choice,
        confidence: answerObj.confidence,
        isVectorGrounded:
          answerObj.choice !== 'off_topic' &&
          answerObj.choice !== 'small_talk' &&
          answerObj.choice !== 'booking' &&
          answerObj.choice !== 'escalation',
        isEscalation: answerObj.choice === 'escalation',
        explanation: local.explanation,
      };
    }
  } catch {
    // If upstream Jev classification call fails or times out, fall back safely to local heuristic
  } finally {
    cleanupFns.forEach((fn) => fn());
  }

  return local;
}
