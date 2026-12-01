// Payload paths that are known NOT to affect the federal 1040 calculation.
//
// The coverage check fails a case when a non-empty field is neither consumed
// by the mapper nor matched here. Add a path only after confirming it has no
// federal effect; give it a reason so the next reader knows why.
//
// Pattern syntax (see paths.ts): `*` = one segment, `**` = any depth,
// arrays are written as `name[]`.

export type IgnoreRule = { pattern: string; reason: string };

const P = "profile";
const PERSON = `${P}.{primary,spouse}`;

/** Expand a single `{a,b}` alternation so rules can cover both spouses. */
function expand(pattern: string): string[] {
  const m = pattern.match(/\{([^}]+)\}/);
  if (!m) return [pattern];
  return m[1].split(",").flatMap((alt) => expand(pattern.replace(m[0], alt)));
}

const RULES: IgnoreRule[] = [
  // ── Identity / contact / e-file signing (no tax effect) ───────────────────
  { pattern: `${PERSON}._id`, reason: "internal id; used only to resolve form ownership" },
  { pattern: `${PERSON}.identification.ssn_social_security_number`, reason: "real SSN is never sent; synthetic SSNs are used" },
  { pattern: `${PERSON}.basic_info.contact_info.**`, reason: "contact info" },
  { pattern: `${PERSON}.basic_info.drivers_license_or_state_id.**`, reason: "state ID, e-file identity only" },
  { pattern: `${PERSON}.basic_info.pin.**`, reason: "e-file PINs / prior-year AGI for signing" },
  { pattern: `${PERSON}.basic_info.tax_situation_indicators.is_dependents`, reason: "UI gate; dependents themselves are checked by coverage" },
  { pattern: `${PERSON}.basic_info.tax_situation_indicators.is_planning_to_file_joint_return`, reason: "UI gate; filing status is mapped from household.filing_status" },
  { pattern: `${PERSON}.basic_info.tax_situation_indicators.is_married_on_final_day_of_tax_year`, reason: "UI gate; filing status is mapped from household.filing_status" },
  { pattern: `${PERSON}.application_person_metadata.**`, reason: "consents and declaration signatures" },

  // ── State / local only ────────────────────────────────────────────────────
  { pattern: `${P}.household.state_nexus`, reason: "state returns" },
  { pattern: `${P}.household.state_nexus[]`, reason: "state returns" },
  { pattern: `${PERSON}.address.residency_address.county`, reason: "state returns" },
  { pattern: `${PERSON}.address.residency_status`, reason: "state property-tax relief" },
  { pattern: `${PERSON}.residency_info.**`, reason: "state returns" },
  // Not localities.** — localities.federal.refund_applied_from_last_years_tax_refund is a federal payment.
  { pattern: `${PERSON}.elections_and_disallowances.localities.all_states.**`, reason: "state campaign fund" },
  { pattern: `${PERSON}.elections_and_disallowances.localities.state_*.**`, reason: "state-specific elections" },
  { pattern: `${PERSON}.affordable_care_act.localities.**`, reason: "state individual mandate" },
  { pattern: `${PERSON}.state_use_tax.**`, reason: "state use tax" },
  { pattern: `${PERSON}.charity.localities.**`, reason: "state refund donations" },
  { pattern: `${P}.form_staging_data.**.locality_info[].**`, reason: "W-2 boxes 18-20 are local-only (mapped when present: see mapper)" },
  { pattern: `${P}.form_staging_data.**.localities.all_states.is_military_pension`, reason: "state pension exclusion" },
  { pattern: `${P}.form_staging_data.schedule_c_businesses[].f1099nec_forms[].state_input_form_info[].**`, reason: "state only; 1099-NEC is not emitted (see mapper)" },
  { pattern: `${P}.flow.credits.payments.is_extension_payments_state`, reason: "state" },
  { pattern: `${P}.flow.credits.payments.is_prior_year_refund_applied_state`, reason: "state" },
  { pattern: `${P}.flow.credits.payments.is_estimated_payments_state`, reason: "state" },

  // ── UI flow flags (the data they gate is checked directly) ────────────────
  { pattern: `${PERSON}.life_events.**`, reason: "UI section toggles" },
  { pattern: `${P}.flow.**`, reason: "UI flow flags; payment / contribution amounts are checked where they live" },
  { pattern: `${P}.shoebox.**`, reason: "uploaded-document inventory" },
  { pattern: `${PERSON}.rentals.is_rental_property`, reason: "UI gate; rental data itself is checked by coverage" },
  { pattern: `${PERSON}.retirement.is_f1099r`, reason: "UI gate" },
  { pattern: `${PERSON}.retirement.is_fssa1099`, reason: "UI gate" },
  { pattern: `${P}.household.tax_situation_indicators.is_filed_extension_previously`, reason: "extension already filed; no effect on 1040 amounts beyond payments" },
  { pattern: `${PERSON}.affordable_care_act.localities`, reason: "state" },

  // ── Dependents: state-only and non-calculation data ───────────────────────
  { pattern: `${P}.related_parties[].identification.ssn_social_security_number`, reason: "real SSN is never sent; synthetic SSNs are used" },
  { pattern: `${P}.related_parties[].**.localities.**`, reason: "state-specific dependent data (school expenses, state ACA, disability)" },
  { pattern: `${P}.related_parties[].other_state_adjustments_or_info.**`, reason: "state" },
  { pattern: `${P}.related_parties[].affordable_care_act.**`, reason: "state individual mandate coverage" },
  { pattern: `${P}.related_parties[].dependent_info.qualifiers.trump_account.**`, reason: "Form 4547 account election; no 1040 calculation effect" },
  { pattern: `${P}.form_staging_data.dependent_ip_pins[].**`, reason: "dependent IP PINs (e-file identity only; PINs are never sent)" },
  { pattern: `${P}.flow.misc.is_dependent_ip_pin`, reason: "UI gate" },

  // ── Issuer metadata that OpenTax does not need for the calculation ────────
  { pattern: `${P}.form_staging_data.**.input_form_addressing_info.issuer.address.**`, reason: "issuer address (W-2 issuer address is mapped)" },
  { pattern: `${P}.form_staging_data.**.document_name`, reason: "document label" },
  { pattern: `${P}.form_staging_data.**.input_form_type`, reason: "document type label" },
  { pattern: `${P}.form_staging_data.**.issuer_state_id_number`, reason: "state employer / payer id" },
];

export const IGNORE_RULES: Array<IgnoreRule & { expanded: string[] }> = RULES.map((r) => ({
  ...r,
  expanded: expand(r.pattern),
}));
