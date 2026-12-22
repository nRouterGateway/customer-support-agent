import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createSupportAgent } from '../src/agent.js';
import type { nRouter } from '@nrouter_ai/sdk';
import { nRouterGuardrailBlockedError, classifyError } from '@nrouter_ai/sdk';
import { SupportAgentError } from '../src/errors.js';

vi.mock('../src/retrieval.js', () => ({ retrieve: vi.fn().mockResolvedValue([]) }));
vi.mock('../src/confidence.js', () => ({ scoreConfidence: vi.fn().mockReturnValue({ level: 'high', score: 0.9 }) }));
vi.mock('../src/prompt.js', () => ({ buildCitations: vi.fn().mockReturnValue([]), buildSystemPrompt: vi.fn().mockReturnValue('sys') }));
vi.mock('../src/page-context.js', () => ({ sanitizePageContext: vi.fn().mockReturnValue(null) }));
vi.mock('../src/gaps.js', () => ({ latestQuestion: vi.fn().mockReturnValue('Q'), normalizeQuestion: vi.fn().mockReturnValue('q') }));
vi.mock('../src/tools.js', () => ({ runToolPhase: vi.fn().mockImplementation(async (c, m, e) => ({ messages: m, ranTools: false })) }));
vi.mock('../src/web-search.js', () => ({
  runWebSearch: vi.fn().mockResolvedValue([]),
  runWebSearchDetailed: vi.fn().mockResolvedValue({ sources: [] }),
  searchAllowed: vi.fn().mockReturnValue(true),
}));
vi.mock('../src/client.js', () => ({
  createClient: vi.fn(),
  streamChat: vi.fn().mockImplementation(async (client, opts) => {
    const res = await client.nr.stream(opts);
    return { cost: res.meta.cost as any, chunks: res.chunks as any };
  })
}));
vi.mock('../src/hooks.js', () => ({ callHook: vi.fn() }));
vi.mock('../src/sse.js', () => ({
  toSSE: vi.fn().mockReturnValue(new ReadableStream({
    start(c) { c.enqueue(new TextEncoder().encode('[DONE]')); c.close(); }
  }))
}));
vi.mock('../src/feedback.js', () => ({ validateFeedback: vi.fn().mockReturnValue({ rating: 'up' }) }));

describe('SupportAgent', () => {
  let fakeClient: nRouter;
  let streamGenerator: any;
  const fakeIndex = { version: 1 as const, embeddingModel: 't', dimensions: 2, createdAt: '2026', chunks: [] };

  beforeEach(async () => {
    vi.clearAllMocks();
    // A failing test must not leak its question into later tests.
    const { latestQuestion } = await import('../src/gaps.js');
    vi.mocked(latestQuestion).mockReturnValue('Q');
    streamGenerator = async function* () {
      yield 'token1';
      yield 'token2';
    };
    fakeClient = {
      nr: {
        stream: vi.fn().mockImplementation(async () => {
          return { meta: { cost: { costUsd: 0.05, status: 'exact' } }, chunks: streamGenerator() };
        })
      },
      embeddings: {
        create: vi.fn().mockResolvedValue({ data: [{ embedding: [1, 0] }] })
      }
    } as unknown as nRouter;
  });

  it('event ORDER (confidence, citations, tokens, cost, done)', async () => {
    const { scoreConfidence } = await import('../src/confidence.js');
    vi.mocked(scoreConfidence).mockReturnValue({ level: 'high', score: 0.9 });
    
    const { buildCitations } = await import('../src/prompt.js');
    vi.mocked(buildCitations).mockReturnValue([{ title: 'Doc', url: 'http' }]);

    const agent = createSupportAgent({ client: fakeClient, model: 'm', knowledge: fakeIndex });
    const events = [];
    for await (const ev of agent.chat({ messages: [{ role: 'user', content: 'hi' }] })) {
      events.push(ev);
    }
    
    expect(events.map(e => e.type)).toEqual(['confidence', 'citations', 'token', 'token', 'cost', 'done']);
    expect(events[0]).toMatchObject({ level: 'high', score: 0.9, webSearched: false });
    expect(events[1]).toMatchObject({ citations: [{ title: 'Doc', url: 'http' }] });
    expect(events[2]).toMatchObject({ text: 'token1' });
  });

  it('CAG skips per-question embeddings, filters by trusted audience, and reports timings', async () => {
    const { buildSystemPrompt } = await import('../src/prompt.js');
    const { callHook } = await import('../src/hooks.js');
    const metrics = vi.fn();
    const agent = createSupportAgent({
      client: fakeClient,
      model: 'm',
      knowledge: fakeIndex,
      knowledgeStrategy: 'cag',
      knowledgeCorpus: [
        { title: 'Public', url: 'https://docs.test/public', content: 'Public guide' },
        { title: 'Private', url: 'https://docs.test/private', content: 'Staff-only guide', audiences: ['staff'] },
      ],
      hooks: { onTurnMetrics: metrics },
      responseCache: false,
    });

    for await (const _ of agent.chat({ messages: [{ role: 'user', content: 'Question' }] }, { audiences: ['customers'] })) { /* drain */ }

    expect(fakeClient.embeddings.create).not.toHaveBeenCalled();
    const prompt = vi.mocked(buildSystemPrompt).mock.calls.at(-1)?.[0];
    expect(prompt?.chunks.map(chunk => chunk.content)).toEqual(['Public guide']);
    expect(callHook).toHaveBeenCalledWith(expect.objectContaining({ onTurnMetrics: metrics }), 'onTurnMetrics', expect.objectContaining({
      strategy: 'cag', cacheHit: false, contextChars: 'Public guide'.length,
    }));
  });

  it('answers a documented FAQ before retrieval or a model call, reported as faqHit (not a response-cache hit)', async () => {
    const { latestQuestion } = await import('../src/gaps.js');
    const { retrieve } = await import('../src/retrieval.js');
    const { callHook } = await import('../src/hooks.js');
    vi.mocked(latestQuestion).mockReturnValueOnce('How does the platform fee work?');
    const metrics = vi.fn();
    const agent = createSupportAgent({ client: fakeClient, model: 'm', knowledge: fakeIndex, hooks: { onTurnMetrics: metrics }, responseCache: false });

    const events = [];
    for await (const event of agent.chat({ messages: [{ role: 'user', content: 'platform fee?' }] })) events.push(event);

    expect(events.map((event) => event.type)).toEqual(['confidence', 'citations', 'token', 'done']);
    expect(vi.mocked(retrieve)).not.toHaveBeenCalled();
    expect(fakeClient.nr.stream).not.toHaveBeenCalled();
    expect(callHook).toHaveBeenCalledWith(expect.objectContaining({ onTurnMetrics: metrics }), 'onTurnMetrics', expect.objectContaining({
      cacheHit: false, faqHit: true, knowledgeMs: 0, answerMs: 0,
    }));
  });

  it('serves the same public FAQ text to every tenant without loading any account data', async () => {
    const { latestQuestion } = await import('../src/gaps.js');
    vi.mocked(latestQuestion).mockReturnValue('How does the platform fee work?');
    const load = vi.fn().mockResolvedValue('Plan: Secret-A');
    const agent = createSupportAgent({ client: fakeClient, model: 'm', knowledge: fakeIndex, userDataProvider: { load } });

    const run = async (tenantId: string) => {
      const events = [];
      for await (const event of agent.chat({ messages: [{ role: 'user', content: 'fee?' }] }, { tenantId, userId: `u-${tenantId}` })) events.push(event);
      return events;
    };
    const a = await run('tenant-a');
    const b = await run('tenant-b');

    expect(a).toEqual(b);
    expect(load).not.toHaveBeenCalled();
    expect(JSON.stringify(a)).not.toContain('Secret-A');
    vi.mocked(latestQuestion).mockReturnValue('Q');
  });

  it('never replays one tenant\'s cached answer to another tenant for the same request', async () => {
    let call = 0;
    vi.mocked(fakeClient.nr.stream).mockImplementation(async () => {
      call += 1;
      const text = `answer-for-call-${call}`;
      return { meta: { cost: { costUsd: 0.01, status: 'exact' } }, chunks: (async function* () { yield text; })() } as any;
    });
    const agent = createSupportAgent({ client: fakeClient, model: 'm', knowledge: fakeIndex });
    const req = { messages: [{ role: 'user' as const, content: 'Q' }] };
    const text = async (tenantId: string) => {
      let out = '';
      for await (const event of agent.chat(req, { tenantId })) if (event.type === 'token') out += event.text;
      return out;
    };

    expect(await text('tenant-a')).toBe('answer-for-call-1');
    expect(await text('tenant-b')).toBe('answer-for-call-2');
    expect(await text('tenant-a')).toBe('answer-for-call-1');
    expect(call).toBe(2);
  });

  it('does not short-circuit an FAQ when the visitor asks for a human, so escalation still runs', async () => {
    const { latestQuestion } = await import('../src/gaps.js');
    const { callHook } = await import('../src/hooks.js');
    vi.mocked(latestQuestion).mockReturnValue('I cannot sign in, connect me to a human');
    const onEscalation = vi.fn();
    const agent = createSupportAgent({ client: fakeClient, model: 'm', knowledge: fakeIndex, hooks: { onEscalation }, responseCache: false });

    for await (const _ of agent.chat({ messages: [{ role: 'user', content: 'x' }] })) { /* drain */ }

    expect(fakeClient.nr.stream).toHaveBeenCalled();
    expect(callHook).toHaveBeenCalledWith(expect.objectContaining({ onEscalation }), 'onEscalation', expect.anything());
    vi.mocked(latestQuestion).mockReturnValue('Q');
  });

  it('skips the built-in FAQ answers when curatedAnswers is false', async () => {
    const { latestQuestion } = await import('../src/gaps.js');
    vi.mocked(latestQuestion).mockReturnValueOnce('How does the platform fee work?');
    const agent = createSupportAgent({ client: fakeClient, model: 'm', knowledge: fakeIndex, curatedAnswers: false, responseCache: false });

    for await (const _ of agent.chat({ messages: [{ role: 'user', content: 'x' }] })) { /* drain */ }

    expect(fakeClient.nr.stream).toHaveBeenCalled();
  });

  it('loads signed-in account data for each turn and includes it with retrieved knowledge', async () => {
    const { buildSystemPrompt } = await import('../src/prompt.js');
    const load = vi.fn().mockResolvedValue('Plan: Team');
    const agent = createSupportAgent({
      client: fakeClient,
      model: 'm',
      knowledge: fakeIndex,
      userDataProvider: { load },
    });
    const request = { messages: [{ role: 'user' as const, content: 'What plan am I on?' }] };
    const trustedContext = { tenantId: 'org-1', userId: 'user-1' };

    for await (const _ of agent.chat(request, trustedContext)) { /* drain */ }
    for await (const _ of agent.chat(request, trustedContext)) { /* dynamic account data skips replay cache */ }

    expect(load).toHaveBeenCalledTimes(2);
    expect(load).toHaveBeenCalledWith(expect.objectContaining({ tenantId: 'org-1', userId: 'user-1', question: 'Q' }));
    expect(vi.mocked(buildSystemPrompt).mock.calls.at(-1)?.[0]).toMatchObject({ accountContext: 'Plan: Team' });
  });

  it('does not query or answer account data without authenticated tenant and user IDs', async () => {
    const load = vi.fn();
    const agent = createSupportAgent({ client: fakeClient, model: 'm', knowledge: fakeIndex, userDataProvider: { load } });
    const events = [];
    for await (const event of agent.chat({ messages: [{ role: 'user', content: 'What plan am I on?' }] })) events.push(event);

    expect(load).not.toHaveBeenCalled();
    expect(events.find(event => event.type === 'error')).toMatchObject({ code: 'invalid_request' });
    expect(fakeClient.nr.stream).not.toHaveBeenCalled();
  });

  it('low confidence → onGap called, web search path', async () => {
    const { scoreConfidence } = await import('../src/confidence.js');
    vi.mocked(scoreConfidence).mockReturnValue({ level: 'low', score: 0.1 });
    const { callHook } = await import('../src/hooks.js');

    const agent = createSupportAgent({ 
      client: fakeClient, 
      model: 'm', 
      knowledge: fakeIndex,
      webSearch: { label: 'Google', search: vi.fn() },
      hooks: { onGap: vi.fn() }
    });
    
    const events = [];
    for await (const ev of agent.chat({ messages: [{ role: 'user', content: 'hi' }] })) {
      events.push(ev);
    }
    
    const types = events.map(e => e.type);
    expect(types).toContain('tool_call');
    expect(events.find(e => e.type === 'tool_call' && e.status === 'running')).toBeDefined();
    
    expect(callHook).toHaveBeenCalledWith(expect.anything(), 'onGap', expect.objectContaining({ confidence: 'low', webSearched: true }));
  });

  describe('a greeting is not a question', () => {
    async function greet(level: 'low' | 'medium', config: Record<string, unknown> = {}) {
      const { latestQuestion } = await import('../src/gaps.js');
      vi.mocked(latestQuestion).mockReturnValueOnce('hi');
      const { scoreConfidence } = await import('../src/confidence.js');
      vi.mocked(scoreConfidence).mockReturnValue({ level, score: level === 'low' ? 0.1 : 0.4 });
      const agent = createSupportAgent({
        client: fakeClient, model: 'm', knowledge: fakeIndex,
        webSearch: { label: 'B', search: vi.fn() },
        ...config,
      } as any);
      const events: any[] = [];
      for await (const ev of agent.chat({ messages: [{ role: 'user', content: 'hi' }] })) events.push(ev);
      return events;
    }

    it('does not search on low confidence, and still answers', async () => {
      const { runWebSearchDetailed } = await import('../src/web-search.js');
      const events = await greet('low');

      expect(runWebSearchDetailed).not.toHaveBeenCalled();
      expect(events.some(e => e.type === 'tool_call')).toBe(false);
      expect(events.find(e => e.type === 'confidence')).toMatchObject({ webSearched: false });
      expect(events.filter(e => e.type === 'token').map(e => e.text).join('')).toBe('token1token2');
    });

    it('does not ask the model for the docs-miss marker', async () => {
      const { buildSystemPrompt } = await import('../src/prompt.js');
      await greet('medium');

      expect(buildSystemPrompt).toHaveBeenCalledTimes(1);
      expect(vi.mocked(buildSystemPrompt).mock.calls[0]![0]).not.toHaveProperty('missMarker');
    });

    it('a greeting followed by a question is a question: it still searches', async () => {
      const { latestQuestion } = await import('../src/gaps.js');
      vi.mocked(latestQuestion).mockReturnValueOnce('hi, is nrouter hiring?');
      const { scoreConfidence } = await import('../src/confidence.js');
      vi.mocked(scoreConfidence).mockReturnValue({ level: 'low', score: 0.1 });
      const { runWebSearchDetailed } = await import('../src/web-search.js');
      const agent = createSupportAgent({ client: fakeClient, model: 'm', knowledge: fakeIndex, webSearch: { label: 'B', search: vi.fn() } });
      const events: any[] = [];
      for await (const ev of agent.chat({ messages: [{ role: 'user', content: 'hi, is nrouter hiring?' }] })) events.push(ev);

      expect(runWebSearchDetailed).toHaveBeenCalledTimes(1);
      expect(events.find(e => e.type === 'confidence')).toMatchObject({ webSearched: true });
    });

    it('is not reported as a gap and does not offer a booking', async () => {
      const { callHook } = await import('../src/hooks.js');
      const events = await greet('low', { hooks: { onGap: vi.fn() }, booking: { url: 'https://example.com/book' } });

      expect(callHook).not.toHaveBeenCalledWith(expect.anything(), 'onGap', expect.anything());
      expect(events.some(e => e.type === 'action')).toBe(false);
    });
  });

  it('gives the search the timeout its provider asks for', async () => {
    const { scoreConfidence } = await import('../src/confidence.js');
    vi.mocked(scoreConfidence).mockReturnValue({ level: 'low', score: 0.1 });
    const { runWebSearchDetailed } = await import('../src/web-search.js');
    vi.mocked(runWebSearchDetailed).mockClear();

    const agent = createSupportAgent({
      client: fakeClient,
      model: 'm',
      knowledge: fakeIndex,
      webSearch: { label: 'B', search: vi.fn(), timeoutMs: 30_000 },
    });
    for await (const _ of agent.chat({ messages: [{ role: 'user', content: 'hi' }] })) { /* drain */ }

    expect(runWebSearchDetailed).toHaveBeenCalledWith(expect.anything(), expect.any(String), expect.objectContaining({ timeoutMs: 30_000 }));
  });

  it('adds what the search cost to the cost event and the onCost hook', async () => {
    const { scoreConfidence } = await import('../src/confidence.js');
    vi.mocked(scoreConfidence).mockReturnValue({ level: 'low', score: 0.1 });
    const { runWebSearchDetailed } = await import('../src/web-search.js');
    vi.mocked(runWebSearchDetailed).mockResolvedValueOnce({ sources: [], cost: { costUsd: 0.03, status: 'exact' } });
    const { callHook } = await import('../src/hooks.js');

    const agent = createSupportAgent({
      client: fakeClient,
      model: 'm',
      knowledge: fakeIndex,
      webSearch: { label: 'B', search: vi.fn(), reportsCost: true },
      hooks: { onCost: vi.fn() },
    });
    const events = [];
    for await (const ev of agent.chat({ messages: [{ role: 'user', content: 'hi' }] })) events.push(ev);

    const cost = events.find(e => e.type === 'cost');
    expect(cost).toMatchObject({ status: 'exact', chatCostUsd: 0.05, searchCostUsd: 0.03 });
    expect((cost as { costUsd: number }).costUsd).toBeCloseTo(0.08, 10);
    expect(callHook).toHaveBeenCalledWith(expect.anything(), 'onCost', expect.objectContaining({ searchCostUsd: 0.03, chatCostUsd: 0.05 }));
  });

  it('a search whose charge is unknown makes the turn unpriced', async () => {
    const { scoreConfidence } = await import('../src/confidence.js');
    vi.mocked(scoreConfidence).mockReturnValue({ level: 'low', score: 0.1 });
    const { runWebSearchDetailed } = await import('../src/web-search.js');
    vi.mocked(runWebSearchDetailed).mockResolvedValueOnce({ sources: [], cost: 'unknown' });

    const agent = createSupportAgent({
      client: fakeClient,
      model: 'm',
      knowledge: fakeIndex,
      webSearch: { label: 'B', search: vi.fn(), reportsCost: true },
    });
    const events = [];
    for await (const ev of agent.chat({ messages: [{ role: 'user', content: 'hi' }] })) events.push(ev);

    expect(events.find(e => e.type === 'cost')).toMatchObject({ costUsd: null, status: 'unpriced', chatCostUsd: 0.05, searchCostUsd: null });
  });

  it('does not search, or say it searched, when the provider gate says no', async () => {
    const { scoreConfidence } = await import('../src/confidence.js');
    vi.mocked(scoreConfidence).mockReturnValue({ level: 'low', score: 0.1 });
    const { runWebSearchDetailed, searchAllowed } = await import('../src/web-search.js');
    vi.mocked(runWebSearchDetailed).mockClear();
    vi.mocked(searchAllowed).mockReturnValueOnce(false);

    const agent = createSupportAgent({ client: fakeClient, model: 'm', knowledge: fakeIndex, webSearch: { label: 'B', search: vi.fn() } });
    const events = [];
    for await (const ev of agent.chat({ messages: [{ role: 'user', content: 'hi' }] })) events.push(ev);

    expect(runWebSearchDetailed).not.toHaveBeenCalled();
    expect(events.some(e => e.type === 'tool_call')).toBe(false);
    expect(events.find(e => e.type === 'confidence')).toMatchObject({ webSearched: false });
  });

  describe('the docs look relevant but do not answer: search then', () => {
    const MARK = '[[NOT_IN_DOCS]]';
    const once = (...parts: string[]) => ({ cost: { costUsd: 0.01, status: 'exact' as const }, chunks: (async function* () { for (const p of parts) yield p; })() });

    async function run(config: Record<string, unknown>, ...answers: Array<ReturnType<typeof once>>) {
      const { streamChat } = await import('../src/client.js');
      const { scoreConfidence } = await import('../src/confidence.js');
      vi.mocked(scoreConfidence).mockReturnValue({ level: 'high', score: 0.6 });
      let n = 0;
      vi.mocked(streamChat).mockImplementation(async () => answers[Math.min(n++, answers.length - 1)]!);
      const agent = createSupportAgent({ client: fakeClient, model: 'm', knowledge: fakeIndex, ...config } as any);
      const events: any[] = [];
      for await (const ev of agent.chat({ messages: [{ role: 'user', content: 'is nrouter hiring' }] })) events.push(ev);
      return { events, calls: () => n, text: events.filter(e => e.type === 'token').map(e => e.text).join('') };
    }

    it('asks the model to say so, and searches when it does', async () => {
      const { runWebSearchDetailed } = await import('../src/web-search.js');
      const { buildSystemPrompt } = await import('../src/prompt.js');
      vi.mocked(runWebSearchDetailed).mockResolvedValueOnce({ sources: [{ title: 'careers', url: 'https://x/careers', snippet: 'We are hiring.' }], cost: { costUsd: 0.03, status: 'exact' } });

      const { events, calls, text } = await run({ webSearch: { label: 'the site', search: vi.fn(), reportsCost: true } }, once(MARK), once('Yes, see the careers page.'));

      expect(vi.mocked(buildSystemPrompt).mock.calls[0]![0].missMarker).toBe(MARK);
      expect(runWebSearchDetailed).toHaveBeenCalledTimes(1);
      expect(calls()).toBe(2);
      // The marker never reaches the visitor; the second answer does.
      expect(text).toBe('Yes, see the careers page.');
      expect(events.filter(e => e.type === 'tool_call').map(e => e.status)).toEqual(['running', 'done']);
      // The second prompt carries the web sources and no longer asks for the marker.
      const second = vi.mocked(buildSystemPrompt).mock.calls.at(-1)![0];
      expect(second.webSources).toHaveLength(1);
      expect(second.missMarker).toBeUndefined();
      // Both answers and the search are in the bill.
      const cost = events.find(e => e.type === 'cost');
      expect(cost.chatCostUsd).toBeCloseTo(0.02, 10);
      expect(cost.searchCostUsd).toBe(0.03);
      expect(cost.costUsd).toBeCloseTo(0.05, 10);
    });

    it('recognises the marker when it arrives in pieces, with leading whitespace', async () => {
      const { runWebSearchDetailed } = await import('../src/web-search.js');
      vi.mocked(runWebSearchDetailed).mockClear();
      const { text, calls } = await run({ webSearch: { label: 's', search: vi.fn() } }, once(' \n[[NOT_', 'IN_DOCS', ']]'), once('second'));
      expect(runWebSearchDetailed).toHaveBeenCalledTimes(1);
      expect(calls()).toBe(2);
      expect(text).toBe('second');
    });

    it('streams an ordinary answer untouched, even a very short one', async () => {
      const { runWebSearchDetailed } = await import('../src/web-search.js');
      vi.mocked(runWebSearchDetailed).mockClear();
      const long = await run({ webSearch: { label: 's', search: vi.fn() } }, once('To create ', 'a key, open Keys.'));
      expect(long.text).toBe('To create a key, open Keys.');
      const short = await run({ webSearch: { label: 's', search: vi.fn() } }, once('Yes.'));
      expect(short.text).toBe('Yes.');
      expect(runWebSearchDetailed).not.toHaveBeenCalled();
    });

    it('an answer that merely mentions the marker later is not a miss', async () => {
      const { runWebSearchDetailed } = await import('../src/web-search.js');
      vi.mocked(runWebSearchDetailed).mockClear();
      const { calls } = await run({ webSearch: { label: 's', search: vi.fn() } }, once('The docs say use keys. ', MARK));
      expect(calls()).toBe(1);
      expect(runWebSearchDetailed).not.toHaveBeenCalled();
    });

    it('does not ask for the marker without a search provider', async () => {
      const { buildSystemPrompt } = await import('../src/prompt.js');
      await run({}, once('answer'));
      expect(vi.mocked(buildSystemPrompt).mock.calls[0]![0].missMarker).toBeUndefined();
    });

    it('does not ask for the marker when the turn already searched', async () => {
      const { scoreConfidence } = await import('../src/confidence.js');
      const { buildSystemPrompt } = await import('../src/prompt.js');
      const { streamChat } = await import('../src/client.js');
      vi.mocked(scoreConfidence).mockReturnValue({ level: 'low', score: 0.1 });
      vi.mocked(streamChat).mockImplementation(async () => once('answer'));
      const agent = createSupportAgent({ client: fakeClient, model: 'm', knowledge: fakeIndex, webSearch: { label: 's', search: vi.fn() } });
      for await (const _ of agent.chat({ messages: [{ role: 'user', content: 'q' }] })) { /* drain */ }
      expect(vi.mocked(buildSystemPrompt).mock.calls[0]![0].missMarker).toBeUndefined();
    });

    it('a failed second answer still reports a cost: the first reply was billed', async () => {
      const { streamChat } = await import('../src/client.js');
      const { scoreConfidence } = await import('../src/confidence.js');
      const { runWebSearchDetailed } = await import('../src/web-search.js');
      vi.mocked(scoreConfidence).mockReturnValue({ level: 'high', score: 0.6 });
      vi.mocked(runWebSearchDetailed).mockResolvedValueOnce({ sources: [] });
      let n = 0;
      vi.mocked(streamChat).mockImplementation(async () => {
        if (n++ === 0) return once(MARK);
        throw new Error('upstream down');
      });
      const agent = createSupportAgent({ client: fakeClient, model: 'm', knowledge: fakeIndex, webSearch: { label: 's', search: vi.fn() } });
      const events: any[] = [];
      for await (const ev of agent.chat({ messages: [{ role: 'user', content: 'q' }] })) events.push(ev);
      expect(events.map(e => e.type).slice(-3)).toEqual(['error', 'cost', 'done']);
      // What the failed answer cost is unknown, so the total is; it is never silently nothing.
      expect(events.find(e => e.type === 'cost')).toMatchObject({ costUsd: null, status: 'unpriced', chatCostUsd: null });
    });

    it('a first reply with no price makes the total unpriced, never a falsely exact one', async () => {
      const { runWebSearchDetailed } = await import('../src/web-search.js');
      vi.mocked(runWebSearchDetailed).mockResolvedValueOnce({ sources: [] });
      const unpricedMarker = { cost: undefined as any, chunks: (async function* () { yield MARK; })() };
      const { events } = await run({ webSearch: { label: 's', search: vi.fn() } }, unpricedMarker as any, once('second'));
      expect(events.find(e => e.type === 'cost')).toMatchObject({ costUsd: null, status: 'unpriced' });
    });

    it('a search that throws does not cost the visitor their answer', async () => {
      const { runWebSearchDetailed } = await import('../src/web-search.js');
      vi.mocked(runWebSearchDetailed).mockRejectedValueOnce(new Error('search broke'));
      const { events, text } = await run({ webSearch: { label: 's', search: vi.fn() } }, once(MARK), once('The docs do not cover that.'));
      expect(events.filter(e => e.type === 'tool_call').map(e => e.status)).toEqual(['running', 'error']);
      expect(text).toBe('The docs do not cover that.');
      expect(events.at(-1).type).toBe('done');
      expect(events.some(e => e.type === 'error')).toBe(false);
    });

    it('when the provider gate refuses the search, it answers again without searching', async () => {
      const { runWebSearchDetailed, searchAllowed } = await import('../src/web-search.js');
      vi.mocked(runWebSearchDetailed).mockClear();
      vi.mocked(searchAllowed).mockReturnValue(false);
      const { events, calls, text } = await run({ webSearch: { label: 's', search: vi.fn() } }, once(MARK), once('The docs do not cover that.'));
      vi.mocked(searchAllowed).mockReturnValue(true);
      expect(runWebSearchDetailed).not.toHaveBeenCalled();
      expect(events.some(e => e.type === 'tool_call')).toBe(false);
      expect(calls()).toBe(2);
      expect(text).toBe('The docs do not cover that.');
    });
  });

  it('still reports what the search cost when the answer itself fails', async () => {
    const { streamChat } = await import('../src/client.js');
    const { scoreConfidence } = await import('../src/confidence.js');
    vi.mocked(scoreConfidence).mockReturnValue({ level: 'low', score: 0.1 });
    const { runWebSearchDetailed } = await import('../src/web-search.js');
    vi.mocked(runWebSearchDetailed).mockResolvedValueOnce({ sources: [], cost: { costUsd: 0.03, status: 'exact' } });
    const { callHook } = await import('../src/hooks.js');
    vi.mocked(streamChat).mockRejectedValue(new Error('upstream down'));

    const agent = createSupportAgent({
      client: fakeClient,
      model: 'm',
      knowledge: fakeIndex,
      webSearch: { label: 'B', search: vi.fn(), reportsCost: true },
      hooks: { onCost: vi.fn() },
    });
    const events = [];
    for await (const ev of agent.chat({ messages: [{ role: 'user', content: 'hi' }] })) events.push(ev);

    // The answer's own charge is unknown, so the total is; the search part is not lost.
    expect(events.map(e => e.type).slice(-3)).toEqual(['error', 'cost', 'done']);
    expect(events.find(e => e.type === 'cost')).toMatchObject({ costUsd: null, status: 'unpriced', chatCostUsd: null, searchCostUsd: 0.03 });
    expect(callHook).toHaveBeenCalledWith(expect.anything(), 'onCost', expect.objectContaining({ searchCostUsd: 0.03 }));
  });

  it('the guardrail retry numbers its prompt by the citations already sent', async () => {
    const { streamChat } = await import('../src/client.js');
    const { scoreConfidence } = await import('../src/confidence.js');
    vi.mocked(scoreConfidence).mockReturnValue({ level: 'low', score: 0.1 });
    const { buildCitations, buildSystemPrompt } = await import('../src/prompt.js');
    const sent = [{ title: 'web', url: 'https://w' }, { title: 'doc', url: 'https://d' }];
    vi.mocked(buildCitations).mockReturnValue(sent);

    let calls = 0;
    vi.mocked(streamChat).mockImplementation(async () => {
      calls++;
      if (calls === 1) throw new nRouterGuardrailBlockedError('blocked', {} as any);
      return { cost: { costUsd: null, status: 'unpriced' }, chunks: (async function* () { yield 'ok'; })() };
    });

    const agent = createSupportAgent({ client: fakeClient, model: 'm', knowledge: fakeIndex, webSearch: { label: 'B', search: vi.fn() } });
    for await (const _ of agent.chat({ messages: [{ role: 'user', content: 'hi' }] })) { /* drain */ }

    const retryInput = vi.mocked(buildSystemPrompt).mock.calls.at(-1)![0];
    expect(retryInput.webSources).toBeUndefined();
    expect(retryInput.citations).toEqual(sent);
  });

  it('guardrail retry once', async () => {
    const { streamChat } = await import('../src/client.js');
    const { scoreConfidence } = await import('../src/confidence.js');
    vi.mocked(scoreConfidence).mockReturnValue({ level: 'low', score: 0.1 });
    
    let calls = 0;
    vi.mocked(streamChat).mockImplementation(async (client, opts) => {
       calls++;
       if (calls === 1) throw new nRouterGuardrailBlockedError('blocked', {} as any);
       const chunks = async function*() { yield 'retry_ok'; }();
       return { cost: { costUsd: null, status: 'unpriced' }, chunks };
    });

    const agent = createSupportAgent({ 
      client: fakeClient, 
      model: 'm', 
      knowledge: fakeIndex,
      webSearch: { label: 'B', search: vi.fn() }
    });
    
    const events = [];
    for await (const ev of agent.chat({ messages: [{ role: 'user', content: 'hi' }] })) {
      events.push(ev);
    }
    
    expect(calls).toBe(2);
    expect(events.find(e => e.type === 'token' && e.text === 'retry_ok')).toBeDefined();
    expect(events.map(e => e.type)).toContain('done');
    expect(events.map(e => e.type)).not.toContain('error');
  });

  it('error event never contains the api key', async () => {
    const { streamChat } = await import('../src/client.js');
    vi.mocked(streamChat).mockRejectedValue(new SupportAgentError('upstream_error', 'failed sk-nrouter-secret-key'));

    const agent = createSupportAgent({ 
      apiKey: 'sk-nrouter-secret-key',
      model: 'm', 
      knowledge: fakeIndex 
    });
    
    const events = [];
    for await (const ev of agent.chat({ messages: [{ role: 'user', content: 'hi' }] })) {
      events.push(ev);
    }
    
    const errEvent = events.find(e => e.type === 'error') as any;
    expect(errEvent).toBeDefined();
    expect(errEvent.message).not.toContain('sk-nrouter-secret-key');
    expect(errEvent.message).toContain('[redacted]');
  });

  it('abort → aborted + done', async () => {
    const { streamChat } = await import('../src/client.js');
    vi.mocked(streamChat).mockImplementation(async () => {
       const err = new Error('abort');
       err.name = 'AbortError';
       throw err;
    });

    const agent = createSupportAgent({ client: fakeClient, model: 'm', knowledge: fakeIndex });
    
    const events = [];
    const ac = new AbortController();
    for await (const ev of agent.chat({ messages: [{ role: 'user', content: 'hi' }], signal: ac.signal })) {
      events.push(ev);
    }
    
    expect(events.map(e => e.type)).toEqual(['confidence', 'citations', 'error', 'done']);
    expect(events[2]).toMatchObject({ code: 'aborted' });
  });

  it('DOUBLE BILLED CALL: tools configured → exactly ONE model call (streamChat skipped)', async () => {
    const { runToolPhase } = await import('../src/tools.js');
    vi.mocked(runToolPhase).mockResolvedValue({
      messages: [{ role: 'assistant', content: 'tool answer' }] as any,
      ranTools: false,
      text: 'tool answer',
      cost: { costUsd: 0.1, status: 'exact' }
    });
    const { streamChat } = await import('../src/client.js');
    vi.mocked(streamChat).mockClear();

    const agent = createSupportAgent({ 
      client: fakeClient, 
      model: 'm', 
      knowledge: fakeIndex,
      tools: [{ definition: { type: 'function', function: { name: 't1' } }, execute: vi.fn() }] as any
    });
    
    const events = [];
    for await (const ev of agent.chat({ messages: [{ role: 'user', content: 'hi' }] })) {
      events.push(ev);
    }
    
    expect(streamChat).not.toHaveBeenCalled();
    expect(events.find(e => e.type === 'token' && e.text === 'tool answer')).toBeDefined();
  });

  it('TRUSTED CONTEXT: req body with audiences must NOT unlock chunk; ctx.audiences must', async () => {
    const { retrieve } = await import('../src/retrieval.js');
    vi.mocked(retrieve).mockClear();
    
    const agent = createSupportAgent({ client: fakeClient, model: 'm', knowledge: fakeIndex });
    
    // Pass audiences in untrusted req body
    const reqWithAudiences = { messages: [{ role: 'user', content: 'hi' }], audiences: ['gated'] };
    for await (const ev of agent.chat(reqWithAudiences, {})) {
       // iterate
    }
    
    // The retrieve call should NOT have 'gated' in its audiences options
    expect(retrieve).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.objectContaining({ audiences: undefined, signal: expect.any(AbortSignal) }));
    
    vi.mocked(retrieve).mockClear();
    
    // Pass audiences in trusted ctx
    for await (const ev of agent.chat({ messages: [{ role: 'user', content: 'hi' }] }, { audiences: ['gated'] })) {
       // iterate
    }
    
    // The retrieve call MUST have 'gated' in its audiences options
    expect(retrieve).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.objectContaining({ audiences: ['gated'] }));
  });

  it('chatSSE ends with [DONE]', async () => {
    const agent = createSupportAgent({ client: fakeClient, model: 'm', knowledge: fakeIndex });
    const stream = agent.chatSSE({ messages: [{ role: 'user', content: 'hi' }] });
    const reader = stream.getReader();
    const result = await reader.read();
    expect(new TextDecoder().decode(result.value)).toBe('[DONE]');
  });

  it('MEMORY DUPLICATION: two consecutive turns store holds exactly [user1, assistant1, user2, assistant2]', async () => {
    const { createArrayStore } = await import('@nrouter_ai/sdk');
    const store = createArrayStore();
    
    // We must unmock tools.js and client.js enough so it doesn't crash?
    const { streamChat } = await import('../src/client.js');
    vi.mocked(streamChat).mockImplementation(async (client, opts) => {
      const res = await client.nr.stream(opts);
      return { cost: res.meta.cost as any, chunks: res.chunks as any };
    });
    const agent = createSupportAgent({ 
      client: fakeClient, 
      model: 'm', 
      knowledge: fakeIndex,
      memoryStore: () => store
    });
    
    // Turn 1
    const events1 = [];
    for await (const ev of agent.chat({ messages: [{ role: 'user', content: 'user1' }] }, { sessionId: 'session1' })) {
       events1.push(ev);
    }
    
    // Turn 2
    // A real client would send the full conversation, so messages is [user1, assistant1, user2].
    const events2 = [];
    for await (const ev of agent.chat({ 
       messages: [
         { role: 'user', content: 'user1' }, 
         { role: 'assistant', content: 'token1token2' }, 
         { role: 'user', content: 'user2' }
       ] 
    }, { sessionId: 'session1' })) {
       events2.push(ev);
    }
    console.log(JSON.stringify(events1));
    console.log(JSON.stringify(events2));
    const msgs = await store.load();
    expect(msgs.map(m => m.content)).toEqual(['user1', 'token1token2', 'user2', 'token1token2']);
  });

  it('PII MASKING: masks messages to runToolPhase and passes maskPii to streamChat', async () => {
    const { runToolPhase } = await import('../src/tools.js');
    let capturedToolMessages: any[] = [];
    vi.mocked(runToolPhase).mockImplementation(async (cfg, msgs, cb) => {
      capturedToolMessages = msgs;
      return { messages: msgs, ranTools: false };
    });

    const { streamChat } = await import('../src/client.js');
    let capturedStreamOpts: any = null;
    vi.mocked(streamChat).mockImplementation(async (client, opts) => {
      capturedStreamOpts = opts;
      async function* chunks() { yield 'answer'; }
      return { cost: { costUsd: null, status: 'unpriced' }, chunks: chunks() };
    });

    const agent = createSupportAgent({
      client: fakeClient,
      model: 'm',
      knowledge: fakeIndex,
      maskPii: true
    });

    for await (const _ of agent.chat({
      messages: [{ role: 'user', content: 'Contact me at admin@corp.com or 555-123-4567' }]
    })) {
      // iterate
    }

    // runToolPhase received masked messages
    const userMsgInTool = capturedToolMessages.find(m => m.role === 'user');
    expect(userMsgInTool?.content).toBe('Contact me at [email] or [phone]');

    // streamChat received maskPii: true
    expect(capturedStreamOpts.maskPii).toBe(true);
  });

  it('PII MASKING: masks multi-part array content in tool phase', async () => {
    const { runToolPhase } = await import('../src/tools.js');
    let capturedToolMessages: any[] = [];
    vi.mocked(runToolPhase).mockImplementation(async (cfg, msgs, cb) => {
      capturedToolMessages = msgs;
      return { messages: msgs, ranTools: false };
    });

    const { createArrayStore } = await import('@nrouter_ai/sdk');
    const store = createArrayStore([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'my email is user@domain.com' },
          { type: 'image_url', image_url: { url: 'https://example.com/img.png' } }
        ] as any
      }
    ]);

    const agent = createSupportAgent({
      client: fakeClient,
      model: 'm',
      knowledge: fakeIndex,
      maskPii: true,
      memoryStore: () => store
    });

    for await (const _ of agent.chat({
      messages: [{ role: 'user', content: 'hello' }]
    }, { sessionId: 'sess-1' })) {
      // iterate
    }

    const userMsg = capturedToolMessages.find(m => Array.isArray(m.content));
    expect(userMsg?.content).toEqual([
      { type: 'text', text: 'my email is [email]' },
      { type: 'image_url', image_url: { url: 'https://example.com/img.png' } }
    ]);
  });
});

describe('SupportAgent: model fallback, booking action and suggestions', () => {
  const fakeIndex = { version: 1 as const, embeddingModel: 't', dimensions: 2, createdAt: '2026', chunks: [] };
  const fakeClient = { nr: {}, embeddings: {} } as unknown as nRouter;
  const user = (content: string) => ({ messages: [{ role: 'user', content }] });
  const tool = { definition: { type: 'function', function: { name: 't1' } }, execute: vi.fn() } as any;

  function answer(...tokens: string[]) {
    return {
      cost: { costUsd: 0.01, status: 'exact' as const },
      chunks: (async function* () { for (const t of tokens) yield t; })()
    };
  }

  async function collect(agent: ReturnType<typeof createSupportAgent>, req: unknown): Promise<any[]> {
    const events = [];
    for await (const ev of agent.chat(req)) events.push(ev);
    return events;
  }

  // Earlier tests leave implementations behind; pin every collaborator here.
  beforeEach(async () => {
    vi.clearAllMocks();
    const { retrieve } = await import('../src/retrieval.js');
    vi.mocked(retrieve).mockResolvedValue([]);
    const { scoreConfidence } = await import('../src/confidence.js');
    vi.mocked(scoreConfidence).mockReturnValue({ level: 'high', score: 0.9 });
    const { buildCitations } = await import('../src/prompt.js');
    vi.mocked(buildCitations).mockReturnValue([]);
    const { latestQuestion } = await import('../src/gaps.js');
    vi.mocked(latestQuestion).mockReturnValue('Q');
    const { runToolPhase } = await import('../src/tools.js');
    vi.mocked(runToolPhase).mockImplementation(async (c, m) => ({ messages: m, ranTools: false }));
    const { streamChat } = await import('../src/client.js');
    vi.mocked(streamChat).mockImplementation(async () => answer('ok'));
  });

  it.each([
    ['503', () => classifyError(null, 'unavailable', 503)],
    ['404 model_not_found', () => classifyError('model_not_found', 'no such model', 404)],
    ['429 insufficient_quota', () => classifyError('insufficient_quota', 'quota exceeded', 429)],
  ])('falls back to the next model on %s before any token', async (_name, makeErr) => {
    const { streamChat } = await import('../src/client.js');
    const seen: string[] = [];
    vi.mocked(streamChat).mockImplementation(async (_client, opts) => {
      seen.push(opts.model);
      if (opts.model === 'nrouter/auto') throw makeErr();
      return answer('from-b');
    });

    const agent = createSupportAgent({ client: fakeClient, model: ['nrouter/auto', 'b'], knowledge: fakeIndex });
    const events = await collect(agent, user('hi'));

    expect(seen).toEqual(['nrouter/auto', 'b']);
    expect(events.map(e => e.type)).toEqual(['confidence', 'token', 'cost', 'done']);
    expect(events[1]).toEqual({ type: 'token', text: 'from-b' });
    expect(JSON.stringify(events)).not.toContain('"b"');
  });

  it.each([
    ['401', () => classifyError(null, 'bad key', 401), 'auth_failed'],
    ['403', () => classifyError(null, 'forbidden', 403), 'upstream_error'],
    ['402 credit', () => classifyError(null, 'insufficient credits', 402), 'insufficient_credit'],
    ['402 budget', () => classifyError(null, 'budget exceeded', 402), 'insufficient_credit'],
    ['402 budget_exceeded', () => classifyError('budget_exceeded', 'budget exceeded', 402), 'insufficient_credit'],
    ['402 plan_allowance_exhausted', () => classifyError('plan_allowance_exhausted', 'allowance used', 402), 'insufficient_credit'],
    ['402 plan_required', () => classifyError('plan_required', 'plan paused', 402), 'insufficient_credit'],
    ['402 byok_plan_required', () => classifyError('byok_plan_required', 'byok plan required', 402), 'insufficient_credit'],
    ['409 byok_credential_unavailable', () => classifyError('byok_credential_unavailable', 'byok key unavailable', 409), 'auth_failed'],
    ['429', () => classifyError(null, 'slow down', 429), 'rate_limited'],
    ['429 rate_limit_exceeded', () => classifyError('rate_limit_exceeded', 'window used', 429), 'rate_limited'],
    ['400 cost_band_unsatisfiable', () => classifyError('cost_band_unsatisfiable', 'no model in band', 400), 'invalid_request'],
    ['400 fallback_not_allowed', () => classifyError('fallback_not_allowed', 'bad fallback', 400), 'invalid_request'],
    ['400 image_input_unsupported', () => classifyError('image_input_unsupported', 'no vision model', 400), 'invalid_request'],
    ['guardrail block', () => classifyError(null, 'request blocked by a guardrail', 400), 'guardrail_blocked'],
    ['abort', () => Object.assign(new Error('aborted'), { name: 'AbortError' }), 'aborted'],
    ['402 insufficient_promo_credit', () => classifyError('insufficient_promo_credit', 'no promo credit', 402), 'insufficient_credit'],
    ['402 insufficient_hack_credit', () => classifyError('insufficient_hack_credit', 'no hack credit', 402), 'insufficient_credit'],
    ['429 pot_spend_limit_exceeded', () => classifyError('pot_spend_limit_exceeded', 'daily window used', 429), 'rate_limited'],
    ['400 pot_route_feature_unsupported', () => classifyError('pot_route_feature_unsupported', 'unsupported feature', 400), 'upstream_error'],
    ['403 model_denied_by_org', () => classifyError('model_denied_by_org', 'denied', 403), 'model_denied'],
    ['403 model_denied_by_team', () => classifyError('model_denied_by_team', 'denied', 403), 'model_denied'],
    ['403 model_denied_by_key', () => classifyError('model_denied_by_key', 'denied', 403), 'model_denied'],
  ])('never falls back on %s', async (_name, makeErr, code) => {
    const { streamChat } = await import('../src/client.js');
    vi.mocked(streamChat).mockImplementation(async () => { throw makeErr(); });

    const agent = createSupportAgent({ client: fakeClient, model: ['nrouter/auto', 'b'], knowledge: fakeIndex });
    const events = await collect(agent, user('hi'));

    expect(streamChat).toHaveBeenCalledTimes(1);
    expect(events.map(e => e.type)).toEqual(['confidence', 'error', 'done']);
    expect(events[1].code).toBe(code);
  });

  it('forwards nrouter/auto actualModel and routingChain to the onCost hook', async () => {
    const { streamChat } = await import('../src/client.js');
    const { callHook } = await import('../src/hooks.js');
    vi.mocked(streamChat).mockResolvedValueOnce({
      cost: {
        costUsd: 0.004,
        status: 'exact',
        requestId: 'req_auto_1',
        actualModel: 'google/gemini-2.5-flash',
        routingChain: 'direct',
      },
      chunks: (async function* () { yield 'ok'; })(),
    });
    const onCost = vi.fn();
    const agent = createSupportAgent({
      client: fakeClient,
      model: 'nrouter/auto',
      knowledge: fakeIndex,
      hooks: { onCost },
    });

    await collect(agent, user('hi'));

    expect(callHook).toHaveBeenCalledWith(
      expect.objectContaining({ onCost }),
      'onCost',
      expect.objectContaining({
        costUsd: 0.004,
        status: 'exact',
        requestId: 'req_auto_1',
        actualModel: 'google/gemini-2.5-flash',
        routingChain: 'direct',
      }),
    );
  });

  it('puts the nrouter/auto served model and routing chain on the streamed cost event', async () => {
    const { streamChat } = await import('../src/client.js');
    vi.mocked(streamChat).mockResolvedValueOnce({
      cost: {
        costUsd: null,
        status: 'unpriced',
        requestId: 'req_auto_2',
        actualModel: 'openai/gpt-4o-mini',
        routingChain: 'fallback:1',
      },
      chunks: (async function* () { yield 'ok'; })(),
    });
    const agent = createSupportAgent({ client: fakeClient, model: 'nrouter/auto', knowledge: fakeIndex });

    const events = await collect(agent, user('hi'));
    const cost = events.find(e => e.type === 'cost');

    expect(cost).toMatchObject({
      type: 'cost',
      costUsd: null,
      status: 'unpriced',
      requestId: 'req_auto_2',
      actualModel: 'openai/gpt-4o-mini',
      routingChain: 'fallback:1',
    });
  });

  it('never falls back once a token has been emitted', async () => {
    const { streamChat } = await import('../src/client.js');
    vi.mocked(streamChat).mockImplementation(async () => ({
      cost: { costUsd: null, status: 'unpriced' as const },
      chunks: (async function* () {
        yield 'partial';
        throw classifyError(null, 'unavailable', 503);
      })()
    }));

    const agent = createSupportAgent({ client: fakeClient, model: ['a', 'b'], knowledge: fakeIndex });
    const events = await collect(agent, user('hi'));

    expect(streamChat).toHaveBeenCalledTimes(1);
    expect(events.map(e => e.type)).toEqual(['confidence', 'token', 'error', 'done']);
  });

  it('never falls back once a host tool has run', async () => {
    const { runToolPhase } = await import('../src/tools.js');
    vi.mocked(runToolPhase).mockImplementation(async (_c, _m, emit) => {
      emit({ tool: 't1', title: 't1', status: 'running' });
      throw classifyError(null, 'unavailable', 503);
    });

    const agent = createSupportAgent({ client: fakeClient, model: ['a', 'b'], knowledge: fakeIndex, tools: [tool] });
    const events = await collect(agent, user('hi'));

    expect(runToolPhase).toHaveBeenCalledTimes(1);
    expect(events.map(e => e.type)).toEqual(['confidence', 'error', 'done']);
  });

  it('runs the tool phase on the fallback model when the primary is refused before any tool ran', async () => {
    const { runToolPhase } = await import('../src/tools.js');
    const seen: unknown[] = [];
    vi.mocked(runToolPhase).mockImplementation(async (_c, m, _emit, _signal, model) => {
      seen.push(model);
      if (model === 'a') throw classifyError(null, 'unavailable', 503);
      return { messages: m, ranTools: false, text: 'tool answer', cost: { costUsd: 0.1, status: 'exact' } };
    });

    const agent = createSupportAgent({ client: fakeClient, model: ['a', 'b'], knowledge: fakeIndex, tools: [tool] });
    const events = await collect(agent, user('hi'));

    expect(seen).toEqual(['a', 'b']);
    expect(events.map(e => e.type)).toEqual(['confidence', 'token', 'cost', 'done']);
  });

  it('is bounded by the model list', async () => {
    const { streamChat } = await import('../src/client.js');
    const seen: string[] = [];
    vi.mocked(streamChat).mockImplementation(async (_client, opts) => {
      seen.push(opts.model);
      throw classifyError(null, 'unavailable', 503);
    });

    const agent = createSupportAgent({ client: fakeClient, model: ['a', 'b', 'c'], knowledge: fakeIndex });
    const events = await collect(agent, user('hi'));

    expect(seen).toEqual(['a', 'b', 'c']);
    expect(events.map(e => e.type)).toEqual(['confidence', 'error', 'done']);
    expect(events[1].code).toBe('upstream_error');
  });

  it('a single model never retries', async () => {
    const { streamChat } = await import('../src/client.js');
    vi.mocked(streamChat).mockImplementation(async () => { throw classifyError(null, 'unavailable', 503); });

    const agent = createSupportAgent({ client: fakeClient, model: 'a', knowledge: fakeIndex });
    await collect(agent, user('hi'));

    expect(streamChat).toHaveBeenCalledTimes(1);
  });

  it('the guardrail retry stays on the model already fallen back to', async () => {
    const { streamChat } = await import('../src/client.js');
    const { scoreConfidence } = await import('../src/confidence.js');
    vi.mocked(scoreConfidence).mockReturnValue({ level: 'low', score: 0.1 });
    const seen: string[] = [];
    vi.mocked(streamChat).mockImplementation(async (_client, opts) => {
      seen.push(opts.model);
      if (seen.length === 1) throw classifyError(null, 'unavailable', 503);
      if (seen.length === 2) throw new nRouterGuardrailBlockedError('blocked', {} as any);
      return answer('retry_ok');
    });

    const agent = createSupportAgent({
      client: fakeClient, model: ['a', 'b'], knowledge: fakeIndex,
      webSearch: { label: 'B', search: vi.fn() }
    });
    const events = await collect(agent, user('hi'));

    expect(seen).toEqual(['a', 'b', 'b']);
    expect(events.find(e => e.type === 'token')).toEqual({ type: 'token', text: 'retry_ok' });
    expect(events.map(e => e.type)).not.toContain('error');
  });

  it('the guardrail retry does not replay an answer that already started streaming', async () => {
    const { streamChat } = await import('../src/client.js');
    const { scoreConfidence } = await import('../src/confidence.js');
    vi.mocked(scoreConfidence).mockReturnValue({ level: 'low', score: 0.1 });
    vi.mocked(streamChat).mockImplementation(async () => ({
      cost: { costUsd: null, status: 'unpriced' as const },
      chunks: (async function* () {
        yield 'partial';
        throw new nRouterGuardrailBlockedError('blocked', {} as any);
      })()
    }));

    const agent = createSupportAgent({
      client: fakeClient, model: 'a', knowledge: fakeIndex,
      webSearch: { label: 'B', search: vi.fn() }
    });
    const events = await collect(agent, user('hi'));

    expect(streamChat).toHaveBeenCalledTimes(1);
    expect(events.filter(e => e.type === 'token')).toHaveLength(1);
    expect(events.slice(-2).map(e => e.type)).toEqual(['error', 'done']);
    expect(events.at(-2).code).toBe('guardrail_blocked');
  });

  it('the guardrail retry does not run a host tool a second time', async () => {
    const { runToolPhase } = await import('../src/tools.js');
    const { scoreConfidence } = await import('../src/confidence.js');
    vi.mocked(scoreConfidence).mockReturnValue({ level: 'low', score: 0.1 });
    vi.mocked(runToolPhase).mockImplementation(async (_c, _m, emit) => {
      emit({ tool: 't1', title: 'T1', status: 'done' });
      throw new nRouterGuardrailBlockedError('blocked', {} as any);
    });

    const agent = createSupportAgent({
      client: fakeClient, model: 'a', knowledge: fakeIndex, tools: [tool],
      webSearch: { label: 'B', search: vi.fn() }
    });
    const events = await collect(agent, user('hi'));

    expect(runToolPhase).toHaveBeenCalledTimes(1);
    expect(events.slice(-2).map(e => e.type)).toEqual(['error', 'done']);
    expect(events.at(-2).code).toBe('guardrail_blocked');
  });

  const chunks = [
    { id: '1', title: 'Routing', url: 'https://example.com/routing', content: 'c', similarity: 0.9 },
    { id: '2', title: 'Pricing', url: 'https://example.com/pricing', content: 'c', similarity: 0.8 },
    { id: '3', title: 'API keys', url: 'https://example.com/keys', content: 'c', similarity: 0.7 },
  ];
  const booking = { url: 'https://example.com/book' };

  it('emits suggestions then the booking action after the tokens and before cost', async () => {
    const { retrieve } = await import('../src/retrieval.js');
    vi.mocked(retrieve).mockResolvedValue(chunks);
    const { latestQuestion } = await import('../src/gaps.js');
    vi.mocked(latestQuestion).mockReturnValue('Can I book a demo?');

    const agent = createSupportAgent({ client: fakeClient, model: 'a', knowledge: fakeIndex, booking, suggestions: true });
    const events = await collect(agent, user('Can I book a demo?'));

    expect(events.map(e => e.type)).toEqual(['confidence', 'token', 'suggestions', 'action', 'cost', 'done']);
    expect(events[2]).toEqual({ type: 'suggestions', questions: ['Tell me about Pricing', 'Tell me about API keys'] });
    expect(events[3]).toEqual({ type: 'action', action: 'book_meeting', url: 'https://example.com/book', label: 'Book a meeting' });
  });

  it('makes no extra model call for either event', async () => {
    const { retrieve } = await import('../src/retrieval.js');
    vi.mocked(retrieve).mockResolvedValue(chunks);
    const { latestQuestion } = await import('../src/gaps.js');
    vi.mocked(latestQuestion).mockReturnValue('contact sales');
    const { streamChat } = await import('../src/client.js');
    const { runToolPhase } = await import('../src/tools.js');

    const agent = createSupportAgent({ client: fakeClient, model: 'a', knowledge: fakeIndex, booking, suggestions: true });
    await collect(agent, user('contact sales'));

    expect(streamChat).toHaveBeenCalledTimes(1);
    expect(runToolPhase).toHaveBeenCalledTimes(1);
  });

  it('offers booking on low confidence even without booking intent', async () => {
    const { scoreConfidence } = await import('../src/confidence.js');
    vi.mocked(scoreConfidence).mockReturnValue({ level: 'low', score: 0.1 });

    const agent = createSupportAgent({ client: fakeClient, model: 'a', knowledge: fakeIndex, booking: { ...booking, label: 'Talk to us' } });
    const events = await collect(agent, user('something obscure'));

    expect(events.find(e => e.type === 'action')).toEqual({
      type: 'action', action: 'book_meeting', url: 'https://example.com/book', label: 'Talk to us'
    });
  });

  it('does not offer booking without intent at medium or high confidence', async () => {
    const { latestQuestion } = await import('../src/gaps.js');
    vi.mocked(latestQuestion).mockReturnValue('is the demo key rate limited?');
    const { scoreConfidence } = await import('../src/confidence.js');
    const agent = createSupportAgent({ client: fakeClient, model: 'a', knowledge: fakeIndex, booking });

    for (const level of ['high', 'medium'] as const) {
      vi.mocked(scoreConfidence).mockReturnValue({ level, score: 0.5 });
      const events = await collect(agent, user('is the demo key rate limited?'));
      expect(events.map(e => e.type)).not.toContain('action');
    }
  });

  it('emits neither event when not configured', async () => {
    const { retrieve } = await import('../src/retrieval.js');
    vi.mocked(retrieve).mockResolvedValue(chunks);
    const { latestQuestion } = await import('../src/gaps.js');
    vi.mocked(latestQuestion).mockReturnValue('book a demo');

    const agent = createSupportAgent({ client: fakeClient, model: 'a', knowledge: fakeIndex });
    const events = await collect(agent, user('book a demo'));

    expect(events.map(e => e.type)).toEqual(['confidence', 'token', 'cost', 'done']);
  });

  it('omits suggestions when there is no related topic', async () => {
    const { retrieve } = await import('../src/retrieval.js');
    vi.mocked(retrieve).mockResolvedValue(chunks.slice(0, 1));

    const agent = createSupportAgent({ client: fakeClient, model: 'a', knowledge: fakeIndex, suggestions: true });
    const events = await collect(agent, user('hi'));

    expect(events.map(e => e.type)).not.toContain('suggestions');
  });

  it('caps suggestions at the configured max', async () => {
    const { retrieve } = await import('../src/retrieval.js');
    vi.mocked(retrieve).mockResolvedValue(chunks);

    const agent = createSupportAgent({ client: fakeClient, model: 'a', knowledge: fakeIndex, suggestions: { max: 1 } });
    const events = await collect(agent, user('hi'));

    expect(events.find(e => e.type === 'suggestions')).toEqual({ type: 'suggestions', questions: ['Tell me about Pricing'] });
  });

  it('masks personal data in suggestions unless masking is turned off', async () => {
    const { retrieve } = await import('../src/retrieval.js');
    vi.mocked(retrieve).mockResolvedValue([
      chunks[0]!,
      { id: '9', title: 'Escalations to jane@example.com', url: 'https://example.com/e', content: 'c', similarity: 0.5 },
    ]);

    const masked = createSupportAgent({ client: fakeClient, model: 'a', knowledge: fakeIndex, suggestions: true });
    const maskedEvents = await collect(masked, user('hi'));
    expect(maskedEvents.find(e => e.type === 'suggestions')).toEqual({
      type: 'suggestions', questions: ['Tell me about Escalations to [email]']
    });

    const raw = createSupportAgent({ client: fakeClient, model: 'a', knowledge: fakeIndex, suggestions: true, maskPii: false });
    const rawEvents = await collect(raw, user('hi'));
    expect(rawEvents.find(e => e.type === 'suggestions')).toEqual({
      type: 'suggestions', questions: ['Tell me about Escalations to jane@example.com']
    });
  });

  it('emits neither event on an errored response', async () => {
    const { retrieve } = await import('../src/retrieval.js');
    vi.mocked(retrieve).mockResolvedValue(chunks);
    const { latestQuestion } = await import('../src/gaps.js');
    vi.mocked(latestQuestion).mockReturnValue('book a demo');
    const { scoreConfidence } = await import('../src/confidence.js');
    vi.mocked(scoreConfidence).mockReturnValue({ level: 'low', score: 0.1 });
    const { streamChat } = await import('../src/client.js');
    vi.mocked(streamChat).mockImplementation(async () => { throw classifyError(null, 'slow down', 429); });

    const agent = createSupportAgent({ client: fakeClient, model: 'a', knowledge: fakeIndex, booking, suggestions: true });
    const events = await collect(agent, user('book a demo'));

    expect(events.map(e => e.type)).toEqual(['confidence', 'error', 'done']);
  });

  it('puts the request id and the Retry-After wait of a refusal on the error event', async () => {
    const { streamChat } = await import('../src/client.js');
    vi.mocked(streamChat).mockImplementation(async () => {
      throw classifyError('rate_limit_exceeded', 'slow down', 429, { requestId: 'req_abc', retryAfter: 12 });
    });

    const agent = createSupportAgent({ client: fakeClient, model: 'a', knowledge: fakeIndex });
    const events = await collect(agent, user('hi'));

    expect(events.find(e => e.type === 'error')).toEqual({
      type: 'error', code: 'rate_limited', message: 'slow down', requestId: 'req_abc', retryAfter: 12,
    });
  });

  it('adds neither field when the refusal carries none', async () => {
    const { streamChat } = await import('../src/client.js');
    vi.mocked(streamChat).mockImplementation(async () => { throw classifyError(null, 'slow down', 429); });

    const agent = createSupportAgent({ client: fakeClient, model: 'a', knowledge: fakeIndex });
    const events = await collect(agent, user('hi'));

    expect(events.find(e => e.type === 'error')).toEqual({ type: 'error', code: 'rate_limited', message: 'slow down' });
  });

  describe('response cache in agent', () => {
    it('serves repeated requests from cache without calling the model again and omits cost', async () => {
      const { retrieve } = await import('../src/retrieval.js');
      const { streamChat } = await import('../src/client.js');
      vi.mocked(retrieve).mockResolvedValue(chunks);
      const agent = createSupportAgent({ client: fakeClient, model: 'a', knowledge: fakeIndex });

      const firstEvents = await collect(agent, user('What is pricing?'));
      expect(streamChat).toHaveBeenCalledTimes(1);
      expect(firstEvents.some(e => e.type === 'cost')).toBe(true);
      expect(firstEvents.filter(e => e.type === 'token').map(e => (e as any).text)).toEqual(['ok']);

      const secondEvents = await collect(agent, user('What is pricing?'));
      // Model stream is not called a second time
      expect(streamChat).toHaveBeenCalledTimes(1);
      // Cost is omitted on cache hit
      expect(secondEvents.some(e => e.type === 'cost')).toBe(false);
      // Tokens and done are preserved
      expect(secondEvents.filter(e => e.type === 'token').map(e => (e as any).text)).toEqual(['ok']);
      expect(secondEvents.some(e => e.type === 'done')).toBe(true);
    });

    it('can be disabled with responseCache: false', async () => {
      const { retrieve } = await import('../src/retrieval.js');
      const { streamChat } = await import('../src/client.js');
      vi.mocked(retrieve).mockResolvedValue(chunks);
      const agent = createSupportAgent({ client: fakeClient, model: 'a', knowledge: fakeIndex, responseCache: false });

      await collect(agent, user('What is pricing?'));
      expect(streamChat).toHaveBeenCalledTimes(1);

      await collect(agent, user('What is pricing?'));
      expect(streamChat).toHaveBeenCalledTimes(2);
    });

    it('validates chat request BEFORE computing responseCacheKey (handles circular/invalid payloads cleanly)', async () => {
      const agent = createSupportAgent({ client: fakeClient, model: 'a', knowledge: fakeIndex });
      const circular: any = { messages: [] };
      circular.self = circular;

      const events = await collect(agent, circular);
      expect(events.map(e => e.type)).toEqual(['error', 'done']);
      expect(events[0].code).toBe('invalid_request');
    });
  });

  describe('Queue #21 reliability, PII, SSE order, and playbook contracts', () => {
    it('enforces per-turn AbortController budget and emits aborted + done on timeout', async () => {
      const { streamChat } = await import('../src/client.js');
      vi.mocked(streamChat).mockImplementation(async (_c, opts) => {
        return new Promise((_resolve, reject) => {
          opts.signal?.addEventListener('abort', () => {
            const err = new Error('Turn timed out');
            err.name = 'AbortError';
            reject(err);
          });
        });
      });

      const agent = createSupportAgent({ client: fakeClient, model: 'a', knowledge: fakeIndex, turnTimeoutMs: 100 });
      const events = await collect(agent, user('hang forever'));
      expect(events.find(e => e.type === 'error')).toMatchObject({ code: 'aborted' });
      expect(events.at(-1)).toEqual({ type: 'done' });
    });

    it('emits booking/handoff action on matchesHumanIntent even at high doc confidence', async () => {
      const { latestQuestion } = await import('../src/gaps.js');
      vi.mocked(latestQuestion).mockReturnValue('please escalate to a human agent');
      const { scoreConfidence } = await import('../src/confidence.js');
      vi.mocked(scoreConfidence).mockReturnValue({ level: 'high', score: 0.9 });

      const agent = createSupportAgent({ client: fakeClient, model: 'a', knowledge: fakeIndex, booking });
      const events = await collect(agent, user('please escalate to a human agent'));
      expect(events.find(e => e.type === 'action')).toEqual({
        type: 'action',
        action: 'book_meeting',
        url: 'https://example.com/book',
        label: 'Book a meeting',
      });
    });

    it('emits tool_call error status when runWebSearchDetailed reports a failure via onError', async () => {
      const { scoreConfidence } = await import('../src/confidence.js');
      vi.mocked(scoreConfidence).mockReturnValue({ level: 'low', score: 0.1 });
      const { runWebSearchDetailed } = await import('../src/web-search.js');
      vi.mocked(runWebSearchDetailed).mockImplementationOnce(async (_p, _q, opts) => {
        opts?.onError?.(new Error('timeout'));
        return { sources: [], cost: 'unknown' };
      });

      const agent = createSupportAgent({
        client: fakeClient,
        model: 'a',
        knowledge: fakeIndex,
        webSearch: { label: 'Docs', search: vi.fn(), reportsCost: true },
      });
      const events = await collect(agent, user('obscure topic'));
      expect(events.filter(e => e.type === 'tool_call').map(e => e.status)).toEqual(['running', 'error']);
    });

    it('preserves strict SSE order (tool_call -> confidence -> citations -> token) when [[NOT_IN_DOCS]] triggers late search', async () => {
      const { streamChat } = await import('../src/client.js');
      const { scoreConfidence } = await import('../src/confidence.js');
      const { buildCitations } = await import('../src/prompt.js');
      const { runWebSearchDetailed } = await import('../src/web-search.js');

      vi.mocked(scoreConfidence).mockReturnValue({ level: 'high', score: 0.8 });
      vi.mocked(buildCitations).mockImplementation((_chunks, webSources) =>
        webSources?.length
          ? [{ title: 'Web Hit', url: 'https://nrouter.ai/news' }, { title: 'Doc', url: 'https://nrouter.ai/docs' }]
          : [{ title: 'Doc', url: 'https://nrouter.ai/docs' }],
      );
      vi.mocked(runWebSearchDetailed).mockResolvedValueOnce({
        sources: [{ title: 'Web Hit', url: 'https://nrouter.ai/news', snippet: 'answer' }],
      });

      let calls = 0;
      vi.mocked(streamChat).mockImplementation(async () => {
        calls++;
        return calls === 1 ? answer('[[NOT_IN_DOCS]]') : answer('Found via web.');
      });

      const agent = createSupportAgent({
        client: fakeClient,
        model: 'a',
        knowledge: fakeIndex,
        webSearch: { label: 'nrouter.ai', search: vi.fn() },
      });
      const events = await collect(agent, user('latest release?'));

      expect(events.map(e => e.type)).toEqual([
        'tool_call',
        'tool_call',
        'confidence',
        'citations',
        'token',
        'cost',
        'done',
      ]);
      expect(events.filter(e => e.type === 'confidence')).toEqual([
        { type: 'confidence', level: 'high', score: 0.8, webSearched: true },
      ]);
      expect(events.filter(e => e.type === 'citations')).toHaveLength(1);
    });

    it('masks PII/secrets before storing in memoryStore and before passing to onEscalation/onGap hooks', async () => {
      const { createArrayStore } = await import('@nrouter_ai/sdk');
      const { latestQuestion } = await import('../src/gaps.js');
      const { scoreConfidence } = await import('../src/confidence.js');
      const { callHook } = await import('../src/hooks.js');

      const rawQuestion = 'Help alice@example.com or office/555-123-4567';
      vi.mocked(latestQuestion).mockReturnValue(rawQuestion);
      vi.mocked(scoreConfidence).mockReturnValue({ level: 'low', score: 0.1 });

      const store = createArrayStore();
      const onEscalation = vi.fn();
      const onGap = vi.fn();
      const agent = createSupportAgent({
        client: fakeClient,
        model: 'a',
        knowledge: fakeIndex,
        memoryStore: () => store,
        hooks: { onEscalation, onGap },
        responseCache: false,
      });

      for await (const _ of agent.chat(user(rawQuestion), { sessionId: 's-mask' })) { /* drain */ }

      const stored = await store.load();
      expect(stored[0]?.content).toBe('Help [email] or office/[phone]');
      expect(callHook).toHaveBeenCalledWith(
        expect.anything(),
        'onEscalation',
        expect.objectContaining({ question: 'Help [email] or office/[phone]' }),
      );
      expect(callHook).toHaveBeenCalledWith(
        expect.anything(),
        'onGap',
        expect.objectContaining({ question: 'Help [email] or office/[phone]' }),
      );
    });

    it('uses 0% platform fee and org-scoped URLs in PLAYBOOK and supports injectable curatedAnswers', async () => {
      const { PLAYBOOK } = await import('../src/agent.js');
      expect(PLAYBOOK.billing.route).toBe('https://app.nrouter.ai/{org}/billing');
      expect(PLAYBOOK.billing.template).toContain('0% platform fee');
      expect(PLAYBOOK.api_keys.route).toBe('https://app.nrouter.ai/{org}/keys');
      expect(PLAYBOOK.virtual_keys.route).toBe('https://app.nrouter.ai/{org}/keys');

      const { latestQuestion } = await import('../src/gaps.js');
      vi.mocked(latestQuestion).mockReturnValueOnce('How do I brew coffee?');
      const agent = createSupportAgent({
        client: fakeClient,
        model: 'a',
        knowledge: fakeIndex,
        curatedAnswers: [
          {
            question: 'How do I brew coffee?',
            match: /\bbrew coffee\b/,
            answer: 'Use fresh beans and 93C water.',
            source: { title: 'Coffee Guide', url: 'https://example.com/coffee' },
          },
        ],
        responseCache: false,
      });
      const events = await collect(agent, user('How do I brew coffee?'));
      expect(events.find(e => e.type === 'token')).toEqual({ type: 'token', text: 'Use fresh beans and 93C water.' });
    });
  });
});



