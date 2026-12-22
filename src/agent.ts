import { createMemory, type nRouter } from '@nrouter_ai/sdk';
import type { SupportAgent, SupportAgentConfig, ChatRequest, AgentEvent, ChatTurn, CostEvent, FeedbackInput, SafeError } from './types.js';
import { resolveConfig } from './config.js';
import { validateChatRequest, validateTrustedContext } from './limits.js';
import { latestQuestion, normalizeQuestion } from './gaps.js';
import { retrieve } from './retrieval.js';
import { scoreConfidence } from './confidence.js';
import { runWebSearchDetailed, searchAllowed } from './web-search.js';
import { addSearchCost, sumChatCosts } from './cost.js';

/** What the model replies, and nothing else, when the docs it was given do not answer the question. */
export const MISS_MARKER = '[[NOT_IN_DOCS]]';
import { buildCitations, buildSystemPrompt } from './prompt.js';
import { sanitizePageContext } from './page-context.js';
import { runToolPhase } from './tools.js';
import { streamChat } from './client.js';
import { callHook } from './hooks.js';
import { SupportAgentError, toSafeError, isModelFallbackEligible } from './errors.js';
import { toSSE } from './sse.js';
import { validateFeedback } from './feedback.js';
import { maskPii, maskMessageContent } from './pii.js';
import { matchesBookingIntent, matchesHumanIntent } from './booking.js';
import { buildSuggestions } from './suggestions.js';
import { isSmallTalk } from './small-talk.js';
import { responseCacheKey } from './cache.js';
import { classifyLocal, classifyWithJev, type JevClassifyOptions, type JevDecision, type JevSupportCategory } from './jev.js';
import { curatedAnswer } from './curated-answers.js';

export type NRouter = nRouter;

export interface SupportTurnInput {
  message: string;
  tenantId?: string;
  userId?: string;
  sessionId?: string;
}

export interface SupportPlaybookEntry {
  action: string;
  route: string;
  requiresDocs: boolean;
  escalateToHuman: boolean;
  template: string;
}

export interface SupportTurnOutput {
  category: JevSupportCategory;
  confidence: number;
  isVectorGrounded: boolean;
  isEscalation: boolean;
  action: string;
  route: string;
  reply: string;
  decision: JevDecision;
  playbook: SupportPlaybookEntry;
}

export const PLAYBOOK: Record<JevSupportCategory, SupportPlaybookEntry> = {
  dashboard: {
    action: 'guide_dashboard',
    route: 'https://app.nrouter.ai',
    requiresDocs: true,
    escalateToHuman: false,
    template: 'Open the nRouter dashboard to inspect spend logs, Timeline Gantt, and the Debug & Trace Canvas.',
  },
  mcp: {
    action: 'guide_mcp',
    route: 'https://nrouter.ai/docs/guides/mcp',
    requiresDocs: true,
    escalateToHuman: false,
    template: 'Configure and probe MCP servers in the Tools Hub or connect via https://api.nrouter.ai/mcp.',
  },
  billing: {
    action: 'guide_billing',
    route: 'https://app.nrouter.ai/{org}/billing',
    requiresDocs: true,
    escalateToHuman: false,
    template: 'Review your credit balance (0% platform fee), BYOK plan, and promo/hack pot allowances in Billing at https://app.nrouter.ai/{org}/billing.',
  },
  api_keys: {
    action: 'guide_api_keys',
    route: 'https://app.nrouter.ai/{org}/keys',
    requiresDocs: true,
    escalateToHuman: false,
    template: 'Create and manage sk-nrouter-* keys from the Keys page in your organization dashboard (https://app.nrouter.ai/{org}/keys).',
  },
  virtual_keys: {
    action: 'guide_virtual_keys',
    route: 'https://app.nrouter.ai/{org}/keys',
    requiresDocs: true,
    escalateToHuman: false,
    template: 'Configure per-key spend ceilings, RPM/TPM limits, and model allow/deny lists in Keys (https://app.nrouter.ai/{org}/keys).',
  },
  guardrails: {
    action: 'guide_guardrails',
    route: 'https://nrouter.ai/docs/guides/guardrails',
    requiresDocs: true,
    escalateToHuman: false,
    template: 'Configure PII redaction, moderation thresholds, and custom webhook guardrails in Guardrails.',
  },
  quota_fallback: {
    action: 'guide_quota_fallback',
    route: 'https://nrouter.ai/docs/guides/routing',
    requiresDocs: true,
    escalateToHuman: false,
    template: 'Check RPM/TPM/RPS/RPD rate limits and configure nrouter_fallbacks for automatic failover.',
  },
  booking: {
    action: 'book_meeting',
    route: 'https://nrouter.ai/contact',
    requiresDocs: false,
    escalateToHuman: false,
    template: 'Schedule a demo or architecture review session with the nRouter team.',
  },
  escalation: {
    action: 'escalate_human',
    route: 'https://nrouter.ai/support',
    requiresDocs: false,
    escalateToHuman: true,
    template: 'Escalating your request to a human support engineer.',
  },
  small_talk: {
    action: 'greet_user',
    route: 'https://nrouter.ai/docs',
    requiresDocs: false,
    escalateToHuman: false,
    template: 'Hello! How can I help you with nRouter today?',
  },
  general_inquiry: {
    action: 'answer_general',
    route: 'https://nrouter.ai/docs',
    requiresDocs: true,
    escalateToHuman: false,
    template: 'I can help answer questions about nRouter models, routing, APIs, and documentation.',
  },
  off_topic: {
    action: 'redirect_scope',
    route: 'https://nrouter.ai/docs',
    requiresDocs: false,
    escalateToHuman: false,
    template: 'I can help with nRouter support, dashboard, API, billing, model, and MCP questions.',
  },
};

export async function handleSupportTurnWithJev(
  turn: SupportTurnInput,
  client: NRouter,
  options?: JevClassifyOptions,
): Promise<SupportTurnOutput> {
  const decision = await classifyWithJev(turn.message, client, options);
  const playbook = PLAYBOOK[decision.category];
  return {
    category: decision.category,
    confidence: decision.confidence,
    isVectorGrounded: decision.isVectorGrounded,
    isEscalation: decision.isEscalation || playbook.escalateToHuman,
    action: playbook.action,
    route: playbook.route,
    reply: playbook.template,
    decision,
    playbook,
  };
}

function toErrorEvent(safeErr: SafeError): AgentEvent {
  const ev: AgentEvent = { type: 'error', code: safeErr.code, message: safeErr.message };
  if (safeErr.requestId !== undefined) ev.requestId = safeErr.requestId;
  if (safeErr.retryAfter !== undefined) ev.retryAfter = safeErr.retryAfter;
  return ev;
}

export function createSupportAgent(config: SupportAgentConfig): SupportAgent {
  const cfg = resolveConfig(config);

  async function* uncachedChat(
    req: unknown,
    ctx?: import('./types.js').TrustedContext,
    preValidated?: { req: ChatRequest; ctx: import('./types.js').TrustedContext },
  ): AsyncIterable<AgentEvent> {
    const requestStartedAt = Date.now();
    const turnController = new AbortController();
    const cleanupFns: Array<() => void> = [];
    try {
      const validatedReq = preValidated ? preValidated.req : validateChatRequest(req, cfg.limits);
      const validatedCtx = preValidated ? preValidated.ctx : (ctx ? validateTrustedContext(ctx) : {});

      if (validatedReq.signal) {
        if (validatedReq.signal.aborted) {
          turnController.abort(validatedReq.signal.reason);
        } else {
          const onAbort = () => turnController.abort(validatedReq.signal?.reason);
          validatedReq.signal.addEventListener('abort', onAbort, { once: true });
          cleanupFns.push(() => validatedReq.signal?.removeEventListener('abort', onAbort));
        }
      }
      const turnTimer = setTimeout(() => {
        const err = new Error('Turn timed out');
        err.name = 'AbortError';
        turnController.abort(err);
      }, cfg.turnTimeoutMs);
      cleanupFns.push(() => clearTimeout(turnTimer));
      const turnSignal = turnController.signal;

      const question = latestQuestion(validatedReq.messages);
      const safeQuestion = cfg.maskPii ? maskPii(question) : question;
      // A request for a human or a meeting must reach the escalation and booking
      // logic below, so the FAQ never answers it.
      const wantsHandoff = matchesHumanIntent(question) || (cfg.booking !== null && matchesBookingIntent(question));
      const curated = cfg.curatedAnswers && !wantsHandoff
        ? curatedAnswer(question, cfg.curatedAnswerEntries ?? undefined)
        : undefined;
      if (curated) {
        for (const event of curated) yield event;
        if (cfg.hooks.onTurnMetrics) callHook(cfg.hooks, 'onTurnMetrics', {
          strategy: cfg.knowledgeStrategy,
          // cacheHit reports the response cache; a FAQ answer is reported as faqHit.
          cacheHit: false,
          faqHit: true,
          knowledgeMs: 0,
          answerMs: 0,
          totalMs: Date.now() - requestStartedAt,
          contextChars: 0,
        });
        return;
      }
      const intent = classifyLocal(question);
      let accountContext: string | null | undefined;
      if (cfg.userDataProvider) {
        if (!validatedCtx.tenantId || !validatedCtx.userId) {
          throw new SupportAgentError('invalid_request', 'authenticated tenantId and userId are required for account data lookup');
        }
        accountContext = await cfg.userDataProvider.load({
          tenantId: validatedCtx.tenantId,
          userId: validatedCtx.userId,
          ...(validatedCtx.sessionId ? { sessionId: validatedCtx.sessionId } : {}),
          question,
          signal: turnSignal,
        });
        if (accountContext !== undefined && accountContext !== null && typeof accountContext !== 'string') {
          throw new Error('account data provider must return text or null');
        }
      }
      
      const knowledgeStartedAt = Date.now();
      let chunks: import('./types.js').ScoredChunk[];
      if (cfg.knowledgeStrategy === 'cag') {
        chunks = cfg.knowledgeCorpus.filter(chunk => !chunk.audiences?.length || chunk.audiences.some(a => validatedCtx.audiences?.includes(a)));
      } else {
        try {
          chunks = await retrieve(cfg, question, { audiences: validatedCtx.audiences, tenantId: validatedCtx.tenantId, signal: turnSignal });
        } catch (err) {
          if (turnSignal.aborted || validatedReq.signal?.aborted || (err as Error)?.name === 'AbortError') throw err;
          chunks = [];
        }
      }
      const knowledgeMs = Date.now() - knowledgeStartedAt;
      const conf = scoreConfidence(chunks, cfg.confidence);
      
      let webSources;
      let webSearched = false;
      let searchCost: CostEvent | 'unknown' | undefined;
      // "hi" matches nothing in the docs, yet there is nothing to look up: it is
      // answered without a search, a gap report or a booking offer.
      const smallTalk = isSmallTalk(question);
      if (!smallTalk && conf.level === 'low' && cfg.webSearch && searchAllowed(cfg.webSearch, question)) {
        webSearched = true;
        yield { type: 'tool_call', tool: 'web_search', title: 'Searched ' + cfg.webSearch.label, status: 'running' };
        let searchFailed = false;
        try {
          const searched = await runWebSearchDetailed(cfg.webSearch, question, {
            signal: turnSignal,
            timeoutMs: cfg.webSearch.timeoutMs,
            onError: () => { searchFailed = true; },
          });
          webSources = searched.sources;
          searchCost = searched.cost;
          yield { type: 'tool_call', tool: 'web_search', title: 'Searched ' + cfg.webSearch.label, status: searchFailed ? 'error' : 'done' };
        } catch {
          if (cfg.webSearch.reportsCost) searchCost = 'unknown';
          yield { type: 'tool_call', tool: 'web_search', title: 'Searched ' + cfg.webSearch.label, status: 'error' };
        }
      }
      
      let citations = buildCitations(chunks, webSources);
      // Similar-looking docs can still not answer the question. When a search is
      // available and has not run, the model is asked to say so with a marker, and
      // the search runs then. Not with host tools: a second answer would run them twice.
      const detectMiss = !smallTalk && !webSearched && !!cfg.webSearch && cfg.tools.length === 0;
      let preambleEmitted = false;
      function* emitPreamble(): Generator<AgentEvent> {
        if (preambleEmitted) return;
        preambleEmitted = true;
        yield { type: 'confidence', level: conf.level, score: conf.score, webSearched };
        if (citations.length > 0) {
          yield { type: 'citations', citations };
        }
      }
      // When miss detection is inactive, emit confidence & citations immediately.
      // When miss detection is active, defer them until we know whether a late
      // web_search will run so SSE order stays strictly tool_call -> confidence -> citations -> tokens.
      if (!detectMiss) {
        yield* emitPreamble();
      }
      
      const system = buildSystemPrompt({
        agentName: cfg.agentName,
        instructions: cfg.instructions,
        identity: validatedCtx.identity,
        pageContext: sanitizePageContext(validatedReq.pageContext, cfg.limits.maxPageContextChars),
        chunks,
        webSources,
        ...(detectMiss ? { missMarker: MISS_MARKER } : {}),
        intent,
        accountContext,
      });
      
      let history: ChatTurn[] = validatedReq.messages;
      let mem;
      if (validatedCtx.sessionId && cfg.memoryStore) {
        mem = createMemory({ store: cfg.memoryStore(validatedCtx.sessionId) });
        const latestUserMsg = validatedReq.messages[validatedReq.messages.length - 1]!;
        const storedUserMsg = cfg.maskPii
          ? { ...latestUserMsg, content: maskMessageContent(latestUserMsg.content) }
          : latestUserMsg;
        await mem.add(storedUserMsg as unknown as import('@nrouter_ai/sdk').ChatMessage);
        const past = await mem.messages();
        history = past.map(m => ({ role: m.role as 'user'|'assistant', content: m.content as any }));
      }
      
      let fullResponse = '';
      let costEvent: CostEvent | undefined;
      // Answers the visitor never saw (the model said the docs do not cover it) were still billed.
      const unseenAnswerCosts: CostEvent[] = [];
      let docsMissed = false;
      // A second attempt (next model, or the guardrail retry) is only safe while
      // the visitor has seen no token and no host tool has run.
      let tokensEmitted = false;
      let hostToolRan = false;
      let modelIndex = 0;
      
      async function executePhase(sysPrompt: string, model: string) {
         let msgs = [{ role: 'system' as const, content: sysPrompt }, ...history];
         if (cfg.maskPii) {
           msgs = msgs.map(m => ({
             ...m,
             content: maskMessageContent(m.content) as any
           }));
         }
         const phaseEvents: AgentEvent[] = [];
         const tResult = await runToolPhase(cfg, msgs as unknown as import('@nrouter_ai/sdk').ChatMessage[], (ev) => {
            hostToolRan = true;
            phaseEvents.push({ type: 'tool_call', tool: ev.tool, title: ev.title, status: ev.status });
            if (cfg.hooks.onToolCall) callHook(cfg.hooks, 'onToolCall', ev);
         }, turnSignal, model);
         
         if (cfg.tools && cfg.tools.length > 0) {
           return {
             phaseEvents,
             sResult: {
               chunks: (async function* () {
                 if (tResult.text) yield tResult.text;
               })(),
               cost: tResult.cost
             }
           };
         }
         
         const sResult = await streamChat(cfg.client, {
            model,
            messages: tResult.messages,
            maxTokens: cfg.maxTokens,
            signal: turnSignal,
            maskPii: cfg.maskPii
         });
         
         return { phaseEvents, sResult };
      }

      // One answer attempt. An availability refusal moves to the next configured
      // model; `modelIndex` is shared, so the request makes at most
      // models.length - 1 fallbacks in total, the guardrail retry included.
      async function* answer(sysPrompt: string, watchForMiss = false): AsyncGenerator<AgentEvent> {
         for (;;) {
            try {
               const { phaseEvents, sResult } = await executePhase(sysPrompt, cfg.models[modelIndex]!);
               for (const ev of phaseEvents) yield ev;
               // While the opening of the answer could still be the marker, hold it back.
               let held = '';
               let deciding = watchForMiss;
               let missed = false;
               for await (const chunk of sResult.chunks) {
                  if (missed) continue;
                  if (deciding) {
                     held += chunk;
                     const opening = held.trimStart();
                     if (opening.length < MISS_MARKER.length && MISS_MARKER.startsWith(opening)) continue;
                     deciding = false;
                     if (opening.startsWith(MISS_MARKER)) { missed = true; continue; }
                     yield* emitPreamble();
                     fullResponse += held;
                     tokensEmitted = true;
                     yield { type: 'token', text: held };
                     continue;
                  }
                  yield* emitPreamble();
                  fullResponse += chunk;
                  tokensEmitted = true;
                  yield { type: 'token', text: chunk };
               }
               if (missed) {
                  // A reply with no price is still a billed call: count it as unknown, never leave it out.
                  unseenAnswerCosts.push(sResult.cost ?? { costUsd: null, status: 'unpriced' });
                  docsMissed = true;
                  return;
               }
               if (deciding && held !== '') {
                  // The stream ended while still undecided: it was an ordinary, very short answer.
                  yield* emitPreamble();
                  fullResponse += held;
                  tokensEmitted = true;
                  yield { type: 'token', text: held };
               }
               yield* emitPreamble();
               costEvent = sResult.cost;
               return;
            } catch (err) {
               // Decided on the raw error: toSafeError drops the HTTP status.
               const canFallBack = modelIndex < cfg.models.length - 1
                  && !tokensEmitted
                  && !hostToolRan
                  && isModelFallbackEligible(err);
               if (!canFallBack) throw err;
               modelIndex++;
            }
         }
      }

      // The answer failed, but a search already ran and was billed: report that
      // part. What the failed answer cost is unknown, so the total is too.
      function* searchOnlyCost(): Generator<AgentEvent> {
         // Nothing else was billed before the failure: nothing to report.
         if (searchCost === undefined && unseenAnswerCosts.length === 0) return;
         const turnCost: CostEvent = searchCost === undefined
            ? { costUsd: null, status: 'unpriced', chatCostUsd: null }
            : addSearchCost({ costUsd: null, status: 'unpriced' }, searchCost);
         yield {
            type: 'cost',
            costUsd: null,
            status: 'unpriced',
            chatCostUsd: turnCost.chatCostUsd,
            ...(turnCost.searchCostUsd !== undefined ? { searchCostUsd: turnCost.searchCostUsd } : {}),
         };
         if (cfg.hooks.onCost) callHook(cfg.hooks, 'onCost', turnCost);
      }

      try {
         yield* answer(system, detectMiss);
         if (docsMissed && cfg.webSearch) {
            if (searchAllowed(cfg.webSearch, question)) {
               webSearched = true;
               yield { type: 'tool_call', tool: 'web_search', title: 'Searched ' + cfg.webSearch.label, status: 'running' };
               let searchFailed = false;
               try {
                  const searched = await runWebSearchDetailed(cfg.webSearch, question, {
                    signal: turnSignal,
                    timeoutMs: cfg.webSearch.timeoutMs,
                    onError: () => { searchFailed = true; },
                  });
                  webSources = searched.sources;
                  searchCost = searched.cost;
                  yield { type: 'tool_call', tool: 'web_search', title: 'Searched ' + cfg.webSearch.label, status: searchFailed ? 'error' : 'done' };
               } catch {
                  // The first reply was held back, so the visitor has nothing yet: a broken
                  // search must not also cost them the answer. A sent search may have been charged.
                  if (cfg.webSearch.reportsCost) searchCost = 'unknown';
                  yield { type: 'tool_call', tool: 'web_search', title: 'Searched ' + cfg.webSearch.label, status: 'error' };
               }
               citations = buildCitations(chunks, webSources);
            }
            yield* emitPreamble();
            // Answer again, from whatever there now is, without asking for the marker.
            yield* answer(buildSystemPrompt({
               agentName: cfg.agentName,
               instructions: cfg.instructions,
               identity: validatedCtx.identity,
               pageContext: sanitizePageContext(validatedReq.pageContext, cfg.limits.maxPageContextChars),
               chunks,
               webSources
            }));
         }
      } catch (err: any) {
         yield* emitPreamble();
         const safeErr = toSafeError(err, config.apiKey ? [config.apiKey] : undefined);
         if (safeErr.code === 'guardrail_blocked' && webSearched && !tokensEmitted && !hostToolRan) {
            const systemRetry = buildSystemPrompt({
              agentName: cfg.agentName,
              instructions: cfg.instructions,
              identity: validatedCtx.identity,
              pageContext: sanitizePageContext(validatedReq.pageContext, cfg.limits.maxPageContextChars),
              chunks,
              webSources: undefined,
              // The visitor already has the citation list; keep its numbering.
              citations
            });
            try {
               yield* answer(systemRetry);
            } catch (retryErr: any) {
               const safeRetryErr = toSafeError(retryErr, config.apiKey ? [config.apiKey] : undefined);
               yield toErrorEvent(safeRetryErr);
               yield* searchOnlyCost();
               yield { type: 'done' };
               return;
            }
         } else {
            yield toErrorEvent(safeErr);
            yield* searchOnlyCost();
            yield { type: 'done' };
            return;
         }
      }

      // Always leave the visitor with a useful next step when neither the
      // knowledge base nor the optional web search can answer the question.
      if (docsMissed && !fullResponse) {
         const fallback = intent.category === 'off_topic'
            ? 'I can help with nRouter support, dashboard, API, billing, model, and MCP questions. Please ask one of those and I’ll point you to the right information.'
            : 'I couldn’t confirm that from the available nRouter documentation. Please share the relevant request ID or check the dashboard documentation, and contact support if you need account-specific help.';
         fullResponse = fallback;
         tokensEmitted = true;
         yield { type: 'token', text: fallback };
      }

      // Both are deterministic: no model call, and the model never sees the booking URL.
      if (cfg.suggestions) {
         // Titles come from the knowledge index, so they are masked like any other outbound text.
         const built = buildSuggestions(chunks, cfg.suggestions.max);
         const questions = cfg.maskPii ? built.map(maskPii) : built;
         if (questions.length > 0) yield { type: 'suggestions', questions };
      }
      if (cfg.booking && ((conf.level === 'low' && !smallTalk) || matchesBookingIntent(question) || matchesHumanIntent(question))) {
         yield { type: 'action', action: 'book_meeting', url: cfg.booking.url, label: cfg.booking.label };
      }

      if (costEvent) {
         // The search is a second billed call; count it with the answer.
         const turnCost = addSearchCost(sumChatCosts([...unseenAnswerCosts, costEvent]), searchCost);
         yield {
            type: 'cost',
            costUsd: turnCost.costUsd,
            status: turnCost.status,
            requestId: turnCost.requestId,
            ...(turnCost.chatCostUsd !== undefined ? { chatCostUsd: turnCost.chatCostUsd } : {}),
            ...(turnCost.searchCostUsd !== undefined ? { searchCostUsd: turnCost.searchCostUsd } : {}),
            ...(turnCost.actualModel !== undefined ? { actualModel: turnCost.actualModel } : {}),
            ...(turnCost.routingChain !== undefined ? { routingChain: turnCost.routingChain } : {}),
         };
         if (cfg.hooks.onCost) {
            callHook(cfg.hooks, 'onCost', turnCost);
         }
      }

      if (mem && fullResponse) {
         await mem.add({ role: 'assistant', content: cfg.maskPii ? maskPii(fullResponse) : fullResponse });
      }

      if (cfg.hooks.onTurnMetrics) {
        callHook(cfg.hooks, 'onTurnMetrics', {
          strategy: cfg.knowledgeStrategy,
          cacheHit: false,
          knowledgeMs,
          answerMs: Math.max(0, Date.now() - requestStartedAt - knowledgeMs),
          totalMs: Date.now() - requestStartedAt,
          contextChars: chunks.reduce((total, chunk) => total + chunk.content.length, 0),
        });
      }

      if (matchesHumanIntent(question)) {
         if (cfg.hooks.onEscalation) {
            callHook(cfg.hooks, 'onEscalation', {
               question: safeQuestion,
               confidence: conf.level,
               webSearched,
               sessionId: validatedCtx.sessionId,
               reason: 'human_requested'
            });
         }
      } else if (conf.level === 'low' && !smallTalk) {
         if (cfg.hooks.onEscalation) {
            callHook(cfg.hooks, 'onEscalation', {
               question: safeQuestion,
               confidence: conf.level,
               webSearched,
               sessionId: validatedCtx.sessionId,
               reason: 'low_confidence'
            });
         }
      }

      if (conf.level === 'low' && !smallTalk) {
         if (cfg.hooks.onGap) {
            callHook(cfg.hooks, 'onGap', {
               question: safeQuestion,
               normalized: normalizeQuestion(safeQuestion),
               confidence: conf.level,
               webSearched,
               sessionId: validatedCtx.sessionId
            });
         }
      }

      yield { type: 'done' };
    } catch (err: any) {
      const safeErr = toSafeError(err, config.apiKey ? [config.apiKey] : undefined);
      yield toErrorEvent(safeErr);
      yield { type: 'done' };
    } finally {
      cleanupFns.forEach((fn) => fn());
    }
  }

  async function* chat(req: unknown, ctx?: import('./types.js').TrustedContext): AsyncIterable<AgentEvent> {
    // A dynamic authenticated account lookup must not replay data from a stale response cache entry.
    if (!cfg.responseCache || cfg.userDataProvider) { yield* uncachedChat(req, ctx); return; }
    let validatedReq: ChatRequest;
    let validatedCtx: import('./types.js').TrustedContext;
    try {
      validatedReq = validateChatRequest(req, cfg.limits);
      validatedCtx = ctx ? validateTrustedContext(ctx) : {};
    } catch (err: any) {
      const safeErr = toSafeError(err, config.apiKey ? [config.apiKey] : undefined);
      yield toErrorEvent(safeErr);
      yield { type: 'done' };
      return;
    }
    const key = responseCacheKey(validatedReq, validatedCtx);
    const cached = cfg.responseCache.get(key);
    if (cached) {
      if (cfg.hooks.onTurnMetrics) callHook(cfg.hooks, 'onTurnMetrics', {
        strategy: cfg.knowledgeStrategy, cacheHit: true, knowledgeMs: 0, answerMs: 0, totalMs: 0, contextChars: 0,
      });
      yield* cached;
      return;
    }
    const events: AgentEvent[] = [];
    for await (const event of uncachedChat(validatedReq, validatedCtx, { req: validatedReq, ctx: validatedCtx })) { events.push(event); yield event; }
    cfg.responseCache.set(key, events);
  }

  function chatSSE(req: unknown, ctx?: import('./types.js').TrustedContext): ReadableStream<Uint8Array> {
    const ac = new AbortController();
    const untrustedReq = (req || {}) as any;
    if (untrustedReq?.signal) {
      if (untrustedReq.signal.aborted) {
        ac.abort(untrustedReq.signal.reason);
      } else {
        untrustedReq.signal.addEventListener('abort', () => ac.abort(untrustedReq.signal.reason), { once: true });
      }
    }
    return toSSE(chat({ ...untrustedReq, signal: ac.signal }, ctx), ac);
  }

  async function feedback(x: unknown): Promise<void> {
    const fb = validateFeedback(x);
    if (cfg.hooks.onFeedback) {
      callHook(cfg.hooks, 'onFeedback', fb);
    }
    if (fb.rating === 'down' && cfg.hooks.onEscalation) {
      callHook(cfg.hooks, 'onEscalation', {
        question: fb.question ? (cfg.maskPii ? maskPii(fb.question) : fb.question) : '',
        confidence: fb.confidence || 'low',
        webSearched: fb.webSearched || false,
        sessionId: fb.sessionId,
        reason: 'unresolved'
      });
    }
  }

  return { chat, chatSSE, feedback };
}
