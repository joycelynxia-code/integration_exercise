# deductions_credits: assumptions, reroutes, not-comparable items

Module: `src/map/deductions_credits.ts`. One line per item: April path → OpenTax field.

## Schedule A (single `schedule_a` node, owned here)

- Any `schedule_a` an earlier area emits (e.g. wages_income's gambling losses, line 16) is merged into this module's node, so one `schedule_a` is sent.
- `profile.primary.deductions.other_state_local_tax_amt` → `schedule_a.line_5a_other_state_income_tax`: assumed to be state/local income tax paid beyond W-2 withholding (estimates, prior-year balance), not sales tax. OpenTax applies the $40,000 SALT cap.
- `profile.primary.deductions.home_mortgage_interest_amt` → `schedule_a.line_8a_mortgage_interest_1098`: assumed to be Form 1098 interest on qualified acquisition debt within the $750,000 limit.
- `profile.primary.deductions.gambling_losses_amt` → `schedule_a.line_16_other_deductions`, limited to winnings. wages_income reads it. This module reads it only if no earlier area did, and then caps it at W-2G winnings.
- `profile.{primary,spouse}.charity.gifts_by_cash_check_amt` → `schedule_a.cash_contributions_to_50_percent_organizations`: assumed to go to 50%-limit organizations.
- `profile.{primary,spouse}.charity.gifts_not_by_cash_check_amt` → `schedule_a.noncash_contribution_items[]` (category `noncash_50`), sent only when there are no itemized gifts. When both exist, the items are used and a warning is raised.
- `profile.primary.charity.noncash_contributions[]` → `f8283.section_a_items[]` (OpenTax feeds them to Schedule A): `charitable_limit_category = noncash_50` and `is_capital_gain_property = false` are assumed. An FMV over $5,000 raises a warning (it should be in Section B).
- `…noncash_contributions[].vehicle_identification_number` → `f8283.section_a_items[].is_vehicle / vehicle_vin` when FMV ≤ $500. **Not comparable** when FMV > $500 (Schedule A line 12). The Form 1098-C acknowledgment isn't collected, so that gift isn't sent.
- `…noncash_contributions[].fmv_method / donor_acquisition_description / property_description`: April enums are parsed leniently. An unrecognized value fails the case.

## Adjustments

- `profile.{primary,spouse}.educator_expense_deductions.educator_expenses_amount` → `educator_expenses.educator1/2_expenses`: the filer is assumed to meet the 900-hour K-12 test. Spouse expenses are deductible on MFJ only.
- `profile.{primary,spouse}.student_loans.f1098e_form.student_loan_interest_paid` → `f1098e.box1_student_loan_interest`, `borrower_tin` = synthetic SSN. The lender isn't collected.
- `profile.primary.other_deductions_and_credits.car_loan_interest_deduction[]` → `schedule1a.vehicle_loans[]`: `qualified_interest_paid = total − business_interest_amt`. These are assumed: taxpayer is the original borrower, loan originated on the purchase date, first lien, purchase proceeds only, new car assembled in the US, under 14,000 lb, more than half personal use. The lender and record references are placeholders. A purchase before 2025 is not sent (warning). The loans merge into a `schedule1a` that an earlier area emitted.

## Education credits (Form 8863)

- `profile.form_staging_data.educational_expenses[]` → one `f8863` per student, with `filing_details.institutions[]` and an expense workpaper per school.
- Credit type is AOTC when April's answers allow it (not claimed 4 years, at least half-time, not completed 4 years, no felony), otherwise LLC.
- `…payment_qualified_education_expense_amount` → adjusted expenses, workpaper `paid_tuition_required_fees` and `form1098t_box1_payments`. Assumed: box 5 scholarships 0, no refunds, no other tax-free assistance, paid 2025-08-15 from one account (payment inventory).
- `…is_received_f1098t = false` → `missing_1098t_exception` (`required_but_not_received`). Assumed: requested 2026-02-15, full cooperation, degree program, academic period starting 2025-08-15.
- `…is_prior_year_1098t_with_box7_checked = true` → `prior_year_1098t_source`, with the 2024 box 1 assumed to be 0. Needs the school EIN.

## Child & dependent care (Form 2441, `form2441.filing_details`)

- `profile.primary.cdcc_child_dependent_care_credit.caregivers[]` → `care_providers[]`. Individual providers get synthetic SSNs `401-23-9001`, `-9002`, and so on. The real SSN is read but never sent.
- `profile.form_staging_data.cdcc_child_dependent_care_credit[]` → `qualifying_people[]`, with dependents' synthetic SSNs.
- Earned income = the owner's W-2 box 1. A filer with a Schedule C is assumed to have earned income at least equal to the care expenses, because net SE earnings aren't known before OpenTax runs.
- W-2 box 10 benefits: `dependent_care_plan_limit` is assumed to be the statutory $5,000 ($2,500 MFS), with no carryover or forfeiture. Per-person credit expenses are reduced by the excluded benefits (Form 2441 lines 28–30).
- `tax_liability_limit` (line 10) is sent as non-binding (999,999,999). The Credit Limit Worksheet needs line 18 tax, which isn't available before OpenTax runs. Line 22 still floors at 0.
- MFS: lived apart from the spouse for the last 6 months is assumed (`mfs_eligibility_met`).
- `profile.flow.credits.childcare.is_working_or_looking_for_work_all_year` is ignored (`profile.flow.**`). Form 2441 uses earned income.

## HSA (Form 8889)

- `profile.{primary,spouse}.health_medicare_savings_accounts` → `form8889`. The taxpayer's HSA is at the top level and the spouse's goes in `spouse_hsa`; if only the spouse has one, it goes at the top level.
- Assumed: last-month rule not elected. `age_55_or_older` comes from the date of birth, and `married_at_year_end` from whether there is a spouse.
- `enrolled_medicare` months → null coverage + `medicare_enrollment.first_ineligible_month`.
- `f1099sa[].gross_distribution` → `form1099_sa_distributions[]` with code 1 assumed (no box 2). A taxable remainder gets `exception_qualified_taxable_amount = 0`.
- **Not comparable** (schedule2 line 17c): an owner aged 65+ with a taxable distribution. The 20% additional tax does not apply, but OpenTax needs dated age-65 evidence.
- `excess_contributions_withdrawn_amount` → `timely_excess_withdrawal`, from the 1099-SA with the same amount, sent as code 2 with earnings 0. **Not comparable** if no 1099-SA matches, or if other distributions, a rollover or qualified medical expenses are present (OpenTax supports the code-2 route only alone).
- `rolled_over_contribution_amount` → `hsa_excluded_distributions.rollover`, linked to a code-1 1099-SA. Assumed: dates 2025-06-01 → 2025-06-15, same beneficiary, first rollover in 12 months.
- `qualified_medical_expenses_paid_from_h_s_a` is capped at net distributions, with a warning.
- Two HSAs with family months: the family limit is split equally (`allocated_family_limit`). **Not comparable** if the spouses' family months differ and they are not both eligible all year (only the taxpayer's HSA is sent).
- `f1099sa[].input_form_addressing_info.issuer.*`: read but not sent. OpenTax 1099-SA rows have no payer fields.

## Premium tax credit (1095-A)

- `profile.primary.ptc_premium_tax_credit.f1095a_forms[]` → `f1095a` monthly arrays plus annual totals. Issuer and policy number are placeholders (`APRIL1095A<n>`). Recipient = taxpayer, and covered individuals = the whole tax family.
- Monthly eligibility evidence is assumed for every month: enrolled, lawfully present, no other MEC or affordable employer offer, share of premium paid on the 1st of the month. Column B is taken as the Marketplace SLCSP (no-APTC months get `slcsp_corrections` with basis `no_aptc`).
- A statement with APTC in only some months is sent as two policies, one for the APTC months and one for the no-APTC months. Amounts are unchanged.
- `is_qualifying_ptc_mfs_exceptions` (MFS only) → `general.ptc_mfs_status`. Yes → `domestic_abuse` basis, living apart, first exception year, family-only policy. No → `no_exception`.

## Energy credits (Form 5695)

- Part I costs → `f5695.*_cost`, with `part_i_home_address` = the return address. `is_qualifying_battery_storage` = yes → `battery_storage_kwh_capacity = 3` (the actual kWh isn't collected).
- Fuel cell → `fuel_cell_*`. Assumed: installed at the return address, not jointly occupied.
- Section A (windows, doors, insulation) and Section B (improvements) are itemized. Eligibility answers of yes are assumed to mean: main home in the US, original user, 5-year use, not a new home, placed in service at the return address. A "no" answer with costs is not sent (warning).
- QMIDs missing or invalid, and the aggregate "other costs" amounts (one row each), use the placeholder QMID `Z9Z9`.
- `improvement_type`: `WATER_HEATER` → gas/propane/oil `water_heaters`, `ELECTRIC_GAS_WATER_HEATER` → `heat_pump_water_heater`. An unknown type fails the case.
- Home energy audit: assumed to be done by a certified auditor with a written report, at the main home.

## OpenTax limitations (not worked around)

- With a Form 5695 **Part I** credit and a CTC/ODC, OpenTax's Schedule 8812 needs Credit Limit Worksheet B, and it does not derive it. The case ends `opentax_incomplete` (f8812).
