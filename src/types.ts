// Shared contracts for @nrouter_ai/support-agent.
//
// Every module implements against these types. Changing a shape here changes
// every module that uses it, so it is changed deliberately, never in passing.

import type { AgentTool, MemoryStore, nRouter } from '@nrouter_ai/sdk';

// ---------------------------------------------------------------------------
// Knowledge
// ---------------------------------------------------------------------------

/** A source document before chunking. */
export interface SourceDoc {
  title: string;
  url: string;
  content: string;
  /** Optional entitlement tags; a chunk with none is visible to every audience. */
  audiences?: string[];
}

export type KnowledgeStrategy = 'rag' | 'cag';

export interface TurnMetrics {
  strategy: KnowledgeStrategy;
  /** True when the turn was replayed from the response cache. */
  cacheHit: boolean;
  /** True when a built-in reviewed FAQ answer served the turn (no retrieval or model call). */
  faqHit?: boolean;
  knowledgeMs: number;
  answerMs: number;
  totalMs: number;
  contextChars: number;
}

/** One embedded chunk of a source document. */
export interface KnowledgeChunk {
  /** Stable id: derived from url + chunk position, identical across rebuilds. */
  id: string;
  title: string;
  url: string;
  content: string;
  audiences?: string[];
  embedding: number[];
}

/** The versioned, serialisable knowledge index. */
export interface KnowledgeIndex {
  version: 1;
  embeddingModel: string;
  dimensions: number;
  /** ISO-8601 timestamp of the build. */
  createdAt: string;
  chunks: KnowledgeChunk[];
}

/** A search hit. The embedding is never returned to callers. */
export interface ScoredChunk {
  id: string;
  title: string;
  url: string;
  content: string;
  audiences?: string[];
  /** Cosine similarity in [-1, 1]. */
  similarity: number;
}

export interface SearchOptions {
  topK: number;
  /** Organization boundary supplied by the authenticated host; stores may require it. */
  tenantId?: string;
  /** When set, only chunks with no audiences or an overlapping audience match. */
  audiences?: string[];
}

/** Where retrieval reads from. The package ships an in-memory implementation only. */
export interface KnowledgeStore {
  /** The embedding model and dimensions the store was built with. */
  readonly embeddingModel: string;
  readonly dimensions: number;
  search(queryEmbedding: number[], opts: SearchOptions): Promise<ScoredChunk[]>;
}

/** Loads account facts from a host-owned authenticated data source for this turn. */
export interface UserDataProvider {
  load(input: {
    tenantId: string;
    userId: string;
    sessionId?: string;
    question: string;
    signal?: AbortSignal;
  }): Promise<string | null | undefined>;
}

export interface BuildIndexOptions {
  docs: SourceDoc[];
  /** Embeddings are created through this client. */
  client: nRouter;
  embeddingModel?: string;
  dimensions?: number;
  /** Texts per embeddings request. */
  batchSize?: number;
  /** Most text, in characters, sent in one embedding request (default 16000). A single larger chunk still goes alone. */
  maxBatchChars?: number;
  signal?: AbortSignal;
  /** Mask emails and phone numbers before text leaves the process (default true). */
  maskPii?: boolean;
  /**
   * When the gateway refuses a document's text under a guardrail: false (default)
   * fails the build naming every refused document; true leaves every chunk of a
   * refused document out and reports each document through `onSkip`; 'chunk'
   * leaves out only the refused chunks, keeps the rest of their document, and
   * reports each refused chunk (with its `chunkId`) through `onSkip`.
   */
  skipBlocked?: boolean | 'chunk';
  onSkip?(doc: { title: string; url: string; reason: string; chunkId?: string }): void;
  /** Reuse vectors for unchanged chunks from a prior build. */
  previousIndex?: KnowledgeIndex;
}

// ---------------------------------------------------------------------------
// Web search (optional tool)
// ---------------------------------------------------------------------------

export interface WebSource {
  title: string;
  url: string;
  snippet: string;
}

/** A host-supplied search backend. The package ships none that needs its own key. */
export interface WebSearchProvider {
  /** Short label shown in the "Searched …" step, e.g. a domain. Never a secret. */
  readonly label: string;
  /**
   * How long one search may take, in milliseconds (1000 to 60000, default
   * 8000). A search that runs out of time contributes no sources; the answer
   * still streams.
   */
  readonly timeoutMs?: number;
  /**
   * True when every search this provider completes comes back with its cost.
   * A search by such a provider that fails or runs out of time after it was
   * sent may still have been charged, so the turn's total becomes unpriced
   * rather than silently leaving the search out.
   */
  readonly reportsCost?: boolean;
  /**
   * Asked before every search. Return false to skip it: nothing is sent,
   * nothing is charged, and the visitor is not told a search ran. A gate that
   * throws counts as false.
   */
  shouldSearch?(query: string): boolean;
  search(query: string, opts: { maxResults: number; signal?: AbortSignal }): Promise<WebSource[] | WebSearchResult>;
}

/** Sources plus what the search itself cost, for a provider that knows. */
export interface WebSearchResult {
  sources: WebSource[];
  cost?: CostEvent;
}

// ---------------------------------------------------------------------------
// Hooks — the host persists; the package stores nothing
// ---------------------------------------------------------------------------

export type ConfidenceLevel = 'high' | 'medium' | 'low';

export interface GapEvent {
  question: string;
  /** Lower-cased, whitespace-collapsed, punctuation-stripped question for grouping. */
  normalized: string;
  confidence: ConfidenceLevel;
  webSearched: boolean;
  sessionId?: string;
}

export type Rating = 'up' | 'down';

export interface FeedbackInput {
  sessionId: string;
  messageId: string;
  rating: Rating;
  question?: string;
  confidence?: ConfidenceLevel;
  webSearched?: boolean;
  reason?: string;
}

export interface CostEvent {
  /** USD when the gateway priced the call; null when unpriced. Never 0 for "unknown". */
  costUsd: number | null;
  status: 'exact' | 'unpriced';
  requestId?: string;
  /**
   * Present only on a turn whose web search has a cost to account for; then
   * `costUsd` covers the answer and the search together (not the question's
   * embedding call). Each part is USD, or null when that part is unknown.
   */
  chatCostUsd?: number | null;
  searchCostUsd?: number | null;
  /** The model that actually served the request (from gateway x-nr-model via SDK meta.model). */
  actualModel?: string | null;
  /** Which chain entry answered (from x-nr-routing header), e.g. direct, fallback:1. */
  routingChain?: string | null;
}

export interface ToolCallEvent {
  tool: string;
  title: string;
  status: 'running' | 'done' | 'error';
}

export interface EscalationEvent {
  question: string;
  confidence: ConfidenceLevel;
  webSearched: boolean;
  sessionId?: string;
  reason: 'low_confidence' | 'human_requested' | 'unresolved';
}

export interface SupportAgentHooks {
  onGap?(gap: GapEvent): void | Promise<void>;
  onFeedback?(fb: FeedbackInput): void | Promise<void>;
  onCost?(cost: CostEvent): void | Promise<void>;
  onToolCall?(ev: ToolCallEvent): void | Promise<void>;
  onEscalation?(ev: EscalationEvent): void | Promise<void>;
  onTurnMetrics?(metrics: TurnMetrics): void | Promise<void>;
  /** Receives errors from other hooks and non-fatal internal failures. Must not throw. */
  onError?(err: SafeError): void;
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/** A redacted error safe to show a user or log. Never contains the API key. */
export interface SafeError {
  code: SupportAgentErrorCode;
  message: string;
  /**
   * The gateway's `x-nr-request-id` for the refused call, when it sent one: the
   * one join key between the error a visitor sees and the request record behind
   * it, so show it wherever the error is shown.
   */
  requestId?: string;
  /** Seconds the gateway asked the caller to wait before retrying (Retry-After), when it sent a positive one. */
  retryAfter?: number;
}

export type SupportAgentErrorCode =
  | 'invalid_config'
  | 'invalid_request'
  | 'invalid_index'
  | 'auth_failed'
  | 'insufficient_credit'
  | 'rate_limited'
  | 'guardrail_blocked'
  /** HTTP 403 `model_denied_by_org` / `_team` / `_key`: the model is on an organization, team or key deny list. */
  | 'model_denied'
  | 'upstream_error'
  | 'aborted'
  | 'internal_error';

// ---------------------------------------------------------------------------
// Config and requests
// ---------------------------------------------------------------------------

export interface PayloadLimits {
  /** Max messages per request (default 12). */
  maxMessages: number;
  /** Max characters per message (default 2000). */
  maxMessageChars: number;
  /** Max characters of page context (default 1000). */
  maxPageContextChars: number;
}

export interface ConfidenceThresholds {
  /** Top similarity at or above this is "high" (default 0.55). */
  high: number;
  /** Top similarity at or above this is "medium" (default 0.40); below is "low". */
  medium: number;
}

/** One reviewed answer to a common question, served without retrieval or a model call. */
export interface FaqEntry {
  /** A representative question; it must match `match` (pinned by a test). */
  question: string;
  /** Tested against the lower-cased latest user message. The first matching entry wins. */
  match: RegExp;
  answer: string;
  source: Citation;
}

export interface SupportAgentConfig {
  /** nRouter virtual key (sk-nrouter-…). Required unless `client` is supplied. */
  apiKey?: string;
  /** Override the gateway base URL (defaults to the SDK's). */
  baseURL?: string;
  /** Injected SDK client — tests and hosts that already hold one. */
  client?: nRouter;
  /** One model id, or an ordered list. The first is the primary; later entries are fallbacks. */
  model: string | string[];
  /** Extra headers sent on every gateway call. No default. Ignored when `client` is supplied. */
  defaultHeaders?: Record<string, string>;
  /** Offer a booking link. The URL comes only from here; the model never sees or produces it. */
  booking?: { url: string; label?: string };
  /** Emit related follow-up questions after an answer. Default off. */
  suggestions?: boolean | { max?: number };
  knowledge: KnowledgeStore | KnowledgeIndex;
  /** Knowledge path; RAG remains the default. CAG requires the static corpus below. */
  knowledgeStrategy?: KnowledgeStrategy;
  /** Complete, approved public docs (MD/MDX) supplied for CAG; never pass user/account data here. */
  knowledgeCorpus?: SourceDoc[];
  /** Maximum CAG corpus size in characters (default 50000); oversized corpora fail at startup. */
  cagMaxContextChars?: number;
  /** Optional server-side account lookup; requires tenantId and userId in TrustedContext. */
  userDataProvider?: UserDataProvider;
  agentName?: string;
  /** Extra operator instructions appended to the built-in system prompt. */
  instructions?: string;
  topK?: number;
  maxTokens?: number;
  confidence?: Partial<ConfidenceThresholds>;
  limits?: Partial<PayloadLimits>;
  tools?: AgentTool[];
  maxToolSteps?: number;
  webSearch?: WebSearchProvider | false;
  /** Enables SDK conversation memory keyed by TrustedContext.sessionId. */
  memoryStore?: (sessionId: string) => MemoryStore;
  /** Optional short-lived cache for identical requests. */
  responseCache?: { ttlMs?: number; maxEntries?: number } | false;
  hooks?: SupportAgentHooks;
  /**
   * Mask emails and phone numbers in everything sent to the gateway (default
   * true). A key whose guardrail redacts PII refuses a prompt that carries any,
   * so an unmasked "my email is …" question would fail; retrieval and answers
   * never need the literal value.
   */
  maskPii?: boolean;
  /**
   * Answer a small set of common nRouter questions from built-in, reviewed
   * answers before retrieval (default true). Set false when the agent supports
   * a product other than nRouter, or pass an array of custom `FaqEntry` items
   * to inject product-specific curated answers.
   */
  curatedAnswers?: boolean | readonly FaqEntry[];
  /** Maximum total wall-clock budget for one turn in milliseconds (default 60000). */
  turnTimeoutMs?: number;
}

/** Config after defaults are applied and validation passed. */
export interface ResolvedConfig {
  client: nRouter;
  /** Non-empty, de-duplicated, at most three. `models[0]` is the primary. */
  models: string[];
  booking: { url: string; label: string } | null;
  suggestions: { max: number } | null;
  store: KnowledgeStore;
  knowledgeStrategy: KnowledgeStrategy;
  knowledgeCorpus: ScoredChunk[];
  cagMaxContextChars: number;
  userDataProvider: UserDataProvider | null;
  agentName: string;
  instructions: string;
  topK: number;
  maxTokens: number;
  confidence: ConfidenceThresholds;
  limits: PayloadLimits;
  tools: AgentTool[];
  maxToolSteps: number;
  webSearch: WebSearchProvider | null;
  memoryStore: ((sessionId: string) => MemoryStore) | null;
  responseCache: { get(key: string): AgentEvent[] | undefined; set(key: string, events: AgentEvent[]): void } | null;
  hooks: SupportAgentHooks;
  maskPii: boolean;
  curatedAnswers: boolean;
  curatedAnswerEntries?: readonly FaqEntry[] | null;
  turnTimeoutMs: number;
}

export interface ChatTurn {
  role: 'user' | 'assistant';
  content: string;
}

export interface EndUserIdentity {
  name?: string;
  email?: string;
  plan?: string;
}

/**
 * What an end user may send. Everything here is UNTRUSTED: a host can forward
 * its request body as-is, so nothing in this shape may grant access.
 */
export interface ChatRequest {
  messages: ChatTurn[];
  pageContext?: string;
  signal?: AbortSignal;
}

/**
 * What only the host may decide, from its own authenticated session — never
 * from the request body. `audiences` gates knowledge, `sessionId` keys stored
 * history, so taking either from the caller would let one user read another's
 * gated docs or conversation. Audiences are entitlement tags; tenantId is the
 * organization boundary for stores that support shared multi-tenant indexes.
 */
export interface TrustedContext {
  identity?: EndUserIdentity;
  /** Organization/tenant ID from the authenticated server session, never from request JSON. */
  tenantId?: string;
  /** Stable account user ID from the authenticated server session, never from request JSON. */
  userId?: string;
  audiences?: string[];
  sessionId?: string;
}

// ---------------------------------------------------------------------------
// Events — what chat() yields; sse.ts maps them to the widget wire format
// ---------------------------------------------------------------------------

export interface Citation {
  title: string;
  url: string;
}

export type AgentEvent =
  | { type: 'tool_call'; tool: string; title: string; status: 'running' | 'done' | 'error' }
  | { type: 'confidence'; level: ConfidenceLevel; score: number; webSearched: boolean }
  | { type: 'citations'; citations: Citation[] }
  | { type: 'token'; text: string }
  | { type: 'suggestions'; questions: string[] }
  | { type: 'action'; action: 'book_meeting'; url: string; label: string }
  | { type: 'cost'; costUsd: number | null; status: 'exact' | 'unpriced'; requestId?: string; chatCostUsd?: number | null; searchCostUsd?: number | null; actualModel?: string | null; routingChain?: string | null }
  | { type: 'error'; code: SupportAgentErrorCode; message: string; requestId?: string; retryAfter?: number }
  | { type: 'done' };

export interface SupportAgent {
  /** `req` is validated as untrusted input; `ctx` comes from the host's auth, never the body. */
  chat(req: unknown, ctx?: TrustedContext): AsyncIterable<AgentEvent>;
  chatSSE(req: unknown, ctx?: TrustedContext): ReadableStream<Uint8Array>;
  feedback(fb: unknown): Promise<void>;
}
