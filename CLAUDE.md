# CLAUDE.md — customer-support-agent

Public repo (`github.com/nRouterGateway/customer-support-agent`). Never commit secrets, keys, or internal endpoints. Develop on `development`; `main` only via PR (Rule #20).
Streaming customer-support agent on nRouter (Rule #19). Pinned dep `@nrouter_ai/sdk` (no raw fetch); calls `https://api.dev.nrouter.ai` or local `:4000`.
- **Core & Zero-DB:** Edge-safe core (`src/index.ts` has no `node:` imports; `src/node.ts`/`src/cli.ts` isolated). In-memory cosine search over JSON index (`support-agent build-kb`); optional pgvector.
- **Trust & Billing:** Tenancy/identity strictly from host `TrustedContext`. Web search is second billed call; costs stream via `cost` events.

## Commands
```bash
npm ci && npm test         # offline vitest (no network, no key)
npm run typecheck && npm run build
npx vitest run <file>      # single test file
```

<!-- BEGIN GENERATED: permanent-rules-pointer (bootstrap.sh) -->
## Maintainer rules
nRouter maintainers: read `~/nr/nrouter-brain/sdlc/rules/00-permanent-rules.md` (private workspace) before editing; external contributors can ignore this section.
<!-- END GENERATED: permanent-rules-pointer -->
