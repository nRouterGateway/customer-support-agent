---
title: Live models
---

# Live models

The live model catalogue is the source of truth for models currently available through nRouter. Open the [nRouter model catalogue](https://app.nrouter.ai/models) to see current model names, availability, capabilities, and pricing. Model aliases were retired; callers either pass a catalog model ID directly (`maker/model` or bare `model`) or use the `nrouter/auto` selection route.

- **`nrouter/auto` (`auto_model_policy`):** Selection route (not an alias) whose candidate models are managed in `/[organization]/model-catalog/auto`. Draws from subscription allowance first when active (`x-nr-funding-source: allowance`), then falls back to prepaid wallet credits at the served model's exact list price (`x-nr-funding-source: credits`, 0% platform markup). Every response carries the real wire headers `x-nr-model` (served model), `x-nr-routing` (`direct` or `fallback:<n>`), `x-nr-attempts` (provider attempts made), and `x-nr-funding-source` (`allowance`, `credits`, `promo`, `hack`, or `byok`).
- **`nrouter/auto` modes (`nrouter_optimize`):** All three modes score eligible models with one calibrated formula (task suitability from public leaderboard ratings minus a cost weight):
  - `balanced` *(default)*: moderate cost weight across all price bands with no price ceiling.
  - `quality`: zero cost weight across all price bands.
  - `cost`: higher cost weight bounded by `nrouter_cost_band` (`low` under `$1`, `mid` `$1` to under `$7` by default admitting `low` and `mid`, or `high` `$7+` per 1M tokens on the `(3 * input + 1 * output) / 4` blended list rate).
- **`nrouter/auto` pre-hold refusals ($0 spent):** Returns `400 cost_band_unsatisfiable` when the active `nrouter_cost_band` leaves zero eligible models (the gateway never escalates to a higher band), and `400 image_input_unsupported` when a request includes an image and no eligible `nrouter/auto` model on that endpoint supports image input.
- **`Promo` (`promo_model_policy`) & `Hack` (`hack_model_policy`):** Direct promotional and hackathon model policies configured at `/[organization]/model-catalog/promo` and `/[organization]/model-catalog/hack`. Call standard catalog model IDs (e.g., `google/gemini-2.5-flash`) directly and transition to prepaid wallet credits with zero code changes.

Availability can vary by organization, virtual key permissions, quota, and provider status. To check what your key can use, sign in to the dashboard and review the models available to your organization or virtual key.
