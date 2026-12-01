# opentax-compare: handoff context

Context for continuing this work in another editor. It covers what this project
is, what has been built, the decisions behind it, and what is still open. The
state described is as of 2026-12-01.

## Goal

Run April's TY2025 filer profile payloads (JSON) through
[OpenTax](https://github.com/filedcom/opentax), an open-source federal tax
engine, so its computed Form 1040 and schedules can be compared with April's own
return. April produces a **federal MeF XML** for each return; OpenTax can export
MeF XML too, so the future diff step is planned as XML vs XML.

## Repo state

- Repo: `/Users/joycelynxia/Desktop/april_exercise`, branch `modified_api`
  (the main branch is `main`). This folder holds all the work; the rest of the
  repo is an unrelated Vite/React app with its own uncommitted edits. Leave
  those alone.
- Commits so far:
  - `c2ac756` added the first mapper, runner and retiree fixture.
  - `87b6b0e` added dependents and the field map.
  - The latest commit ("Map remaining federal April fields to OpenTax via
    per-area modules") added the `src/map/` refactor, all six area modules,
    17 new fixtures, `docs/assumptions/`, `field-map/todo/` and
    `field-map/updates/`, `tsconfig.json`, and this file. Nothing has been
    pushed.
- **All six area modules are finished.** Each agent hand-checked its own
  fixtures against 2025 IRS rules. Run together on 2026-12-01, all 19 fixtures
  came back `ok` and the typecheck was clean. Nobody has reviewed the agents'
  code line by line yet.

## Setup and commands

```bash
# OpenTax is a git submodule pinned at 2cee555 (needs Bun 1.4; installed at ~/.bun/bin)
git submodule update --init opentax-compare/vendor/opentax
cd opentax-compare/vendor/opentax && bun install && cd ../..

cd opentax-compare
bun src/run.ts fixtures --out out/fixtures        # all fixtures
bun src/run.ts payloads --out out/payloads        # real payloads (gitignored)
bun src/run.ts fixtures/foo.json --out out/x      # one case
vendor/opentax/node_modules/.bin/tsc -p tsconfig.json   # typecheck (excludes run.ts; see below)

# OpenTax schema lookup (read-only; never edit vendor/)
cd vendor/opentax && bun cli/main.ts node list
bun cli/main.ts node template <node_type> --full   # every field, enums, _help
```

- `tsconfig.json` leaves out `src/run.ts`. That file imports OpenTax's CLI, and
  typechecking the whole OpenTax graph runs out of memory.
- `run.ts` exits non-zero if any case isn't `ok`.

## Architecture

```
opentax-compare/
  src/run.ts          batch runner: map → coverage → OpenTax (in-process) → outputs
  src/mapper.ts       orchestrator; builds MapContext, runs AREAS in order
  src/coverage.ts     strict check: non-empty payload leaf must be consumed or ignored
  src/ignore-list.ts  shared ignore rules (+ compileIgnoreRules(areaRules))
  src/paths.ts        path helpers; glob patterns (*, **, state_* segment globs)
  src/map/core.ts     Reader (take/num/str/bool/onlyIfEmpty/assume/notComparable),
                      compact(), registerOptionalZero(), ownerOf(), stateBoxes(),
                      SYNTHETIC_SSN, MapContext, AreaMapper types, policy comment
  src/map/identity.ts               filing status, filers, dependents, EIC review facts,
                                    estimated/extension payments, spouse death, 8862, digital assets
  src/map/wages_income.ts           W-2 (box 12, tips/overtime), 1099-MISC/NEC (standalone),
                                    1099-G, W-2G, 1099-C, alimony, other income reroutes
  src/map/business.ts               Schedule C incl. COGS, nested 1099s, depreciation (4562),
                                    vehicles, home office, SE health, SEP
  src/map/investments_retirement.ts 1099-INT/DIV/OID/B, 8949, Sch D carryover, 4952, 1099-R,
                                    rollovers/conversions, SSA-1099, IRA/8606/5329, SEP/SIMPLE, Sch B III;
                                    sets ctx.ira for the two-pass IRA run
  src/map/rental_k1.ts              Schedule E (+ depreciation, vehicles, rental 1099s), K-1 partnership/
                                    S corp/trust
  src/map/deductions_credits.ts     Schedule A (owns the single schedule_a node; merges earlier ones),
                                    8283, educator, 1098-E, 8863, 8889/1099-SA, 1095-A, 2441, 5695,
                                    Schedule 1-A car loan interest
  fixtures/*.json     scrubbed/synthetic payloads (19); per-area fixtures are prefixed <area>-
  docs/assumptions/<area>.md   every assumption, reroute and not-comparable item per area
  field-map/          April catalog → OpenTax mapping (see below)
  vendor/opentax      OpenTax submodule (read-only)
  payloads/, out/     gitignored (real payloads contain PII)
```

**Run order:** identity → wages_income → business → investments_retirement →
rental_k1 → deductions_credits.
- Each area returns forms, and later areas can read earlier ones through
  `ctx.forms`.
- `ctx.general` is the OpenTax `general` object inside the `start` node; any
  area can add fields to it.
- `ctx.businesses` (Schedule C references and owners) is built before any area
  runs, so a statutory-employee W-2 can link to its business
  (`ctx.linkStatutory`).

**Per-case output** in `out/<case>/`:
- `opentax-input.json`: the mapped inputs, in OpenTax benchmark format.
- `return.json`: OpenTax `return get` output (summary + lines + forms computed).
- `return.xml`: MeF XML, possibly draft-labelled.
- `report.json`: status, errors, warnings, unmapped fields, `assumptions`,
  `not_comparable`, the IRA two-pass record and MeF export status.

`out/summary.csv` / `summary.json` cover every case.

Statuses:
- `ok`
- `mapping_failed`: the mapper or the coverage check rejected the payload.
- `opentax_rejected_input`: an OpenTax schema rejected a node.
- `opentax_incomplete`: an OpenTax node threw while computing.

**Calling OpenTax:** in-process, through `cli/commands/{return,form,export}.ts`
(`createReturnCommand`, `formAddCommand`, `getReturnCommand`,
`exportMefCommand`), with a temporary base directory per case. MeF export is
tried as a normal export first, then as a draft (`draft+force`).

**IRA two-pass:** `ira_deduction_worksheet` needs MAGI as an input.
- Pass 1 runs without the worksheet, and its AGI becomes the MAGI.
- Pass 2 adds the worksheet. A spouse's contribution is routed through
  `form8606_filing_details.owner = spouse`.

## Decisions made with the user

1. **Integration:** import OpenTax as a TypeScript library rather than calling
   the CLI binary.
2. **Strict coverage:** every non-empty payload field must be read by a mapper
   or listed in an ignore rule. Ignore rules live in `ignore-list.ts` plus each
   area's `IGNORE`, and every rule needs a reason. Anything else fails the case.
3. **Faithful mapping:** send April's data as stored, never correct it, and
   report inconsistencies as warnings.
4. **No real PII:**
   - Filers get synthetic SSNs `401-23-4561` (T) and `401-23-4562` (S).
   - Dependents get `401-23-4601`, `4602`, and so on.
   - PINs, contact details and bank data are never sent.
   - Fixtures use fake names, `000-00-00NN` SSNs and `00000000-…-0000000000NN` IDs.
5. **Ownership** comes from `input_form_addressing_info.recipients[]._id` (or
   `business_owner_or_signer._id`), resolved to T/S.
6. **Statutory W-2 vs a duplicate 1099-NEC:** follow April's Schedule C. Line 1
   = April gross receipts + linked statutory W-2 box 1 (OpenTax requires an
   exact match). A nested 1099-NEC is sent only to carry withholding.
7. **Fields with no OpenTax input:** route them through an input with the same
   tax effect. If none exists, still read the field and call
   `r.notComparable([lines], why)`. These cases run; they are never failed.
8. **Facts OpenTax requires that April doesn't collect:** assume the common
   case, call `r.assume(why)`, and document it in `docs/assumptions/`.
9. **Year:** TY2025 only. OpenTax's 2026 support is minimal.
10. **Comparison source:** April's federal XML. Diffing isn't built yet.

## Field map (`field-map/`)

- **Source:** April's catalog `april-diy-filer-profile-fields-2025.json`, kept
  outside the repo in the user's Downloads folder. It lists 2,584 interview
  questions and 2,356 unique profile paths; 51 questions write no profile path.
- `april-to-opentax-field-map.csv` has one row per path: status, OpenTax
  node/field, transform and note. Build it with `python3 -I field-map/build.py`
  from `work/*.json` (catalog paths per area) and `parts/*.json` (mapping rows).
- `SUMMARY.md` holds the counts and gaps from the first pass. Some of it is
  now **stale**; see "Open items".
- `todo/<area>.json`: the 610 federal fields left after that pass, split by
  area. `todo/BRIEF.md` is the brief the area agents followed.
- `updates/<area>.json`: what each agent did per to-do path. Statuses are
  `mapped`, `mapped_assumed`, `rerouted`, `not_comparable` or `ignored`.
  **These have not yet been merged** into `parts/` or the CSV.

Area results from the agents:

| Area | To-do | mapped | mapped_assumed | rerouted | not_comparable | ignored |
|---|---:|---:|---:|---:|---:|---:|
| identity | 55 | 10 | 15 | 0 | 2 | 28 |
| wages_income | 78 | 29 | 23 | 12 | 8 | 6 |
| business | 108 | 70 | 14 | 0 | 18 | 6 |
| investments_retirement | 127 | 52 | 32 | 9 | 2 | 32 |
| rental_k1 | 134 | 72 | 24 | 2 | 20 | 16 |
| deductions_credits | 108 | 69 | 34 | 0 | 0 | 5 |

Not comparable in deductions_credits applies only under certain conditions: a
donated vehicle over $500, an HSA owner 65+ with taxable distributions, an HSA
excess withdrawal combined with other distributions, and two HSAs with
different family-coverage months.

## Verified fixture numbers (regression anchors)

| Fixture | Key results |
|---|---|
| `mfj-retired-ri-statutory-w2` | AGI 72,037; taxable SS 29,855; IRA deduction 8,000; senior deduction 12,000; QBI 594; tax 2,490 − saver's credit 200 = **2,290**; refund 5,242 |
| `hoh-w2-three-dependents` | AGI 42,000; CTC (1 child) + ODC (2); nonrefundable 1,865; ACTC 1,335; EIC 3,219; refund **6,654** |

Every area agent hand-checked its own fixtures against 2025 IRS rules. The
arithmetic is in their reports and the per-area docs.

## Known OpenTax issues and limitations (not our bugs)

- **MeF export can fail on cents.** Line 25b is compared to the 1099
  withholding total with an exact match (`f1099-withholding-reconciliation.ts:343`),
  and $6,002.15 sums to 6002.150000000001. `return.json` is unaffected.
- **A qualified Roth distribution (code T) is left off line 5a** even though
  the IRS puts it there.
- **A trust K-1's qualified dividends are dropped** from the qualified-dividends
  tax worksheet (tax 10,005 vs IRS 9,991 on the K-1 fixture).
- **The saver's credit (8880) doesn't subtract recent distributions** (credit
  200 where it should be 0 on the qcd-roth-excess fixture).
- **One-person and one-form limits:** Form 8606 takes one person's activity per
  return. `ira_deduction_worksheet`, `form4562`, `self_employed_health_insurance`,
  `schedule_a` and `schedule1a` each accept only one node per return (areas
  merge into an existing one).
- **Schedule C only, in OpenTax:** current-year assets on Form 4562 and the
  Form 7206 health-insurance sources. Form 6251 rejects K-1 AMT amounts.
- **Form 5695 Part I plus CTC/ODC fails.** A Part I credit together with
  CTC/ODC makes Schedule 8812 fail, because it needs Credit Limit Worksheet B.
  The case ends `opentax_incomplete`. The deductions agent proposed a two-pass
  run, like the IRA one, that feeds the settled tax into Form 2441 line 10 and
  8812 Worksheet B. It isn't built.
- **Some MeF exports are blocked by e-file rules** that don't affect the
  calculation: signature PINs (never sent), Form 4547 attachments, a manual
  Form 4952, the rental personal-use allocation rule, and Schedule B
  payer-name pairing.

## Open items and next steps

1. **Review the six area modules (about 5k lines in total).** The agents wrote
   them and checked their own fixtures, but nobody has read the code.
   - Check the Form 2441 student/disabled spouse flags. Identity asked
     deductions_credits to set them from `general.*_form8880_student_five_months`
     and the filer disability flags; confirm it was done.
   - Build a fixture that mixes areas, e.g. gambling losses with charity, or
     tips/overtime with car-loan interest. This tests whether the
     `schedule_a`/`schedule1a` merges work.
2. **Standardize `not_comparable` line names.** The areas use different styles
   for the same line, e.g. `line11` vs `line11_agi`, and `schedule1_line8z` vs
   `line8_other_income`. Pick one scheme, ideally OpenTax `lines` keys or MeF
   element names, before building the diff.
3. **Merge `field-map/updates/*.json`** into `parts/`, rebuild the CSV, and
   refresh `SUMMARY.md`. Add the new statuses to `STATUSES` in `build.py`.
4. **Update `README.md`.** Its assumptions and "not mapped yet" lists predate
   the area modules. Point it at `docs/assumptions/` and list the known OpenTax
   issues above.
5. **Gaps the agents flagged:**
   - Schedule R based on age alone isn't sent.
   - Both spouses contributing to a traditional IRA: only the primary's is sent.
   - Several April enum option values aren't in the catalog and need checking
     against a real payload: relationship, months, W-2 box 12 codes, 1099-R
     codes, 1099-B adjustment codes, rental type, depreciation method/convention,
     and K-1 codes.
6. **Build the comparison step:** parse April's federal MeF XML, align it with
   OpenTax's `return.xml` by element (e.g. `AdjustedGrossIncomeAmt`), diff with
   a tolerance, and add the results to the summary. Use `not_comparable` lines
   to label expected differences. A scrubbed April XML sample is still needed.
7. **Optional:** save OpenTax PDF exports for manual review
   (`exportPdfCommand`).
8. **When committing,** stage only `opentax-compare/`. The user keeps unrelated
   app edits uncommitted.

## Conventions for further work

- Read `src/map/core.ts` first; its header comment states the policy.
- Use `r.take/num/str/bool` for every field you read. Use `r.onlyIfEmpty` for
  "unsupported unless empty".
- Ignore rules need a reason.
- Never edit `vendor/opentax`. Report OpenTax bugs as known issues.
- Check field names with `bun cli/main.ts node template <node> --full` before
  using them.
- OpenTax often rejects 0 for positive-only fields (use `registerOptionalZero`)
  and wants whole dollars in some places (round, and warn).
- After any change, run the typecheck and all fixtures. The two regression
  anchors above must not move.
