# wages_income: assumptions, reroutes, not-comparable items

Module: `src/map/wages_income.ts`. Fixtures: `fixtures/wages_income-*.json`.

## Assumptions (OpenTax needs a fact April does not collect)

- W-2 qualified tips (`jobs[*].w2_info.qualified_tips_amt`) → `w2.qualified_tips_box14_review` plus a box 14 entry "Qualified tips (April)" for the amount, rounded to whole dollars. Treasury tipped occupation code 101 is assumed. `box14b_tipped_code` is not sent, so Form 4137 tips are not also claimed as qualified tips.
- W-2 qualified overtime (`jobs[*].w2_info.qualified_overtime_amt`) → `w2.flsa_overtime_review.employer_statement.qualified_overtime_premium`, rounded to whole dollars. Assumed: April's amount is the FLSA premium, the employee is FLSA non-exempt, and the employer furnished a 2025 statement.
- Schedule 1-A (tips/overtime) → `schedule1a.senior_zero_exclusions_review`: no §933, Form 2555 or Form 4563 exclusions. schedule1a can only be sent once, so the review is merged into an existing schedule1a node when there is one.
- Form 4137 (`jobs[*].w2_info.unreported_tips_amt`) → `form4137.forms[].employers[].tips_received` for each W-2 employer, with `tips_reported = 0`.
- Tips under $20 a month (`profile.{primary,spouse}.jobs.non_fica_tips_amt`) → `form4137.forms[].below_20_tip_months[]`. The yearly total is spread evenly over months (each under $20, at most 12 per employer) at the filer's W-2 employers, filling the first employer first. The amount is also added to that employer's `tips_received`.
- Standalone 1099-MISC box 3 (`f1099misc_forms[*].manual_entry.amount`) → `f1099m.box3_other_income` with `box3_other_income_routing = other_income` and description "Other income (April 1099-MISC box 3)", which goes to Schedule 1 line 8z.
- 1099-MISC box 15 (`nonqualified_deferred_comp_amt`) → `f1099m.box15_nqdc` with `box15_409a_review.included_in_box3 = true` and `interest_amount = 0`.
- 1099-MISC box 8 and 1099-G box 6 are rounded to whole dollars, which OpenTax requires. A warning is given when cents are dropped.
- Standalone 1099-NEC (`f1099nec_forms[*].nonemployee_compensation_amt`) → `f1099nec.box1_nec` with `for_routing = schedule_1_line_8j`. This treats it as nonbusiness income with no SE tax, because April files it under other income and doesn't link it to a business. Schedule C businesses with nested 1099-NECs are handled by the business module.
- A payer TIN that is missing or invalid on a 1099-MISC, 1099-NEC, 1099-G or W-2G is replaced with the placeholder `000000000` (W-2G: `00-0000000`), with a warning.
- 1099-G box 6 (`taxable_grants`) is treated as nonbusiness (`box_6_schedule1_nonbusiness_reviewed = true`).
- Prior-year state refund (`profile.primary.government_payments.prior_year_taxable_refund_amt`) → a synthetic `f1099g`. April's taxable amount is sent as both `box_2_state_refund` and `box_2_taxable_recovery_verified_amount`, with `box_2_prior_year_itemized = true`.
- Canceled debt (`profile.{who}.other_income.cancellation_of_debt.income`) → a synthetic `f1099c` with creditor "April: …", no interest and property not transferred. It is taxable unless `discharge_type` is set.
- `discharge_type`: CHAPTER_11 → `exclusion_type = bankruptcy`, which wins if both are chosen. INSOLVENT → `insolvency`, with `insolvency_amount` = the debt (insolvent by at least the debt), so the whole debt is excluded. The spouses' excluded debts are sent as one item, because OpenTax's Form 982 takes a single exclusion.
- Alimony received → `alimony_received`, with `agreement_reference = april:<path>` and `post_2018_modification_excludes_alimony = false`. If the agreement date is missing, 2018-12-31 is assumed, because April labels the amount taxable. A post-2018 date with a taxable amount gives a warning (OpenTax won't tax it).
- Gambling losses (`profile.primary.deductions.gambling_losses_amt`) → `schedule_a.line_16_other_deductions`, limited to W-2G winnings plus gambling winnings without a W-2G (IRC §165(d)). They are merged into an existing schedule_a if there is one.

## Reroutes (no OpenTax input; same tax effect)

- Jury duty pay (`other_income.jury_duty_pay.income`) → a synthetic 1099-MISC box 3 `other_income`, on Schedule 1 line 8z instead of 8h. Total income is the same.
- Prizes and awards (`other_income.prize_income.income`) → a synthetic 1099-MISC box 3 `prizes_awards` (Schedule 1 line 8i).
- Hobby income (`other_income.hobby_income.income`) → a synthetic 1099-NEC `schedule_1_line_8j` (line 8j, no SE tax).
- Gambling winnings without a W-2G (`other_income.gambling_income.income`) → a synthetic W-2G (Schedule 1 line 8b).
- ESPP/stock-option income (`other_income.espp_income_amt`, positive) → a synthetic 1099-MISC box 3 `other_income` (line 8z).
- Digital-asset ordinary income (`other_income.digital_assets_ordinary_income_amt`, positive) → a synthetic 1099-MISC box 3 `other_income`, on line 8z instead of 8v. Total income is the same.
- Synthetic forms use payer TIN `000000000` and `source_document_reference = april:<path>`.

## Not comparable (no OpenTax input)

- Alimony paid (`profile.{who}.alimony_payments.alimony_payment_items[*].alimony_paid`, pre-2019 or undated agreement) affects schedule1_line19a, line10_adjustments, line11_agi, line15_taxable_income and line24_total_tax. Alimony paid under a post-2018 agreement isn't deductible, so it only gives a warning. The recipient's name, SSN and state are ignored and never sent.
- Nontaxable Medicaid waiver payments (`other_income.nontaxable_medical_caregiver_amt`) affect line1d_medicaid_waiver, line1z_total_wages, schedule1_line8s, line27_eitc and line28_actc.
- Negative ESPP or digital-asset income (losses) affect schedule1_line8z, line8_other_income, line9_total_income and line11_agi.
- Tips under $20 a month that can't be placed on Form 4137 (no W-2 employer, or more than $19.99 × 12 per employer) affect line1c_unreported_tips, line9_total_income and line11_agi.
- Unreported tips at a W-2 with no employer name or EIN affect line1c_unreported_tips and schedule2_line5.
- W-2 qualified tips on a statutory-employee W-2 or a W-2 with no EIN affect schedule1a_tips, line13b_schedule1a and line15_taxable_income.
- Qualified overtime that can't be claimed (MFS, statutory employee, or no EIN) affects schedule1a_overtime, line13b_schedule1a and line15_taxable_income.
- 1099-MISC box 15 that is not included in box 3 (or isn't whole dollars) affects schedule2_line17h, line23_other_taxes and line24_total_tax.

## Errors (invalid data, fail the case)

- Unrecognized W-2 box 12 code, or code TP/TT on a 2025 W-2.
- Unrecognized `discharge_type` or `is_alimony_income` value.
- 1099-NEC box 3 greater than box 1; a 1099-MISC with no payer name; a W-2G with winnings but no payer name.
