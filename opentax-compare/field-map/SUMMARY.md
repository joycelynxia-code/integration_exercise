# April DIY filer fields → OpenTax (TY2025)

Source: `april-diy-filer-profile-fields-2025.json`, the catalog of interview-writable
profile paths (2,584 questions, 2,356 unique profile paths, plus 51 questions with no
profile path). Each path was compared with the OpenTax input-node schemas at commit
`2cee555`.

The full table, one row per path, is in
[`april-to-opentax-field-map.csv`](april-to-opentax-field-map.csv). Columns:
`april_path, data_keys, label, status, opentax_node, opentax_field, transform, note, area`.
Every `opentax_field` was checked against `opentax node template <node> --full`.

## Status totals

| Status | Paths | Meaning |
| --- | ---: | --- |
| `mapped` | 122 | already sent by `src/mapper.ts` |
| `mappable` | 246 | OpenTax has a direct field; the mapper doesn't send it yet |
| `mappable_derived` | 148 | OpenTax takes it in another shape: an enum, a per-quarter or per-code split, an aggregation, or a computed value |
| `partial` | 113 | OpenTax covers part of it, or also needs facts April doesn't collect |
| `no_opentax_equivalent` | 103 | affects the federal return, but OpenTax has no input for it |
| `not_a_tax_input` | 274 | UI flags, uploads/OCR, PINs and IDs, contact details, consents, Pro-engagement data |
| `state_only` | 1,361 | state or locality returns only (OpenTax is federal-only) |
| `out_of_scope_entity_return` | 40 | `business_returns[*]` (1065/1120-S entity returns, not 1040 inputs) |
| **total** | **2,407** | 2,356 paths + 51 questions with no profile path |

By area (mapped / mappable / derived / partial / no equivalent / not an input / state / entity):

| Area | Rows | Mapped | Mappable | Derived | Partial | No equiv. | Not input | State | Entity |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Identity, household, dependents, payments (+ all-states, no-path questions) | 313 | 26 | 33 | 19 | 11 | 35 | 108 | 81 | 0 |
| Wages and other income | 148 | 22 | 29 | 12 | 13 | 24 | 48 | 0 | 0 |
| Schedule C business | 203 | 17 | 42 | 33 | 18 | 15 | 38 | 0 | 40 |
| Investments and retirement | 179 | 37 | 40 | 34 | 17 | 4 | 47 | 0 | 0 |
| Rentals and K-1 | 157 | 0 | 41 | 38 | 34 | 21 | 23 | 0 | 0 |
| Deductions and credits | 127 | 4 | 69 | 18 | 21 | 4 | 11 | 0 | 0 |
| State-only (classified by path) | 1,280 | | | | | | | 1,280 | |

So 394 federal paths (mappable + derived) can still be added to the mapper, and 216
(partial + no equivalent) can't be carried over in full. (The per-area table was taken
before dependents were added.)

Under strict coverage, a payload that uses any unmapped federal field fails with
`unmapped field <path>`. Nothing is dropped silently.

## What cannot be mapped

### 1. April collects it; OpenTax has no input (`no_opentax_equivalent`)

- **Alimony paid** (Schedule 1 line 19a/b: amount, recipient, SSN, divorce date). OpenTax
  only models alimony received.
- **Income with no source document:** jury duty pay (line 8h), hobby income (8j), prizes,
  gambling winnings without a W-2G. OpenTax only accepts these through a 1099-MISC/NEC or W-2G.
- **Digital-asset ordinary income and ESPP/stock-option income amounts.** OpenTax only
  has the digital-assets yes/no question.
- **Roth IRA contributions** (they affect the saver's credit and Form 5329) and the
  Form 8606 line 20 first-home exception.
- **Form 6781, Section 1256 contracts and straddles** (≈27 paths): the line 4 adjustments,
  elections A–D, the line 6 carryback, and Parts II and III. OpenTax takes only the account
  and net gain/loss.
- **Sales of business or rental assets and vehicles** (Form 4797 recapture) and the
  **§179 carryover**. OpenTax's asset inputs require that the asset was not disposed of.
- **Form 4562 Part V** listed-property and vehicle-policy questions.
- **K-1:** general vs. limited partner, and final K-1 (release of suspended passive losses).
- **1099-SA payer name and TIN.** QBI override amount. Overtime on Schedule C (OpenTax
  only takes overtime from W-2s).

### 2. OpenTax needs facts April doesn't collect (`partial`)

These are the gaps most likely to cause diffs, because OpenTax will refuse the
claim or compute it differently.

| Area | OpenTax also requires |
| --- | --- |
| Filers and dependents | SSN valid for employment, SSN issued before the due date, citizen/resident status for dependents. These gate the CTC/ODC and senior deduction; the mapper currently assumes true. Dependent gross income (April asks for earned income). |
| Estimated payments | amount and date per quarter (`f1040es`); April has one total |
| Extension payment | payment evidence (date, confirmation) |
| Tips / overtime (Schedule 1-A) | Treasury tipped-occupation code, FLSA non-exempt confirmation, review references |
| Car loan interest (Schedule 1-A) | lender, loan start date, vehicle type, US-assembly and lien attestations |
| Premium tax credit (1095-A) | monthly eligibility facts; MFS exception reason (abuse vs. abandonment) |
| EIC/CTC/AOTC disallowance (8862) | year disallowed, IRS notice reference, active-ban status |
| Vehicles (actual expense) | total miles (April has only business-use %), vehicle cost/method/life; per-business link |
| Depreciation, assets placed in service in 2025 | 100% business use, non-listed property, acquisition date, attestations. 27.5/39-year rental buildings are only accepted if placed in service before 2025. |
| Prior-year assets | §179 and accumulated depreciation as separate amounts; >50% business use |
| K-1 passive/nonpassive | participation review references; prior passive-loss carryover amount and evidence (April asks yes/no only) |
| K-1 box codes | only some box 17/20 codes are modeled; "other" amounts lose their character |
| S-corp basis (7203) | ledger evidence |
| IRA basis / conversions (8606) | prior Form 8606 and year-end statement as evidence; per-conversion records |
| Rollovers | rollover dates, destination, account |
| Foreign tax paid (1099-DIV/INT) | holding period, foreign-source amount, country code |
| SEP/SIMPLE | plan type (April has one amount) |
| HSA (8889) | 1099-SA box 2 earnings and box 3 code; dates for rollovers/excess withdrawals |
| Education credits (8863) | 1098-T box 5 scholarships |
| Energy credits (5695) | QMIDs for doors/windows/equipment, battery kWh, energy-audit facts |
| Noncash charity | 1098-C for vehicles; appraisal data for gifts over $5k |
| 1099-C | creditor name; insolvency amount for the exclusion |
| Prior-year state refund | gross refund (April stores the taxable part) |
| Standalone 1099-NEC/MISC | income route and business link or description |

### 3. Mappable, but not in the mapper yet (highest value first)

1. ~~Dependents~~: done (see the README).
2. **1099-DIV, 1099-OID, 1099-B / 8949, capital-loss carryover** (`schedule_d.line_6/14_carryover`).
3. **W-2 box 12**, standalone **1099-MISC/NEC**, **1099-G**, **W-2G**.
4. **Schedule C:** remaining expense lines (advertising, contract labor, legal, office, wages, benefits, interest), business name/EIN/address, SE health insurance, home office (simplified method).
5. **Schedule E rentals and K-1s** (`schedule_e`, `k1_partnership`, `k1_s_corp`).
6. **Deductions and credits:** itemized Schedule A lines, 1098-E, educator expenses, 1098-T (8863), child care (2441), HSA (8889), 1095-A, energy (5695), noncash charity items (8283).
7. **Payments:** estimated tax, the prior-year refund applied, extension payments.
8. **E-file identity:** IP PINs, prior-year AGI, self-select PINs (no tax effect; needed only for a filing-ready XML).

## Mapper fixes from this review

- **Fixed:** the ignore rule `elections_and_disallowances.localities.**` also hid
  `localities.federal.refund_applied_from_last_years_tax_refund`, which is a federal
  payment. It is now limited to `all_states` and `state_*`.
- **Fixed:** 1099-R box 11 is a DATE question in April. The mapper now takes the year
  from either a date or a bare year.
- **Fixed:** the Schedule C owner now comes from `business_owner_or_signer._id`.
  Previously it was the taxpayer unless a statutory W-2 linked the business.
- **Open:** the digital-assets answer is hardcoded to "No". April's
  `household.tax_situation_indicators.is_sale_of_virtual_currency` covers sales but
  not receiving digital assets as income.
- **Open:** Schedule C accounting method and material participation are hardcoded
  (cash / yes) in the mapper, but April does collect both
  (`schedule_c_businesses[*].accounting_method` and `.is_material_participation`).
  They should be mapped.

## Caveats

- April's catalog has no option lists for several enums (W-2 box 12 codes, 1099-R
  distribution codes, 1099-B/8949 boxes and adjustment codes, rental property types,
  depreciation method/convention, K-1 codes). Those enum translations are unverified.
- The 1,280 state paths were classified mechanically: by `localities.state_xx` or
  `other_state_adjustments_or_info.state_xx` in the path, a state-prefixed data key, or
  state/locality boxes. The 71 `all_states` paths were reviewed one by one, and none
  affects the federal return.
- Regenerate the CSV after changing `parts/*.json` with `python3 -I field-map/build.py`.
