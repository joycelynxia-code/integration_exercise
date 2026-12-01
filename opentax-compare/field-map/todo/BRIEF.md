# Brief for area mapping agents

Goal: every April payload field in your to-do list must be handled by your area
mapper so a real April payload runs through OpenTax and its 1040 can be compared
with April's. You own exactly ONE area module. Five other agents are working on
the other modules at the same time in the same working tree.

## Project (read first)
- Repo dir: /Users/joycelynxia/Desktop/april_exercise/opentax-compare
- README.md (rules, assumptions), src/map/core.ts (Reader API + policy — READ IT),
  src/mapper.ts (orchestrator; run order identity → wages_income → business →
  investments_retirement → rental_k1 → deductions_credits), src/ignore-list.ts,
  existing modules in src/map/*.ts for style.
- OpenTax (read-only, NEVER modify): vendor/opentax. Schemas:
  `export PATH="$HOME/.bun/bin:$PATH"; cd vendor/opentax && bun cli/main.ts node template <node> --full`,
  `bun cli/main.ts node list`. Zod schemas + refinements: vendor/opentax/forms/f1040/nodes/inputs/**/index.ts;
  intermediate nodes under forms/f1040/nodes/intermediate/**. Benchmarks: vendor/opentax/benchmark/cases/f1040/2025/*/input.json.
- Your to-do: field-map/todo/<area>.json — rows with the April path, label, prior
  classification (mappable / mappable_derived / partial / no_opentax_equivalent),
  the suggested OpenTax node/field, transform, note, and April question type/options.
  The suggestions came from an earlier review; verify them against the schema.

## Policy (decided by the user)
1. mappable / mappable_derived: map to the OpenTax field(s). Verify field names
   against `node template --full`. Convert enums; April's catalog often omits
   option values, so parse leniently (normalize case/punctuation) and push an
   error for unrecognized values — never guess silently.
2. partial (OpenTax needs extra facts April doesn't collect): ASSUME the common
   case, send it, and call `r.assume("<area>: <what was assumed>")` (once per kind,
   dedup is automatic). Use references like "april:<path>" where OpenTax wants a
   record/document reference.
3. no_opentax_equivalent: REROUTE through an OpenTax input with the SAME tax
   effect where one exists (e.g. jury duty/hobby/prize income as a synthetic
   1099-MISC box 3 other income routed to Schedule 1 line 8). Note the reroute
   with r.assume(...). If no equivalent exists, still READ the field (so
   coverage passes) and call `r.notComparable([<1040 line names>], "<why>")` when
   the value is non-empty. Never fail the case for these.
4. Replace any existing `r.errors.push("... not mapped yet")` stubs in your module
   for things you now map. Keep errors only for genuinely invalid data.
5. Faithful mapping: don't correct April data; warn on inconsistencies.
6. Owner of a form: `ownerOf(ctx, base, label)` / `ctx.ownerById`. Use
   SYNTHETIC_SSN for any SSN/TIN of a filer. Never send real SSNs, PINs or
   contact data; add an ignore rule (with reason) in your module's `IGNORE` for
   paths that are intentionally not sent (state-only, e-file identity, UI flags).
7. If OpenTax rejects a value of 0 for a field, use `registerOptionalZero(...)`.

## Files you may edit
- src/map/<area>.ts (your module) — and only that source file.
- fixtures/<area>-*.json — new synthetic fixtures (fake names, SSNs like 000-00-00NN,
  `_id`s like 00000000-0000-4000-8000-0000000000NN). Cover your fields with
  realistic values; one or a few fixtures.
- docs/assumptions/<area>.md — every assumption, reroute and not-comparable item,
  one line each, with the April path and OpenTax field.
- field-map/updates/<area>.json — one row per to-do path:
  {"april_path", "status": "mapped" | "mapped_assumed" | "rerouted" | "not_comparable" | "ignored",
   "opentax_node", "opentax_field", "transform", "note"}.
Do NOT edit core.ts, mapper.ts, run.ts, coverage.ts, ignore-list.ts, paths.ts,
other modules, README.md, or anything in vendor/. If you need a core change,
stop and describe it in your final report instead.

## Verification (required before you finish)
- Typecheck: `cd /Users/joycelynxia/Desktop/april_exercise/opentax-compare && vendor/opentax/node_modules/.bin/tsc -p tsconfig.json`
  (errors in OTHER modules belong to other agents working concurrently — ignore
  them, but yours must be clean).
- Your fixtures: `bun src/run.ts fixtures/<area>-*.json --out out/<area>` → status `ok`
  (no mapping errors, no OpenTax failed nodes). Inspect out/<area>/<case>/return.json
  and report.json. HAND-CHECK the key 1040 lines your fields drive against IRS
  2025 rules (show the arithmetic in your report). A run that is "ok" but drops
  the amount is a failure.
- Regression: `bun src/run.ts fixtures/mfj-retired-ri-statutory-w2.json fixtures/hoh-w2-three-dependents.json --out out/<area>-regress`
  must stay ok with AGI 72037 / tax 2290 and AGI 42000 / refund 6654.
- Negative check: an unrecognized enum value in your area fails the case.
- Do not commit. Do not use git stash/checkout/reset.

## Final report (under 350 words)
Counts by new status, the fixture(s) and the hand-checked numbers, every
assumption and not-comparable item (short), anything OpenTax rejected that you
could not work around, and any core change you need.
