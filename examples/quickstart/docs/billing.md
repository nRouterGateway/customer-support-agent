---
title: Billing, credits, and platform fees
---

# Billing, credits, and platform fees

Billing is credit-based. The signed-in dashboard's [Billing page](https://app.nrouter.ai) shows your balance, plans, payment methods, auto top-up, and invoices. Current prices can change; use the [nRouter pricing page](https://nrouter.ai/pricing) for current plan details.

## Pay as you go

- Add credits via Stripe Checkout with a **0% platform fee** and **0% per-token model markup** (`$5` minimum for the first manual activation deposit; `$10` minimum custom top-up; recommended **`$25`** auto-recharge default).
- Requests settle at the served model's exact list price (`x-nr-request-cost`, `x-nr-model`).
- `nrouter/auto` is a selection route (not an alias) that supports three `nrouter_optimize` modes: `balanced` (default across all price bands with no ceiling), `quality` (zero cost weight across all price bands), and `cost` bounded by `nrouter_cost_band` (`low` < `$1`, `mid` < `$7` default, or `high` `$7+` per 1M tokens on the 3:1 blended list rate). It draws from your subscription allowance first when active (`x-nr-funding-source: allowance`), then falls back to prepaid wallet credits at the served model's exact list price (`x-nr-funding-source: credits`, 0% platform markup), reporting `x-nr-model`, `x-nr-routing`, `x-nr-attempts`, and `x-nr-funding-source`. If `nrouter_cost_band` leaves zero eligible models, the gateway refuses before hold at `$0` with `400 cost_band_unsatisfiable` (never escalating bands); if an image is sent when no eligible auto-routing model on the endpoint supports images, it refuses at `$0` with `400 image_input_unsupported`.
- `Promo` (`promo_model_policy` at `/[organization]/model-catalog/promo`) and `Hack` (`hack_model_policy` at `/[organization]/model-catalog/hack`) are direct promotional and hackathon model policies — call standard model IDs (such as `google/gemini-2.5-flash`) directly and transition to paid credits with zero code changes.
- Owners and admins can view Billing. Only owners can buy credits and manage payment methods; owners and admins can manage auto top-up.
- Manage Payment Methods opens the Stripe Customer Portal. Invoices can be viewed and downloaded from Billing.

## Enterprise

Enterprise pricing and terms are custom. Check the pricing page or contact sales for a quote.

## Current pricing

Fees and plan terms can change. For the latest details, use the [nRouter pricing page](https://nrouter.ai/pricing).
