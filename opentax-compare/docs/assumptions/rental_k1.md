# rental_k1 — assumptions, reroutes, not-comparable items

Module: `src/map/rental_k1.ts`. Paths are under `profile.form_staging_data.`
(`SE` = `schedule_e_items[*]`, `K1` = `k1_related.k1_forms[*]`).

April does not publish option values for `SE.rental_type`, depreciation
life/method/convention, `K1.k1_type` or K-1 codes. They are parsed leniently
(case/punctuation-insensitive, word and digit forms); an unrecognized value
fails the case.

## Assumptions (OpenTax needs a fact April does not collect)

- `SE.participation_type` empty → active participation, `schedule_e.activity_type = A`.
- `SE.is_realtor_material_participant = true` → `activity_type = C`; the real-estate-professional answer is trusted (no hours records).
- Royalty property (`rental_type` → 6) → `activity_type = D` (nonpassive portfolio).
- `SE.income.income_amt` is total rents/royalties and already includes the property's 1099-MISC amounts (warning if the 1099s exceed it).
- `SE.f1099_forms[*].rent_amt` → `f1099m.box1_rents` (`routing = schedule_e`). OpenTax ignores passthrough rents when a property row exists, so there is no double count. The form carries `box4_federal_withheld`.
- `SE.f1099_forms[*].royalties_amt` is not sent on `f1099m`. OpenTax rejects unlinked box 2 alongside property rows, and the property's `royalties_income` already carries it.
- A 1099-MISC on a jointly owned rental is issued to the primary (`recipient_tin`).
- `SE.is_f1099_payments_made` empty → No. If payments were made and `is_f1099_filed` is empty → Yes.
- `SE.prior_year_loss_carryover_amt` → `prior_unallowed_passive_operating` plus `prior_year_8582_source` (2024, Part VII column (c) = April amount, reference `april:schedule_e_items[i].prior_year_loss_carryover_amt`). For type A, `prior_passive_losses_active_when_incurred = true`.
- `SE.expenses.other_expenses`: more than 6 rows → rows 6 and later are combined (OpenTax maximum is 6).
- `SE.depreciation.assets[*]` placed in service before 2025 → `schedule_e.prior_year_assets[]`:
  - `prior_depreciation` = accumulated − section 179. April's accumulated amount includes 179. Prior bonus is assumed to be 0.
  - An empty method → GDS default (27.5/39-yr S/L; 3–10 yr 200DB; 15–20 yr 150DB). An empty convention → MM for real property, HY otherwise.
  - An empty business-use % → 100.
  - `additions_to_basis_and_sales_expense_amt` on an unsold asset is added to its basis.
- Actual-method rental vehicle: business-use % → `business_miles = pct × 100` of `total_miles = 10,000`.
  - `auto_loan_interest_paid_amt` → `actual_expenses.other`.
  - `personal_property_taxes_paid_amt` → `actual_expenses.registration`.
  - Both are prorated by business use.
- Vehicle placed-in-service date empty → "unknown" (informational in OpenTax).
- K-1 passive status (`eic_passive_activity_review`):
  - Box 1 is nonpassive if `K1.is_material_participation`, else passive.
  - Boxes 2–3 are always passive (not a real-estate professional).
  - The partnership is not publicly traded.
  - Statement/workpaper references are `april:k1_forms[i]`.
- `K1.beginning_date` / `end_date` are informational. The K-1 is sent as a TY2025 source, with a warning if the period does not end in 2025.
- `K1.qualified_business_income_deduction_info.qbi_income_amount` empty → box 1, or the code Z (1065) / V (1120-S) `other_information` row.
- `K1.credits` code K → disabled-access credit. It is subject to the passive limit exactly when there is no material participation.
- `K1.other_income_loss`, sent with review references `april:k1_forms[i]`:
  - Partnership code E (COD): fully taxable, no §108, not on a 1099-C.
  - Partnership and S-corp code J: fully taxable recovery.
  - Partnership code K (gambling): nonbusiness, no W-2G overlap.
- S-corp box 1 loss → `form7203_stock_loss_ledger`. It applies only when all of the following hold:
  - the owner materially participated;
  - it is the only S-corp K-1;
  - only box 1 is reported;
  - shareholder basis is code A only (assumed to mean beginning stock basis);
  - there is no prior carryover.

  The route also asserts original shareholder, one stock block, no other basis changes, no debt, and no at-risk/passive limit.
- S-corp boxes 2–3 losses are assumed to be within stock basis.
- K-1 type TRUST/ESTATE → `k1_trust` with `entity_type = trust`, using the 1041 boxes (1 interest, 2a/2b dividends, 3 ST, 4a LT, 6/7/8 business/rental). Positive box 6–8 income gets one `box6_8_activity_statement` row per box.

## Reroutes

- Rental vehicle parking/tolls (`vehicles_*[*].business_use.parking_tolls_and_fees_amount`) → `schedule_e.expense_other_lines[]` "Vehicle parking and tolls", at the full amount. `auto_expense` has no field for them, and they are deductible on top of either method.

## Not comparable (read, not sent; the named 1040 lines will differ)

- `SE.depreciation.assets[*]` placed in service in 2025: OpenTax's `form4562 current_year_inventory` is Schedule C-only (its MeF reconcile rejects Schedule E), and 27.5/39-yr property is not accepted. Schedule E line 18, lines 8 and 11.
- `SE.depreciation.assets[*]` with `date_of_disposition` / `sales_price_amt`: Form 4797 and disposition-year depreciation. Lines 7, 8, 11.
- Asset business use ≤ 50% (ADS). Lines 8, 11.
- `SE.is_disposed_of_this_year`: needs `passive_property_sales` with §469(g) evidence. Form 4797/8582, lines 7, 8, 11.
- `SE.depreciation_carryover_disallowed_deduction_prior_year` (§179 carryover). Lines 8, 11.
- `SE.prior_year_loss_carryover_amt` on a type C/D property. Lines 8, 11.
- Actual-method vehicle depreciation (`cost_of_asset_amt`, `elected_section_179_amt`, `accumulated_depreciation_amt`, life, method, convention): `auto_expense` takes only a precomputed amount. Lines 8, 11.
- Vehicle sale (`date_of_disposition`, `sales_price_amt`, `additions_to_basis_and_sales_expense_amt`). Lines 8, 11.
- Rental vehicles with more than one rental property: `auto_expense` posts to exactly one Schedule E rental. Lines 8, 11.
- `K1.amt_adjustments`: OpenTax Form 6251 rejects K-1 `other_adjustments`. Lines 17, 24.
- `K1.health_insurance.health_insurance_premiums_paid_amt`: Form 7206 only takes Schedule C sources. Schedule 1 line 17, lines 10, 11.
- `K1.is_prior_year_passive_loss_carryover` = yes: no amount in April. Form 8582, lines 8, 11. With `K1.is_final`, the release of suspended losses is also not modeled.
- K-1 box 2 loss with ACTIVE participation: OpenTax treats K-1 rentals as other passive, so there is no $25k allowance. Lines 8, 11.
- `K1.other_deductions` code H (investment interest): Form 4952 needs AMT refigure facts. Other codes have no route. Schedule A, lines 12e, 15.
- `K1.other_income_loss` codes other than E/J/K (partnership) and J (S-corp). Schedule 1 line 8z, lines 8, 11.
- `K1.other_information` codes other than Z/V. Form 8995, lines 13, 15.
- `K1.credits` codes other than K. Schedule 3, lines 20, 24.
- S-corp box 1 loss outside the ledger route above. Lines 8, 11.
- Trust boxes 6–8 losses. Trust 179 / QBI. Lines 8, 11, 15.

## Ignored (no effect on 1040 amounts)

- Form 4562 Part V questions: `SE.depreciation.is_*` and `vehicles_*[*].business_use.is_*`.
- `K1.partnership.partner_type`: April's SE amount is used directly.
- `K1.scorp.allocation_percentage`, `K1.scorp.is_basis_required`, `K1.is_amended`, `SE.is_business_depreciable_assets`, `SE.is_rental_vehicles`, `SE.income.is_1099misc_withholding`: read only.
- `SE.f1099_forms[*].uploaded_document.**`: ignore rule.
- Issuer addresses and `input_form_type`: shared ignore rules.

## OpenTax behaviour to know when comparing

- QBI is reduced by the whole Schedule 1 line 15 SE-tax deduction, including the part attributable to guaranteed payments.
- `k1_trust` box 2b reaches 1040 line 3a but not the QDCGT worksheet, so tax is overstated (seen in fixture `rental_k1-single-k1s`).
