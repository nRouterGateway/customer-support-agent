# Jev Classification in nRouter

Jev (`typesafe/jev`) is nRouter's primary autonomous intent and task-type classification model. It provides task assessment for the `nrouter/auto` selection route and autonomous catalog verification in System One model vetting.

## Autonomous Task Assessment & Calibrated Selection (`nrouter/auto`)

When requests are sent to the `nrouter/auto` selection route (never an alias; model aliases were retired), nRouter uses Jev to assess the request's task type and demand alongside a single-formula calibrated selector:
- **Request Assessment (`2,000 ms` deadline):** Jev assesses the incoming prompt under a 2,000 ms assessment deadline into canonical task categories (`code`, `reasoning`, `math`, `simple_qa`, `summarization`, `translation`, `creative_writing`, `data_extraction`, `agentic`). Jev only assesses the request and never picks a model directly or sees model names or prices; if assessment is turned off, abstains, or misses the 2,000 ms deadline, `nrouter/auto` still selects from request signals and defaults without failing the call.
- **Single-Formula Calibrated Selector:** Scores every eligible model with one calibrated formula — task suitability from public leaderboard ratings minus a cost weight — honoring `nrouter_optimize`:
  - `balanced` *(default)*: moderate cost weight across all price bands with no price ceiling.
  - `quality`: zero cost weight across all price bands.
  - `cost`: higher cost weight bounded by `nrouter_cost_band` (`low` | `mid` | `high`, defaulting to `mid`).
- **Pre-Hold Refusals & Wire Headers:** Under `cost` mode, an empty cost band refuses before hold at `$0` with `400 cost_band_unsatisfiable` (never escalating to a higher band), and unsupported image inputs refuse at `$0` with `400 image_input_unsupported`. Served responses report `x-nr-model`, `x-nr-routing`, `x-nr-attempts`, and `x-nr-funding-source`.

## System One (Jev) Model Catalog Vetting

Jev serves as the autonomous consistency verification engine for the servable model catalog:
- **Consistency Auditing:** Evaluates new model additions against triangulated 3-source pricing, context window limits, and LM Arena standing.
- **Confidence Gate:** Requires a verification confidence score of >= 0.90 before publishing a model as servable.
- **Advisory & Hold Phases:** Lower-confidence models (< 0.90) are placed on hold (`low_confidence`) to protect downstream customers from invalid pricing or misconfigured context windows.
- **Pricing:** Billed at exact list price with 3-decimal precision ($0.042 per 1M tokens).
