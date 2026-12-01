# investments_retirement: assumptions, reroutes, not comparable

Module: `src/map/investments_retirement.ts`. Paths are relative to `profile.`;
`FSD` = `form_staging_data`. One line per item: April path → OpenTax field.

## Assumptions (facts OpenTax needs that April does not collect)

- `FSD.interest_income.f1099int_forms[].bond_premium_amt` → `f1099int.box11` + `elect_bond_premium_amortization = true` (§171 election assumed).
- `FSD.interest_income.f1099int_forms[].market_discount_amt` → `f1099int.box10`; OpenTax adds it to interest (§1278(b) current inclusion assumed).
- `FSD.interest_income.f1099oid_forms[].acquisition_premium_amt` → `f1099oid.box6_acquisition_premium`, `box6_applies_to = taxable_oid` (tax-exempt only when box 1 is empty and box 11 > 0).
- `FSD.interest_income.f1099oid_forms[].tax_exempt_oid_amt` → `f1099oid.box11_tax_exempt_oid`, `box11_pab_oid = 0`.
- `FSD.dividend_income.f1099div_forms[].foreign_tax_paid_amount` → `f1099div.box7`, `holdingPeriodDays = 61`, `foreign_tax_without_form1116 = true` (all passive, payee-statement income; 61 days passes the 16-day foreign-tax and 45-day §199A tests).
- `FSD.retirement.f1099r_forms[].is_rolled_over` / `non_backdoor_rollover_amt` (IRA) → `rollover_code G|X` + `ira_rollover` evidence: traditional → traditional IRA (IRA code G → qualified plan), distributed 2025-01-15, completed 2025-02-15, `last_ira_to_ira_rollover_on = null`, not inherited, not an RMD, synthetic account `april-f1099r_forms[i]` and registration reference.
- `FSD.retirement.f1099r_forms[].non_backdoor_rollover_amt` = 0 with `is_rolled_over` → whole (unconverted) distribution rolled over (`G`).
- Partial IRA rollover with box 2a ≠ gross → box 2a sent as undetermined (OpenTax requires gross or undetermined).
- `FSD.retirement.f1099r_forms[].backdoor_roth_amt` < gross → split into `#converted` and `#distributed` items; box 2a prorated by amount; withholding, box 3 and state amounts stay on the unconverted item.
- `{primary,spouse}.retirement.form_8606.traditional_iras_basis_amt` + `plan_contributions.year_end_trad_ira_amt` → `f1099r.prior_ira_basis`, `year_end_ira_value`, `form8606_distribution_evidence` (prior-year Form 8606 line 14 = April's basis, 12/31 statement = April's year-end value, no other IRA distribution, no current nondeductible contribution). Integers.
- `{primary,spouse}.retirement.form_8606.ctyplus1_contribution_amt` → not sent; assumed already inside `traditional_ira_amount` (warning).
- `{primary,spouse}.retirement.plan_contributions.{trad,roth}_py_excess_contributions_amt`, `{trad,roth}_excess_withdrawn_amt`, `year_end_{trad,roth}_ira_amt` → `form5329.owner_entries[].excess_traditional_ira / excess_roth_ira / *_ira_value`. Line 16 = max(0, PY excess − unused room − taxable IRA distributions − withdrawn) + contribution over the limit; line 24 = max(0, PY excess − unused room − withdrawn) + Roth contribution over the remaining limit. Limit $7,000 ($8,000 at 50+); compensation ≥ limit; Roth contribution not reduced for MAGI.
- `{primary,spouse}.retirement.sep_simple_qualified_plan_deductible_amount` → `sep_retirement` `plan_type = SEP`, `sep_contribution` (no net SE compensation, so OpenTax caps only at the SEP maximum).
- `primary.capital_gain_loss.investment_exp.*` → `form4952.other_investment_property_*`, `investment_expenses`: April's line 4/5 totals sent as manual amounts (1099s not flagged `investment_property_for_form4952`), `*_excludes_sourced_k1 = true`, `amt_refigure` all zero (AMT = regular).
- `primary.capital_gain_loss.schedule_b.*` → `schedule_b_part_iii.foreign_trust_question = false` (not asked). A spouse "Yes" to foreign accounts makes the return's answer Yes.

## Reroutes (same tax effect through another OpenTax input)

- `FSD.retirement.f1099r_forms[].is_backdoor_roth_rollover` / `backdoor_roth_amt` → converted part sent as a plain IRA distribution (no `rollover_code C`). OpenTax's code C puts box 2a on line 4b like a plain distribution, and its Form 8606 output fails without a same-owner nondeductible contribution.
- `FSD.retirement.f1099r_forms[]` non-IRA rollover with an early code (1/J/S) → box 2a reduced by the rolled amount, no `rollover_code` (OpenTax's Form 5329 line 1 otherwise taxes the rolled part at 10%). Line 5b is unchanged.
- `FSD.interest_income.f1099int_forms[].foreign_tax_paid_amount` → synthetic zero-dividend `f1099div` (`april:f1099int_forms[i]:foreign-tax`) with `box7` and the no-Form-1116 election. Same Schedule 3 line 1; OpenTax's 1099-INT path needs full Form 1116 facts and can't mix with the DIV election.
- `primary.capital_gain_loss.investment_exp.disallowed_prior_year_interest_expense_amt` → added to `form4952.investment_interest_expense` (line 1, not line 2). Line 3 and AMT are the same; line 2 needs the filed 2024 Form 4952, PDFs and acknowledgment.
- `{primary,spouse}.retirement.form_8606.basis_conversions_rollovers_amt`, `plan_contributions.py_conversions_nontaxable_amt`, `form_8606.fthb_expenses_amt` → added to `f1099r.roth_prior_contribution_basis` on the owner's code-J 1099-R. Same taxable amount as Form 8606 lines 20/24.

## Not comparable (April data OpenTax can't take)

- `{primary,spouse}.retirement.plan_contributions.roth_ira_amount` → no input. Lines `schedule3_line4`, `line20` (saver's credit).
- Both spouses have `traditional_ira_amount` → `ira_deduction_worksheet` is one per return; the primary's goes in, the spouse's does not. Lines `schedule1_line20`, `line10`, `line11`, `line15`, `schedule3_line4`.
- IRA basis not applied (box 2a taxed as reported) when: more than one traditional IRA item for the owner; the owner contributed this year; the other spouse's contribution may be nondeductible (someone covered by a plan) or already carries basis; another taxable IRA item is on the return (OpenTax's 1099-R and Form 8606 line 4b collide); or the item has a QCD. Lines `line4b`, `line11`.
- Roth conversion when the owner has IRA basis or a current traditional contribution → nontaxable part (Form 8606 lines 11/17) not computed. Lines `line4b`, `line11`.
- Foreign tax (INT + DIV) over $300 ($600 MFJ) → not sent; Form 1116 facts not collected. Lines `schedule3_line1`, `line20`, `line22`, `line24`.
- `FSD.retirement.f1099r_forms[].qcd_amt` on a non-IRA item, or on an IRA item that is also rolled over → not sent. Lines `line4b`/`line5b`, `line11`.
- More than one code-J 1099-R for an owner with Roth basis → basis not applied. Lines `line4b`, `line11`.

## Ignored

- Form 6781 / Section 1256 questions (`section1256_*`, `belongs_to`, `components_*`, `straddles_*`, `unrecognized_group_*`, `foreign_treated_as_ordinary_amt*`, `form_1099b_other_*`, `hedging_transaction_amt*`, `mixed_straddle_*`, `net_section_1256_carryback_amt`, elections) and `dependent_ip_pin` / `dependent_with_ip_pin`: the DIY catalog shows no `writes_to_profile`, so they never reach the payload.
- `IGNORE` rules: 1099 `uploaded_document`, state `localities`, 1099-R `pension_type`, 1099-B PDF attachments, state capital-loss carryovers, state interest and retirement adjustments, SSA-1099 state type.

## Known OpenTax gaps seen in fixtures

- Form 8880 line 4 (distributions received) is not subtracted: OpenTax gives a saver's credit even when the contributor took IRA/plan distributions.
- MeF export refuses a manual-amount Form 4952 ("needs a source-reconciled investment-income route"); `return.json` is unaffected.
