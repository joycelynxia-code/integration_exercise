# Identity: assumptions, reroutes, not-comparable items

Module: `src/map/identity.ts`. One line each: April path → OpenTax field: what is assumed.

## Assumptions (partial data, common case sent)

- `primary/spouse.identification.ssn_social_security_number` → `general.*_ssn_valid_for_employment`, `*_ssn_issued_before_due_date`: SSNs valid for employment and issued before the due date (synthetic SSNs sent).
- `primary/spouse.basic_info.education.student_status` → `general.*_form8880_student_five_months`: FULL_TIME with no month count counts as full-time for 5+ months. With a month count, months >= 5 decides.
- `household.tax_situation_indicators.is_sale_of_virtual_currency` → `general.digital_assets`: Yes if April records a sale or any `other_income.digital_assets_ordinary_income_amt`. Otherwise No (April asks only about sales).
- `household...standard_deduction.is_forcing_itemized_deductions` → `general.mfs_spouse_itemizing`: true means "spouse itemizes" (from the path name). MFS only.
- `primary...living_with_spouse.is_last_half_of_year` → `general.hoh_spouse_lived_apart_review`: a married HOH filer who answers No has a separate-residence record (`april:` reference).
- `spouse.is_dead` (MFJ) → `general.spouse_deceased` + `surviving_spouse_joint_return_review`: no personal representative was appointed, and the surviving spouse signs (Pub. 559).
- `primary/spouse.basic_info.disability.is_disabled` → `schedule_r.*_disabled` + `*_disability_evidence`: under 65, retired on permanent and total disability, below mandatory retirement age on Jan 1, unable to do substantial gainful activity, current-year physician statement.
- Schedule R disability income → `schedule_r.*_disability_income`: the taxable amount of the person's code-3 Forms 1099-R. April doesn't ask for it separately. Without a code-3 1099-R the income is 0, so there is no credit (warning).
- `primary.elections_and_disallowances.disallowances.is_ctc_odc_disallowed` / `is_aotc_disallowed` → `f8862.claim_ctc/claim_aotc` + `general.prior_ctc/aotc_disallowance_review`: disallowed in TY-1 (2024), non-clerical, no active 2/10-year ban, notice refs `april:...`. Sent only when the credit can be claimed (dependents / education expenses present).
- `primary.basic_info.pension.distributions_taken.over_prior_3_years` (+ spouse) → `general.form8880_joint_distribution_review` (MFJ) / `form8880_nonjoint_distribution_review`: one qualifying distribution dated 2024-12-31, counted in full on line 4. MFJ also assumes the filers filed jointly that year.
- `primary.estimated_tax_payments.federal.payment.amount` → `f1040es.payment_q1..q4`, dates, `quarter_payment_records`: split evenly to the cent (remainder on Q4), paid on time on 2025-04-15, 06-16, 09-15 and 2026-01-15, payer = taxpayer.
- `primary.elections_and_disallowances.localities.federal.refund_applied_from_last_years_tax_refund` → `f1040es.applied_from_prior_year` + `prior_year_applied_credit_review`: the accepted 2024 return elected it and the IRS account shows it posted.
- `primary.extension_payments.federal` → `ext.line_7_amount_paying` + `payment_evidence`: paid 2026-04-15 with an accepted Form 4868. Rounded to whole dollars (with a warning).
- `primary.extension.federal.paying_amt` → `ext.line_7_amount_paying`: used only when `extension_payments.federal` is empty, and then assumed paid.
- `related_parties[*].dependent_info.qualifiers.trump_account.is_wants_contribution` / `responsible_party_owner._id` → `f4547.requests[]`: the responsible party is authorized and confirmed. A child born 2025–2028 also requests the pilot contribution.

## Not comparable

- `primary/spouse.basic_info.pension.distributions_taken.over_prior_3_years` on a non-MFJ return where the taxpayer has current-year Forms 1099-R: OpenTax's nonjoint ledger needs each 1099-R itemized, so line 4 is not sent (`schedule3_line4`, `line20`, `line22`).
- `primary/spouse.basic_info.disability.number_months_disabled` / student status with CDCC expenses: the Form 2441 deemed-earned-income flags belong on the f2441 item (deductions_credits) and are not set (`schedule3_line2`, `line20`, `line22`).
- Schedule R with Social Security benefits on the return: nontaxable SSA (line 13a) is not sent (`schedule3_line6d`, `line20`, `line22`).

## Ignored (never sent, no 1040 effect)

- `primary/spouse.basic_info.pin.**`: IP PINs, self-select PINs, prior-year AGI and signature dates. Policy: never sent.
- `primary/spouse.basic_info.contact_info.**`: phone and email. Policy: never sent.
- `form_staging_data.dependent_ip_pins[].**`: dependent IP PINs.
- `household.submissions.localities.federal.payment_refund_method_details.**`: refund/debit method, bank accounts and debit date.
- `primary.elections_and_disallowances.amendment.federal.reason_for_amending`: Form 1040-X explanation.
- `related_parties[].dependent_info.qualifiers.trump_account.{county,is_same_address_as_primary,residency_address.**}`: Form 4547 child address (f4547 has no address fields).
- `related_parties[*].basic_info.name.suffix`: read but not sent (`dependents[]` has no suffix field).

## Not emitted (warnings)

- Schedule R by age alone (65+) is not emitted, as before this change. A disabled filer aged 65+ gets a warning.
- A deceased spouse on a single or HOH return is not sent. On QSS, only `qss_spouse_death_year` is sent (from `flow.filing_status.spouse_death_year`, else the `death_date` year).
