# Business (Schedule C) — assumptions, reroutes, not-comparable items

Module: `src/map/business.ts`. `B` = `profile.form_staging_data.schedule_c_businesses[*]`.

## Assumptions (r.assume)
- `B.accounting_method` missing → `schedule_c.line_f_accounting_method = "cash"`.
- `B.is_material_participation` missing → `line_g_material_participation = true`.
- `B.home_business.*` → `home_office_method = "simplified"` ($5/sq ft, 300 sq ft cap); April collects no Form 8829 expenses. Total sq ft below office sq ft is sent as the office sq ft (warning).
- `B.depreciation.assets[*]` placed in service before 2025 → `schedule_c.prior_year_assets[]`: special (bonus) allowance = 0; `prior_depreciation` = accumulated − §179, capped at basis (a fully bonused asset therefore deducts 0).
- `B.depreciation.assets[*]` placed in service in 2025 → `form4562.current_year_inventory.assets[]`: acquired on the placed-in-service date, original use, not ADS / self-constructed / long-production, bonus not elected out (100% bonus after 2025-01-19), review attestations "april:assumed". Line 22 per business (OpenTax's own `calculateCurrentYearInventory`) is sent as `schedule_c.line_13_depreciation`.
- Non-default MACRS method on a 2025 asset → class-wide `method_election`.
- 2025 §179 (`elected_section_179_amt`) → `section179_election` with the business-income limit assumed not to bind.
- Asset `business_use_percent` missing → 100.
- Vehicle `date_placed_in_service` missing → Jan 1 of the tax year.
- `B.depreciation.vehicles_actual_expenses[*].business_use_percent` → `auto_expense.business_miles = pct × 100`, `total_miles = 10,000` (April collects the % only).
- Several Schedule Cs with vehicles: OpenTax's `auto_expense` folds into line 9 only with one Schedule C, so each vehicle's result (standard 0.70 × business miles, or actual costs × business share) is added to its own business's `line_9_car_truck_expenses` (same tax effect).
- `B.f1099misc_forms[*].paid_to_attorney_amt` → all retained fees (`box10_attorney_fee_receipts` = proceeds, client funds 0).
- `B.health_insurance.health_insurance_premiums_paid_amt` → `self_employed_health_insurance.items[]`; no employer-plan-eligible months, no Marketplace PTC overlap.
- `B.health_insurance.sep_simple_contributions_amt` → `sep_retirement` with `plan_type = SEP` (plan type not collected; OpenTax applies only the annual SEP cap without net SE comp).

## Reroutes / design choices
- Nested `B.f1099nec_forms[*]` / `B.f1099misc_forms[*]`: April line 1 is authoritative. A form is sent only when it has withholding (or a golden-parachute excise). Its receipts go as `for_routing / *_routing = schedule_c` + `schedule_c_business_reference`, which OpenTax treats as "already included in line 1" (validated, never added). That needs a cash-basis business whose line 1 covers the 1099 total; otherwise the form is sent with box 4 only (warning). Box 4 → 1040 line 25b.
- `B.income_statement.expenses.other_expenses[*]` → `part_v_other_expenses[]` only; `line_27b_other_expenses` is not sent (OpenTax adds both).
- `B.qualified_business_income_deduction_info.qbi_category`: specified service → `qbi_specified_service = true`; qualified trade / `NONE` → omitted.
- `B.is_schedule_c_filed_last_year` (label "Did you start this work in the tax year?") → `line_h_new_business` as is.
- Line E address sent only when `is_work_and_home_same_address` is not true and the address is complete.
- Statutory-employee W-2 link (line 1 includes box 1) is unchanged.

## Not comparable (r.notComparable)
- `B.depreciation.assets[*].date_of_disposition / sales_price_amt / additions_to_basis_and_sales_expense_amt` → Form 4797 (schedule1_line4, line8, line11); the disposed asset is not sent (schedule1_line3, line8, line11, line23).
- `B.depreciation.vehicles_actual_expenses[*]` sale fields → Form 4797.
- Vehicle depreciation / §179 (`cost_of_asset_amt`, `elected_section_179_amt` > 0; also method/life/convention/accumulated) → no vehicle depreciation engine (Schedule C lines).
- Asset rows OpenTax cannot take: prior-year ≤ 50% business use (ADS), prior-year non-table method, real property not S/L-MM, 2025 listed property, 2025 < 100% business use, 2025 27.5/39-year property, or the inventory rejected (e.g. MFS §179, elections across both spouses).
- `B.depreciation_carryover_disallowed_deduction_prior_year` → no §179 carryover input.
- `B.qualified_tips_amt`, `B.qualified_overtime_amt` → line13b, line15.
- `B.qualified_business_income_deduction_info.qbi_income_amount` non-zero, or `qbi_category = not_qbi` → line13a.
- `B.f1099misc_forms[*].nonqualified_deferred_comp_amt` → line8, line23 (needs §409A review).
- 1099 withholding with no 9-digit payer TIN → line25b; golden parachute without a routable box 1 → line23.
- SE health insurance with more than one Schedule C → schedule1_line17, line10, line11 (premium-only Form 7206 needs exactly one profitable Schedule C). With one business and no (rough) profit it is not sent (deduction would be 0; warning).
- Home office with no business square footage.

## Ignored (no tax effect)
- `B.depreciation.is_maintains_written_policy_*`, `is_meets_demonstration_requirements`, `is_more_than_five_vehicles`, `is_treats_all_use_by_employees_as_personal_use` (Form 4562 Part V Sec. C; read).
- `B.depreciation.vehicles_actual_expenses[*].business_use.is_five_percent_owner_or_related_person` (IGNORE rule).
- `profile.business_returns[*].**` (IGNORE rule: entity return, not a 1040 input).
