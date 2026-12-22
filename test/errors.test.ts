import { describe, it, expect } from 'vitest';
import { SupportAgentError, redact, toSafeError, mapErrorClass, isModelFallbackEligible, SUPPORT_CODE_BY_GATEWAY_CODE } from '../src/errors.js';
import {
  classifyError,
  nRouterNotFoundError,
  nRouterAuthenticationError,
  nRouterCreditError,
  nRouterBudgetExceededError,
  nRouterRateLimitError,
  nRouterGuardrailBlockedError,
  nRouterError
} from '@nrouter_ai/sdk';

class FakeAbortError extends Error {
  name = 'AbortError';
}

describe('errors', () => {
  describe('SupportAgentError', () => {
    it('creates an error with a code and safe form', () => {
      const err = new SupportAgentError('invalid_config', 'test msg');
      expect(err.code).toBe('invalid_config');
      expect(err.message).toBe('test msg');
      expect(err.toSafe()).toEqual({ code: 'invalid_config', message: 'test msg' });
    });
  });

  describe('redact', () => {
    it('redacts nrouter keys', () => {
      expect(redact('failed auth for sk-nrouter-abc123_test')).toBe('failed auth for [redacted]');
    });
    
    it('redacts provided secrets that are >= 8 chars', () => {
      expect(redact('my secret123 is here', ['secret123', 'short'])).toBe('my [redacted] is here');
    });

    it('does not redact short secrets', () => {
      expect(redact('my short is here', ['short'])).toBe('my short is here');
    });

    it('redacts generic sk-*, AWS AKIA/ASIA, Google AIza, Bearer tokens, JWTs, and PEM private keys', () => {
      const skProj = ['sk', '-proj-', 'abcdef1234567890'].join('');
      const skAnt = ['sk', '-ant-', 'api03-abcdef1234567890'].join('');
      const akia = ['AKIA', 'IOSFODNN7EXAMPLE'].join('');
      const asia = ['ASIA', 'IOSFODNN7EXAMPLE'].join('');
      const aiza = ['AIza', 'SyDummyKeyValue1234567890abcdef'].join('');
      const bearer = ['Bearer ', 'my_super_secret_token_9876'].join('');
      const jwt = ['eyJ', 'hbGciOiJIUzI1NiJ9.', 'eyJ', 'zdWIiOiIxMjM0NTY3ODkwIn0.', 'sig12345'].join('');
      const pem = ['-----BEGIN ', 'RSA PRIVATE KEY-----\nABC123\n-----END ', 'RSA PRIVATE KEY-----'].join('');

      expect(redact(`err ${skProj}`)).toBe('err [redacted]');
      expect(redact(`err ${skAnt}`)).toBe('err [redacted]');
      expect(redact(`err ${akia}`)).toBe('err [redacted]');
      expect(redact(`err ${asia}`)).toBe('err [redacted]');
      expect(redact(`err ${aiza}`)).toBe('err [redacted]');
      expect(redact(`hdr ${bearer}`)).toBe('hdr Bearer [redacted]');
      expect(redact(`tok ${jwt}`)).toBe('tok [redacted]');
      expect(redact(`pem ${pem} end`)).toBe('pem [redacted] end');
    });
  });

  describe('toSafeError', () => {
    it('handles SupportAgentError', () => {
      const err = new SupportAgentError('invalid_index', 'bad index sk-nrouter-abc');
      expect(toSafeError(err)).toEqual({ code: 'invalid_index', message: 'bad index [redacted]' });
    });

    it('handles nRouterAuthenticationError', () => {
      // nRouter error classes take (status, error, message, headers) - actually the signature might vary, let's just mock it or pass undefined
      // wait, `new nRouterAuthenticationError(401, {}, "bad key sk-nrouter-foo", undefined)`
      // Let's check constructor signature or just cast.
      const err = Object.create(nRouterAuthenticationError.prototype);
      err.message = 'bad key sk-nrouter-foo';
      expect(toSafeError(err)).toEqual({ code: 'auth_failed', message: 'bad key [redacted]' });
    });

    it('handles nRouterCreditError', () => {
      const err = Object.create(nRouterCreditError.prototype);
      err.message = 'no money';
      expect(toSafeError(err)).toEqual({ code: 'insufficient_credit', message: 'no money' });
    });

    it('handles nRouterBudgetExceededError', () => {
      const err = Object.create(nRouterBudgetExceededError.prototype);
      err.message = 'budget out';
      expect(toSafeError(err)).toEqual({ code: 'insufficient_credit', message: 'budget out' });
    });

    it('handles nRouterRateLimitError', () => {
      const err = Object.create(nRouterRateLimitError.prototype);
      err.message = 'too fast';
      expect(toSafeError(err)).toEqual({ code: 'rate_limited', message: 'too fast' });
    });

    it('handles nRouterGuardrailBlockedError', () => {
      const err = Object.create(nRouterGuardrailBlockedError.prototype);
      err.message = 'blocked sk-nrouter-bar';
      expect(toSafeError(err)).toEqual({ code: 'guardrail_blocked', message: 'blocked [redacted]' });
    });

    it('handles other nRouterError', () => {
      const err = Object.create(nRouterError.prototype);
      err.message = 'upstream failed';
      expect(toSafeError(err)).toEqual({ code: 'upstream_error', message: 'upstream failed' });
    });

    it('handles AbortError', () => {
      const err = new FakeAbortError('user aborted');
      expect(toSafeError(err)).toEqual({ code: 'aborted', message: 'user aborted' });
    });

    it('handles unknown errors', () => {
      const err = new Error('some internals sk-nrouter-123');
      expect(toSafeError(err)).toEqual({ code: 'internal_error', message: 'An internal error occurred.' });
    });

    it('classifies non-nRouterError with status (OpenAI APIError shape)', () => {
      // Guardrail blocked via status 400 + guardrail in message
      const guardrailErr = { status: 400, message: 'request blocked by a guardrail: PII detected in PreCall content' };
      expect(toSafeError(guardrailErr)).toEqual({
        code: 'guardrail_blocked',
        message: 'request blocked by a guardrail: PII detected in PreCall content'
      });

      // 401 Auth failed
      const authErr = { status: 401, message: 'invalid api key' };
      expect(toSafeError(authErr)).toEqual({
        code: 'auth_failed',
        message: 'invalid api key'
      });

      // 402 Credit error
      const creditErr = { status: 402, message: 'insufficient credits' };
      expect(toSafeError(creditErr)).toEqual({
        code: 'insufficient_credit',
        message: 'insufficient credits'
      });

      // 402 Budget error
      const budgetErr = { status: 402, message: 'budget exceeded for tenant' };
      expect(toSafeError(budgetErr)).toEqual({
        code: 'insufficient_credit',
        message: 'budget exceeded for tenant'
      });

      // 429 Rate limit
      const rateLimitErr = { status: 429, message: 'rate limit reached' };
      expect(toSafeError(rateLimitErr)).toEqual({
        code: 'rate_limited',
        message: 'rate limit reached'
      });

      // Other status (e.g. 500, 502) -> upstream_error
      const upstreamErr = { status: 500, message: 'provider failed' };
      expect(toSafeError(upstreamErr)).toEqual({
        code: 'upstream_error',
        message: 'provider failed'
      });

      // Redacts secrets in message
      const secretErr = { status: 400, message: 'request blocked by a guardrail: sk-nrouter-abc123456' };
      expect(toSafeError(secretErr)).toEqual({
        code: 'guardrail_blocked',
        message: 'request blocked by a guardrail: [redacted]'
      });
    });

    it('survives duplicated SDK instance where error class has right name but different identity', () => {
      const StubGuardrailBlockedError = class nRouterGuardrailBlockedError extends Error {};
      const StubAuthError = class nRouterAuthenticationError extends Error {};
      const StubCreditError = class nRouterCreditError extends Error {};
      const StubBudgetError = class nRouterBudgetExceededError extends Error {};
      const StubRateLimitError = class nRouterRateLimitError extends Error {};
      const StubUpstreamError = class nRouterError extends Error {};

      expect(toSafeError(new StubGuardrailBlockedError('blocked content'))).toEqual({
        code: 'guardrail_blocked',
        message: 'blocked content'
      });
      expect(toSafeError(new StubAuthError('invalid key'))).toEqual({
        code: 'auth_failed',
        message: 'invalid key'
      });
      expect(toSafeError(new StubCreditError('no credits'))).toEqual({
        code: 'insufficient_credit',
        message: 'no credits'
      });
      expect(toSafeError(new StubBudgetError('over budget'))).toEqual({
        code: 'insufficient_credit',
        message: 'over budget'
      });
      expect(toSafeError(new StubRateLimitError('rate limit'))).toEqual({
        code: 'rate_limited',
        message: 'rate limit'
      });
      expect(toSafeError(new StubUpstreamError('upstream issue'))).toEqual({
        code: 'upstream_error',
        message: 'upstream issue'
      });

      // Direct mapErrorClass with right name but different identity
      expect(mapErrorClass(StubGuardrailBlockedError)).toBe('guardrail_blocked');
      expect(mapErrorClass(StubAuthError)).toBe('auth_failed');
      expect(mapErrorClass(StubCreditError)).toBe('insufficient_credit');
      expect(mapErrorClass(StubBudgetError)).toBe('insufficient_credit');
      expect(mapErrorClass(StubRateLimitError)).toBe('rate_limited');
      expect(mapErrorClass(StubUpstreamError)).toBe('upstream_error');
    });
  });

  describe('isModelFallbackEligible', () => {
    it('accepts a 404 that names model_not_found', () => {
      expect(isModelFallbackEligible(classifyError('model_not_found', 'no such model', 404))).toBe(true);
      expect(isModelFallbackEligible({ status: 404, code: 'model_not_found', message: 'x' })).toBe(true);
    });

    it('accepts a code-less 404 the SDK classified as a missing model', () => {
      const err = classifyError(null, 'model "m" not found', 404);
      expect(err).toBeInstanceOf(nRouterNotFoundError);
      expect(isModelFallbackEligible(err)).toBe(true);
      expect(isModelFallbackEligible({ status: 404, code: null, kind: 'not_found' })).toBe(true);
    });

    it('accepts a 503, with or without the service_unavailable code', () => {
      expect(isModelFallbackEligible(classifyError('service_unavailable', 'down', 503))).toBe(true);
      expect(isModelFallbackEligible(classifyError(null, 'down', 503))).toBe(true);
      expect(isModelFallbackEligible({ status: 503 })).toBe(true);
    });

    it('rejects a 404 that is not about a model', () => {
      expect(isModelFallbackEligible(classifyError(null, 'job not found', 404))).toBe(false);
      expect(isModelFallbackEligible({ status: 404, message: 'model not found' })).toBe(false);
      expect(isModelFallbackEligible({ status: 404, code: 'something_else', kind: 'not_found' })).toBe(false);
    });

    it('rejects a 503 that is a failed credit check or carries an unknown code', () => {
      expect(isModelFallbackEligible(classifyError('credit_check_failed', 'x', 503))).toBe(false);
      expect(isModelFallbackEligible({ status: 503, code: 'mystery' })).toBe(false);
    });

    it('accepts 429 when code or kind is insufficient_quota (CSA-14 / CSFOLLOW-002)', () => {
      expect(isModelFallbackEligible({ status: 429, code: 'insufficient_quota' })).toBe(true);
      expect(isModelFallbackEligible({ status: 429, code: null, kind: 'insufficient_quota' })).toBe(true);
    });

    it('rejects auth, credit, budget, rate-limit and guardrail refusals', () => {
      expect(isModelFallbackEligible(classifyError(null, 'bad key', 401))).toBe(false);
      expect(isModelFallbackEligible(classifyError(null, 'forbidden', 403))).toBe(false);
      expect(isModelFallbackEligible(classifyError(null, 'insufficient credits', 402))).toBe(false);
      expect(isModelFallbackEligible(classifyError(null, 'budget exceeded', 402))).toBe(false);
      expect(isModelFallbackEligible(classifyError(null, 'slow down', 429))).toBe(false);
      expect(isModelFallbackEligible(classifyError(null, 'request blocked by a guardrail', 400))).toBe(false);
      expect(isModelFallbackEligible(new nRouterGuardrailBlockedError('blocked', { status: 503 }))).toBe(false);
    });

    it('rejects other upstream statuses, transport failures and aborts', () => {
      expect(isModelFallbackEligible(classifyError(null, 'bad gateway', 502))).toBe(false);
      expect(isModelFallbackEligible(classifyError(null, 'timeout', 504))).toBe(false);
      expect(isModelFallbackEligible(classifyError(null, 'boom', 500))).toBe(false);
      expect(isModelFallbackEligible(new nRouterError('network down'))).toBe(false);
      expect(isModelFallbackEligible(new FakeAbortError('aborted'))).toBe(false);
      const abortedWithStatus = Object.assign(new FakeAbortError('aborted'), { status: 503 });
      expect(isModelFallbackEligible(abortedWithStatus)).toBe(false);
    });

    it('rejects non-errors and package errors', () => {
      expect(isModelFallbackEligible(undefined)).toBe(false);
      expect(isModelFallbackEligible(null)).toBe(false);
      expect(isModelFallbackEligible('503')).toBe(false);
      expect(isModelFallbackEligible({ status: '503' })).toBe(false);
      expect(isModelFallbackEligible(new SupportAgentError('upstream_error', 'x'))).toBe(false);
    });

    it('rejects the Promo and Hack direct-model pot refusals and the model deny lists', () => {
      // Each is refused before any provider egress; another model would not change the verdict
      // on a pot, and a deny list is a policy decision, not an availability one.
      for (const [code, status] of [
        ['insufficient_promo_credit', 402],
        ['insufficient_hack_credit', 402],
        ['pot_spend_limit_exceeded', 429],
        ['pot_route_feature_unsupported', 400],
        ['model_denied_by_org', 403],
        ['model_denied_by_team', 403],
        ['model_denied_by_key', 403],
      ] as const) {
        expect(isModelFallbackEligible(classifyError(code, 'refused', status)), code).toBe(false);
        expect(isModelFallbackEligible({ status, code, message: 'refused' }), code).toBe(false);
      }
    });

    // AUTO-3
    it('rejects nrouter/auto request-shape 400s, budget 402s, rate-limit 429s, BYOK 401/402/409s, and non-service 503 codes', () => {
      for (const [code, status] of [
        ['cost_band_unsatisfiable', 400],
        ['fallback_not_allowed', 400],
        ['image_input_unsupported', 400],
        ['guardrail_not_found', 400],
        ['input_too_large', 400],
        ['max_output_tokens_too_large', 400],
        ['budget_exceeded', 402],
        ['rate_limit_exceeded', 429],
        ['tpm_limit_exceeded', 429],
        ['byok_fair_use_exceeded', 429],
        ['byok_plan_required', 402],
        ['byok_credential_rejected', 401],
        ['byok_credential_unavailable', 409],
        ['rate_limit_unavailable', 503],
      ] as const) {
        expect(isModelFallbackEligible(classifyError(code, 'refused', status)), code).toBe(false);
        expect(isModelFallbackEligible({ status, code, message: 'refused' }), code).toBe(false);
      }
    });
  });

  describe('gateway error codes (spec errors table)', () => {
    // Mapped by the plain `code`, so the answer does not depend on which SDK
    // version classified the error: an SDK that predates a code builds the base class.
    const cases: Array<[string, number, string]> = [
      ['insufficient_promo_credit', 402, 'insufficient_credit'],
      ['insufficient_hack_credit', 402, 'insufficient_credit'],
      ['plan_allowance_exhausted', 402, 'insufficient_credit'],
      ['plan_required', 402, 'insufficient_credit'],
      ['byok_plan_required', 402, 'insufficient_credit'], // AUTO-3
      ['insufficient_credits', 402, 'insufficient_credit'],
      ['budget_exceeded', 402, 'insufficient_credit'], // AUTO-3
      ['pot_spend_limit_exceeded', 429, 'rate_limited'],
      ['rate_limit_exceeded', 429, 'rate_limited'],
      ['tpm_limit_exceeded', 429, 'rate_limited'],
      ['model_denied_by_org', 403, 'model_denied'],
      ['model_denied_by_team', 403, 'model_denied'],
      ['model_denied_by_key', 403, 'model_denied'],
      ['invalid_api_key', 401, 'auth_failed'],
      ['byok_credential_unavailable', 409, 'auth_failed'], // AUTO-3
      ['guardrail_blocked', 400, 'guardrail_blocked'],
      ['cost_band_unsatisfiable', 400, 'invalid_request'], // AUTO-3
      ['fallback_not_allowed', 400, 'invalid_request'], // AUTO-3
      ['image_input_unsupported', 400, 'invalid_request'], // AUTO-3
    ];

    it('maps each code from an SDK error', () => {
      for (const [code, status, expected] of cases) {
        expect(toSafeError(classifyError(code, 'refused', status)).code, code).toBe(expected);
      }
    });

    it('maps each code from the base error class an older SDK builds for a code it does not know', () => {
      for (const [code, status, expected] of cases) {
        const err = new nRouterError('refused', { code, status });
        expect(toSafeError(err).code, code).toBe(expected);
      }
    });

    it('maps each code from a plain error object that carries a status and a code', () => {
      for (const [code, status, expected] of cases) {
        expect(toSafeError({ status, code, message: 'refused' }).code, code).toBe(expected);
      }
    });

    it('keeps the gateway message, redacted', () => {
      const err = new nRouterError('model denied for host-secret-value', { code: 'model_denied_by_org', status: 403 });
      expect(toSafeError(err, ['host-secret-value'])).toEqual({ code: 'model_denied', message: 'model denied for [redacted]' });
    });

    it('names every mapped code in the exported table', () => {
      for (const [code, , expected] of cases) {
        expect(SUPPORT_CODE_BY_GATEWAY_CODE[code], code).toBe(expected);
      }
    });

    it('leaves a code outside the table to the class checks', () => {
      expect(toSafeError(classifyError('input_too_large', 'too big', 400)).code).toBe('upstream_error');
      expect(toSafeError(new nRouterError('odd', { code: 'mystery_code', status: 418 })).code).toBe('upstream_error');
    });
  });

  describe('request id and retry wait', () => {
    it('carries the request id so a visitor can quote it', () => {
      const err = new nRouterError('refused', { code: 'model_denied_by_key', status: 403, requestId: 'req_123' });
      expect(toSafeError(err)).toEqual({ code: 'model_denied', message: 'refused', requestId: 'req_123' });
    });

    it('carries a positive Retry-After wait in seconds', () => {
      const err = classifyError('rate_limit_exceeded', 'slow down', 429, { retryAfter: 30, requestId: 'req_9' });
      expect(toSafeError(err)).toEqual({ code: 'rate_limited', message: 'slow down', requestId: 'req_9', retryAfter: 30 });
      const service = classifyError('service_unavailable', 'down', 503, { retryAfter: 5 });
      expect(toSafeError(service)).toEqual({ code: 'upstream_error', message: 'down', retryAfter: 5 });
    });

    it('omits a missing, zero, negative or non-numeric wait and a blank request id', () => {
      for (const retryAfter of [null, 0, -3, Number.NaN, Number.POSITIVE_INFINITY]) {
        const err = classifyError('rate_limit_exceeded', 'slow down', 429, { retryAfter, requestId: '' });
        expect(toSafeError(err)).toEqual({ code: 'rate_limited', message: 'slow down' });
      }
      expect(toSafeError({ status: 429, message: 'x', retryAfter: '30', requestId: 7 })).toEqual({ code: 'rate_limited', message: 'x' });
    });

    it('never attaches either to a package error, an abort or an unknown error', () => {
      const pkg = Object.assign(new SupportAgentError('invalid_request', 'bad'), { requestId: 'r', retryAfter: 3 });
      expect(toSafeError(pkg)).toEqual({ code: 'invalid_request', message: 'bad' });
      const aborted = Object.assign(new FakeAbortError('stop'), { requestId: 'r', retryAfter: 3 });
      expect(toSafeError(aborted)).toEqual({ code: 'aborted', message: 'stop' });
      expect(toSafeError(Object.assign(new Error('x'), { requestId: 'r' }))).toEqual({ code: 'internal_error', message: 'An internal error occurred.' });
    });

    it('redacts a key-shaped request id rather than echoing it', () => {
      const err = new nRouterError('refused', { status: 500, requestId: 'sk-nrouter-leak123' });
      expect(toSafeError(err).requestId).toBe('[redacted]');
    });
  });
});
