// Identity & household: filing status, filers, dependents, EIC review facts,
// deceased spouse / QSS, filer disability (Schedule R) and student status
// (Form 8880), CTC/AOTC disallowance (Form 8862), payments (estimated /
// extension / prior-year refund applied), Trump-account elections (Form 4547).
// E-file identity (PINs, prior-year AGI, contact, bank details) is never sent.
//
// Docs: docs/assumptions/identity.md

import type { IgnoreRule } from "../ignore-list.ts";
import type { Json } from "../paths.ts";
import { ageAtYearEnd, type AreaMapper, compact, digits, type MapContext, type OpenTaxForm, type Owner, type Reader, SYNTHETIC_SSN, type Who } from "./core.ts";

/** Synthetic SSN of related_parties[i] (shared by dependents[] and Form 4547). */
const dependentSsn = (i: number) => `401-23-${String(4601 + i).padStart(4, "0")}`;

/** Lenient yes/no: true/false or YES/NO/TRUE/FALSE strings; anything else is an error. */
function yesNo(r: Reader, path: string): boolean | undefined {
  const v = r.take(path);
  if (v === null || v === undefined || v === "") return undefined;
  if (typeof v === "boolean") return v;
  const s = String(v).toUpperCase().replace(/[^A-Z]/g, "");
  if (["YES", "TRUE", "Y"].includes(s)) return true;
  if (["NO", "FALSE", "N"].includes(s)) return false;
  r.errors.push(`${path}: expected yes/no, got ${JSON.stringify(v)}`);
  return undefined;
}

const STUDENT_NONE = new Set(["NONE", "NO", "FALSE", "NOTSTUDENT", "NOTASTUDENT", "NOTENROLLED", "NEITHER"]);
const STUDENT_FULL = new Set(["FULLTIME", "FULLTIMESTUDENT", "YES", "TRUE", "FULL"]);
const STUDENT_PART = new Set(["PARTTIME", "PARTTIMESTUDENT", "HALFTIME", "HALFTIMESTUDENT", "PART", "LESSTHANHALFTIME"]);

const FILING_STATUS: Record<string, string> = {
  SINGLE: "single", MFJ: "mfj", MFS: "mfs", HOH: "hoh", QSS: "qss", QW: "qss",
};

function mapGeneral(ctx: MapContext): void {
  const { r, year, hasSpouse, general } = ctx;
  const fsRaw = r.str("profile.household.filing_status.federal");
  const filing_status = fsRaw ? FILING_STATUS[fsRaw.toUpperCase()] : undefined;
  if (!filing_status) r.errors.push(`household.filing_status.federal: unsupported value ${JSON.stringify(fsRaw)}`);

  const person = (who: Who, prefix: "taxpayer" | "spouse", owner: Owner) => {
    const b = `profile.${who}.basic_info`;
    const middle = r.str(`${b}.name.middle_name`);
    const studentFiveMonths = filerStudent(r, who);
    const dob = r.str(`${b}.age.birth_date`);
    r.assume("Filer SSNs are valid for employment and issued before the due date (April does not collect this)");
    return {
      [`${prefix}_first_name`]: r.str(`${b}.name.first_name`),
      [`${prefix}_last_name`]: r.str(`${b}.name.last_name`),
      [`${prefix}_middle_initial`]: middle?.slice(0, 1),
      [`${prefix}_suffix`]: r.str(`${b}.name.suffix`),
      [`${prefix}_ssn`]: SYNTHETIC_SSN[owner],
      [`${prefix}_ssn_valid_for_employment`]: true,
      [`${prefix}_ssn_issued_before_due_date`]: true,
      [`${prefix}_dob`]: dob,
      [`${prefix}_age_65_or_older`]: (ageAtYearEnd(dob, year) ?? 0) >= 65,
      [`${prefix}_blind`]: r.bool(`${b}.tax_situation_indicators.is_blind`),
      [`${prefix}_can_be_claimed_as_dependent`]: r.bool(
        `${b}.person_claimed_as_dependent_check.is_possible_to_be_claimed_as_dependent_of_another`,
      ),
      [`${prefix}_form8880_student_five_months`]: studentFiveMonths,
      [`${prefix}_form8880_claimed_as_dependent`]: r.bool(
        `${b}.person_claimed_as_dependent_check.is_possible_to_be_claimed_as_dependent_of_another`,
      ),
      [`${prefix}_occupation`]: r.str(`${b}.occupation`),
      [`presidential_campaign_fund_${prefix}`]: r.bool(
        `profile.${who}.elections_and_disallowances.is_presidential_election_fund_donation`,
      ),
    };
  };

  const a = "profile.primary.address.residency_address";
  Object.assign(general, compact({
    filing_status,
    ...person("primary", "taxpayer", "T"),
    ...(hasSpouse ? person("spouse", "spouse", "S") : {}),
    address_line1: r.str(`${a}.address_line_1`),
    address_line2: r.str(`${a}.apt_number`),
    address_city: r.str(`${a}.city`),
    address_state: r.str(`${a}.state`),
    address_zip: r.str(`${a}.zip_code`),
    digital_assets: digitalAssets(ctx),
    extension_filed: r.bool("profile.household.tax_situation_indicators.is_filed_extension_previously") || undefined,
  }));
  mapMarriedFacts(ctx, filing_status);
  mapSpouseDeath(ctx, filing_status);
  mapSaverDistributions(ctx, filing_status);

  // ── EIC review facts ──────────────────────────────────────────────────────
  const claimable = (who: Who) =>
    r.peek(`profile.${who}.basic_info.person_claimed_as_dependent_check.is_possible_to_be_claimed_as_dependent_of_another`);
  const notClaimable = claimable("primary") === false && (!hasSpouse || claimable("spouse") === false);
  r.assume("EIC: filer was a US resident all year with a US main home (April collects US addresses only)");
  general.main_home_in_us_over_half_year = true;
  general.eic_tax_residency_review = {
    status: "all_year_resident",
    taxpayer_status_record_reference: "april:assumed-us-resident-all-year",
    ...(filing_status === "mfj" && { spouse_status_record_reference: "april:assumed-us-resident-all-year" }),
  };
  const eicDisallowedPath = "profile.primary.elections_and_disallowances.disallowances.is_eic_disallowed";
  if (r.peek(eicDisallowedPath) === true) {
    r.errors.push("is_eic_disallowed=true: Form 8862 (year, IRS notice) is not mapped");
  } else {
    r.take(eicDisallowedPath);
    general.prior_eic_disallowance_review = {
      status: "none",
      irs_account_record_reference: "april:elections_and_disallowances.disallowances",
      no_nonclerical_disallowance_since_1996_verified: true,
    };
  }
  if (notClaimable) {
    const ref = "april:basic_info.person_claimed_as_dependent_check";
    general.child_eic_filer_review = {
      not_qualifying_child_of_another_taxpayer_verified: true,
      relationship_age_residence_record_reference: ref,
    };
    const unmarried = r.peek("profile.primary.basic_info.tax_situation_indicators.is_married_on_final_day_of_tax_year") === false;
    general.childless_eic_review = {
      not_qualifying_child_of_another_taxpayer_verified: true,
      qualifying_child_status_record_reference: ref,
      ...(filing_status === "hoh" && unmarried && { hoh_unmarried_at_year_end_verified: true }),
    };
  }

  for (const [who] of ctx.people) {
    r.take(`profile.${who}.affordable_care_act.localities.all_states.is_household_covered_all_year`);
    r.take(`profile.${who}.affordable_care_act.localities.all_states.is_minimum_essential_coverage`);
  }
}

// ─── dependents ───────────────────────────────────────────────────────────────
// April's field catalog does not publish the option values for relationship,
// months-in-home or months-as-student, so values are normalized leniently and
// anything unrecognized fails the case rather than being guessed.

const RELATIONSHIP: Record<string, string> = {
  SON: "son", DAUGHTER: "daughter",
  STEPSON: "stepchild", STEPDAUGHTER: "stepchild", STEPCHILD: "stepchild",
  FOSTER: "foster", FOSTERCHILD: "foster", FOSTERSON: "foster", FOSTERDAUGHTER: "foster",
  BROTHER: "sibling", SISTER: "sibling", SIBLING: "sibling",
  STEPBROTHER: "stepsibling", STEPSISTER: "stepsibling", STEPSIBLING: "stepsibling",
  HALFBROTHER: "halfsibling", HALFSISTER: "halfsibling", HALFSIBLING: "halfsibling",
  GRANDSON: "grandchild", GRANDDAUGHTER: "grandchild", GRANDCHILD: "grandchild",
  GREATGRANDCHILD: "grandchild", GREATGRANDSON: "grandchild", GREATGRANDDAUGHTER: "grandchild",
  GRANDPARENT: "grandparent", GRANDMOTHER: "grandparent", GRANDFATHER: "grandparent",
  PARENT: "parent", MOTHER: "parent", FATHER: "parent",
  STEPPARENT: "stepparent", STEPMOTHER: "stepparent", STEPFATHER: "stepparent",
  PARENTINLAW: "parent_in_law", MOTHERINLAW: "parent_in_law", FATHERINLAW: "parent_in_law",
  CHILDINLAW: "child_in_law", SONINLAW: "child_in_law", DAUGHTERINLAW: "child_in_law",
  SIBLINGINLAW: "sibling_in_law", BROTHERINLAW: "sibling_in_law", SISTERINLAW: "sibling_in_law",
  AUNT: "sibling_parent", UNCLE: "sibling_parent", AUNTUNCLE: "sibling_parent", AUNTORUNCLE: "sibling_parent",
  NIECE: "child_sibling", NEPHEW: "child_sibling", NIECENEPHEW: "child_sibling", NIECEORNEPHEW: "child_sibling",
  OTHER: "other", NONE: "other", UNRELATED: "other", OTHERRELATIVE: "other",
};
const IRS_CODE_BY_APRIL: Record<string, string> = {
  BROTHER: "BROTHER", SISTER: "SISTER", STEPBROTHER: "STEPBROTHER", STEPSISTER: "STEPSISTER",
  HALFBROTHER: "HALF BROTHER", HALFSISTER: "HALF SISTER",
  NIECE: "NIECE", NEPHEW: "NEPHEW", AUNT: "AUNT", UNCLE: "UNCLE",
};
const IRS_CODE_BY_RELATIONSHIP: Record<string, string> = {
  son: "SON", daughter: "DAUGHTER", stepchild: "STEPCHILD", foster: "FOSTER CHILD",
  grandchild: "GRANDCHILD", grandparent: "GRANDPARENT", parent: "PARENT", stepparent: "PARENT",
  parent_in_law: "OTHER", child_in_law: "OTHER", sibling_in_law: "OTHER", other: "OTHER",
};
const NEUTRAL_CHILD = new Set(["CHILD", "SONDAUGHTER", "SONORDAUGHTER"]);
const NUMBER_WORDS: Record<string, number> = {
  ZERO: 0, ONE: 1, TWO: 2, THREE: 3, FOUR: 4, FIVE: 5, SIX: 6, SEVEN: 7, EIGHT: 8,
  NINE: 9, TEN: 10, ELEVEN: 11, TWELVE: 12, ALLYEAR: 12, FULLYEAR: 12, WHOLEYEAR: 12, NONE: 0,
};

/** A 0–12 month count from an April choice ("12", 12, "VALUE_7", "TWELVE", "ALL_YEAR"). */
export function monthCount(r: Reader, path: string): number | undefined {
  const v = r.take(path);
  if (v === null || v === undefined || v === "") return undefined;
  let n: number | undefined;
  if (typeof v === "number") n = v;
  else {
    const s = String(v).toUpperCase();
    if (/LESS|UNDER|FEWER|MORE|OVER/.test(s)) n = undefined;
    else if (/\d/.test(s)) n = Number(s.match(/\d+/)![0]);
    else n = NUMBER_WORDS[s.replace(/[^A-Z]/g, "")];
  }
  if (n === undefined || !Number.isInteger(n) || n < 0 || n > 12) {
    r.errors.push(`${path}: cannot read a month count (0-12) from ${JSON.stringify(v)}`);
    return undefined;
  }
  return n;
}

function mapDependents(ctx: MapContext): void {
  const r = ctx.r;
  const n = r.arr("profile.related_parties");
  const deps: Record<string, unknown>[] = [];
  for (let i = 0; i < n; i++) {
    const b = `profile.related_parties[${i}]`;
    const label = `related_parties[${i}]`;
    r.take(`${b}._id`);

    const relRaw = r.str(`${b}.relationship_to_filer`);
    const relKey = (relRaw ?? "").toUpperCase().replace(/[^A-Z]/g, "");
    let relationship = RELATIONSHIP[relKey];
    if (!relationship && NEUTRAL_CHILD.has(relKey)) {
      relationship = "son";
      r.warnings.push(`${label}: relationship "${relRaw}" is gender-neutral; sent as "son" (same tax treatment as daughter)`);
    }
    if (!relationship) r.errors.push(`${label}: unrecognized relationship_to_filer ${JSON.stringify(relRaw)}`);
    const irs_relationship_code = IRS_CODE_BY_APRIL[relKey] ??
      (relationship && !NEUTRAL_CHILD.has(relKey) ? IRS_CODE_BY_RELATIONSHIP[relationship] : undefined);
    if (relationship && !irs_relationship_code) {
      r.warnings.push(`${label}: relationship "${relRaw}" has no gendered IRS code; MeF export will need it`);
    }

    const monthsPath = `${b}.dependent_info.qualifiers.number_months_living_with_taxpayer`;
    const monthsHome = monthCount(r, monthsPath);
    if (monthsHome === undefined && !r.errors.some((e) => e.startsWith(monthsPath))) {
      r.errors.push(`${label}: number_months_living_with_taxpayer is required`);
    }

    const studentMonths = monthCount(r, `${b}.basic_info.education.number_months_student`);
    const studentRaw = r.take(`${b}.basic_info.education.student_status`);
    let full_time_student: boolean | undefined;
    if (studentMonths !== undefined) full_time_student = studentMonths >= 5;
    else if (studentRaw === true || /^(YES|TRUE|FULL_?TIME)$/i.test(String(studentRaw ?? ""))) {
      full_time_student = true;
      r.warnings.push(`${label}: full-time student without a month count; assumed at least 5 months`);
    } else if (studentRaw === false || studentRaw === null || studentRaw === undefined || /^(NO|FALSE|NONE)$/i.test(String(studentRaw))) {
      full_time_student = false;
    } else r.errors.push(`${label}: unrecognized student_status ${JSON.stringify(studentRaw)}`);

    const income = r.num(`${b}.earned_income`);
    r.take(`${b}.dependent_info.income.is_income`);
    if (income > 0) {
      r.warnings.push(`${label}: April collects earned income (${income}); sent as gross_income for the qualifying-relative test`);
    }

    r.onlyIfEmpty(`${b}.dependent_info.qualifiers.is_non_custodial_dependent`);
    r.take(`${b}.basic_info.name.suffix`);

    const middle = r.str(`${b}.basic_info.name.middle_name`);
    const last = r.str(`${b}.basic_info.name.last_name`);
    const nameControl = (last ?? "").toUpperCase().replace(/[^A-Z\- ]/g, "").trimStart().slice(0, 4).trimEnd();
    r.assume("Dependents: SSN valid for employment, issued by the due date, and US citizen/national/resident (April does not collect this)");
    deps.push({
      first_name: r.str(`${b}.basic_info.name.first_name`),
      last_name: last,
      ...(/^[A-Z]/.test(nameControl) && { name_control: nameControl }),
      ...(middle && { middle_initial: middle.slice(0, 1) }),
      ssn: dependentSsn(i),
      ssn_valid_for_employment: true,
      ssn_issued_before_due_date: true,
      tin_issued_by_due_date: true,
      us_citizen_national_or_resident: true,
      dob: r.str(`${b}.basic_info.age.birth_date`),
      relationship,
      ...(irs_relationship_code && { irs_relationship_code }),
      months_in_home: monthsHome ?? 0,
      months_lived_with_you_in_us: monthsHome ?? 0,
      lived_in_us_over_half_year: (monthsHome ?? 0) > 6,
      full_time_student,
      disabled: r.bool(`${b}.basic_info.disability.is_disabled`),
      gross_income: income,
      provided_over_half_own_support: r.bool(`${b}.dependent_info.qualifiers.is_paying_over_half_own_support`),
      taxpayer_provided_over_half_support: r.bool(`${b}.dependent_info.qualifiers.is_taxpayer_providing_over_half_support`),
      filed_joint_return_except_refund_only: r.bool(`${b}.basic_info.tax_situation_indicators.is_married_on_final_day_of_tax_year`),
    });
  }
  if (deps.length) ctx.general.dependents = deps;
  if (r.peek("profile.primary.basic_info.tax_situation_indicators.is_dependents") === true && deps.length === 0) {
    r.warnings.push("is_dependents=true but related_parties is empty; no dependents sent");
  }
}

export const IGNORE: IgnoreRule[] = [
  { pattern: "profile.related_parties[].identification.ssn_social_security_number", reason: "real SSN is never sent; synthetic SSNs are used" },
  { pattern: "profile.related_parties[].**.localities.**", reason: "state-specific dependent data (school expenses, state ACA, disability)" },
  { pattern: "profile.related_parties[].other_state_adjustments_or_info.**", reason: "state" },
  { pattern: "profile.related_parties[].affordable_care_act.**", reason: "state individual mandate coverage" },
  { pattern: "profile.related_parties[].dependent_info.qualifiers.trump_account.county", reason: "Form 4547 child address; f4547 has no address fields and no 1040 effect" },
  { pattern: "profile.related_parties[].dependent_info.qualifiers.trump_account.is_same_address_as_primary", reason: "Form 4547 child address; f4547 has no address fields and no 1040 effect" },
  { pattern: "profile.related_parties[].dependent_info.qualifiers.trump_account.residency_address.**", reason: "Form 4547 child address; f4547 has no address fields and no 1040 effect" },
  { pattern: "profile.form_staging_data.dependent_ip_pins[].**", reason: "dependent IP PINs (e-file identity only; PINs are never sent)" },
  { pattern: "profile.flow.misc.is_dependent_ip_pin", reason: "UI gate" },
  // E-file identity: policy is never to send PINs, prior-year AGI or contact data.
  { pattern: "profile.{primary,spouse}.basic_info.pin.**", reason: "e-file IP PIN / self-select PIN / prior-year AGI and signature date; never sent (policy), no tax effect" },
  { pattern: "profile.{primary,spouse}.basic_info.contact_info.**", reason: "phone / email; contact data never sent (policy), no tax effect" },
  { pattern: "profile.household.submissions.localities.federal.payment_refund_method_details.**", reason: "refund / balance-due method, bank account and debit date; bank data never sent, no effect on 1040 amounts" },
  { pattern: "profile.primary.elections_and_disallowances.amendment.federal.reason_for_amending", reason: "Form 1040-X explanation text; the comparison is of the computed 1040, not an amended-return request" },
];

// ─── filer student status / disability ───────────────────────────────────────

/** Form 8880 "full-time student for 5+ months" from student_status and the month count. */
function filerStudent(r: Reader, who: Who): boolean {
  const b = `profile.${who}.basic_info.education`;
  const raw = r.take(`${b}.student_status`);
  const key = String(raw ?? "").toUpperCase().replace(/[^A-Z]/g, "");
  let status: "none" | "full" | "part" | undefined;
  if (raw === null || raw === undefined || raw === "" || raw === false || STUDENT_NONE.has(key)) status = "none";
  else if (raw === true || STUDENT_FULL.has(key)) status = "full";
  else if (STUDENT_PART.has(key)) status = "part";
  else r.errors.push(`${b}.student_status: unrecognized value ${JSON.stringify(raw)}`);
  const months = monthCount(r, `${b}.number_months_student`);
  if (months !== undefined) {
    if (months >= 5 && status === "none") {
      r.warnings.push(`${who}: student_status ${JSON.stringify(raw)} but ${months} full-time student months; months used for Form 8880`);
    }
    return months >= 5;
  }
  if (status === "full") {
    r.assume("Filer student: full-time student status without a month count is taken as full-time for 5+ months (Form 8880)");
    return true;
  }
  return false;
}

type Disability = { disabled: boolean; months?: number };

function filerDisability(r: Reader, who: Who): Disability {
  const b = `profile.${who}.basic_info.disability`;
  const disabled = yesNo(r, `${b}.is_disabled`) ?? false;
  const months = monthCount(r, `${b}.number_months_disabled`);
  if (!disabled && (months ?? 0) > 0) {
    r.warnings.push(`${who}: number_months_disabled=${months} but is_disabled is not true; treated as not disabled`);
  }
  return { disabled, months };
}

/** Taxable code-3 (disability) Form 1099-R amounts per owner, read from the payload
 * without consuming it (investments_retirement maps the 1099-Rs themselves). */
function disabilityIncome(ctx: MapContext): Record<Owner, number> {
  const r = ctx.r;
  const out: Record<Owner, number> = { T: 0, S: 0 };
  const base = "profile.form_staging_data.retirement.f1099r_forms";
  for (let i = 0; i < r.arr(base); i++) {
    const b = `${base}[${i}]`;
    const codes = (r.peek(`${b}.distribution_codes`) as Json[] | null) ?? [];
    if (!codes.some((c) => ["3", "THREE"].includes(String(c).toUpperCase()))) continue;
    const id = r.peek(`${b}.input_form_addressing_info.recipients[0]._id`);
    const owner: Owner = id !== undefined && id === ctx.ids.S ? "S" : "T";
    out[owner] += Number(r.peek(`${b}.taxable_amount`) ?? r.peek(`${b}.gross_distribution`) ?? 0) || 0;
  }
  return out;
}

function mapScheduleR(ctx: MapContext, filingStatus: string | undefined, dis: Record<Owner, Disability>): OpenTaxForm[] {
  const r = ctx.r;
  if (!filingStatus) return [];
  const joint = filingStatus === "mfj";
  const on = (o: Owner) => o === "T" || joint;
  const under65 = (o: Owner) => (ctx.ages[o] ?? 0) < 65;
  const route = (o: Owner) => on(o) && dis[o].disabled && under65(o);
  for (const o of ["T", "S"] as Owner[]) {
    if (on(o) && dis[o].disabled && !under65(o)) {
      r.warnings.push(`${o === "T" ? "primary" : "spouse"}: disabled and 65+; Schedule R by age is not emitted by this mapper`);
    }
  }
  if (!route("T") && !route("S")) return [];
  if (filingStatus === "mfs") {
    const livedWith = r.peek("profile.primary.basic_info.filing_status.determination_of_filing_status.living_with_spouse.is_any_part_of_year");
    if (livedWith !== false) {
      r.warnings.push("Schedule R: MFS filer did not live apart from the spouse all year (or April did not say); no credit, Schedule R not sent");
      return [];
    }
  }
  const income = disabilityIncome(ctx);
  r.assume("Schedule R: a filer April marks permanently and totally disabled (under 65) retired on disability, was below mandatory retirement age on Jan 1, cannot do substantial gainful activity, and has a current-year physician statement");
  r.assume("Schedule R: taxable disability income = taxable amount of the filer's code-3 Forms 1099-R (April does not ask for it separately)");
  const evidence = (o: Owner) => ({
    retired_on_permanent_total_disability: true,
    below_mandatory_retirement_age_on_january_1: true,
    unable_to_perform_substantial_gainful_activity: true,
    condition_expected_to_last_one_year_or_result_in_death_verified: true,
    disability_income_source_reference: `april:f1099r_forms code 3 (${o === "T" ? "primary" : "spouse"})`,
    disability_income_reported_on: "wages",
    eligibility_source_reference: `april:${o === "T" ? "primary" : "spouse"}.basic_info.disability.is_disabled`,
    physician_statement: "current_year",
    physician_statement_source_reference: "april:assumed-physician-statement",
    physician_or_va_statement_signed_verified: true,
  });
  for (const o of ["T", "S"] as Owner[]) {
    if (route(o) && income[o] <= 0) {
      r.warnings.push(`Schedule R: ${o === "T" ? "primary" : "spouse"} is disabled but has no code-3 Form 1099-R; disability income 0 limits the credit to 0 for that person`);
    }
  }
  const ssa = ctx.people.some(([who]) => r.arr(`profile.${who}.retirement.fssa1099_forms`) > 0);
  if (ssa) {
    r.notComparable(["schedule3_line6d", "line20", "line22"], "Schedule R line 13a (nontaxable Social Security) is not sent; OpenTax does not reduce the credit by it");
  }
  return [{
    node_type: "schedule_r",
    data: compact({
      filing_status: filingStatus,
      taxpayer_age_65_or_older: !under65("T"),
      spouse_age_65_or_older: joint ? !under65("S") : undefined,
      age_65_source_reference: !under65("T") ? "april:primary.basic_info.age.birth_date" : undefined,
      spouse_age_65_source_reference: joint && !under65("S") ? "april:spouse.basic_info.age.birth_date" : undefined,
      taxpayer_disabled: route("T") || undefined,
      spouse_disabled: route("S") || undefined,
      taxpayer_disability_income: route("T") ? income.T : undefined,
      spouse_disability_income: route("S") ? income.S : undefined,
      taxpayer_disability_evidence: route("T") ? evidence("T") : undefined,
      spouse_disability_evidence: route("S") ? evidence("S") : undefined,
      mfs_lived_apart_all_year_source_reference: filingStatus === "mfs"
        ? "april:primary.basic_info.filing_status.determination_of_filing_status.living_with_spouse.is_any_part_of_year"
        : undefined,
    }),
  }];
}

// ─── marital facts, deceased spouse / QSS ────────────────────────────────────

function mapMarriedFacts(ctx: MapContext, filingStatus: string | undefined): void {
  const { r, general } = ctx;
  const ls = "profile.primary.basic_info.filing_status.determination_of_filing_status.living_with_spouse";
  const livedAnyPart = yesNo(r, `${ls}.is_any_part_of_year`);
  const livedLastHalf = yesNo(r, `${ls}.is_last_half_of_year`);
  const spouseItemizes = yesNo(r, "profile.household.household_income_tax_summary.federal.standard_deduction.is_forcing_itemized_deductions");

  if (filingStatus === "mfs") {
    if (livedAnyPart !== undefined) general.mfs_spouse_lived_with_taxpayer = livedAnyPart;
    if (spouseItemizes !== undefined) {
      general.mfs_spouse_itemizing = spouseItemizes;
      r.assume("MFS: April's is_forcing_itemized_deductions=true is read as \"spouse itemizes\" (forces itemizing; standard deduction 0)");
    }
  } else if (spouseItemizes) {
    r.warnings.push(`is_forcing_itemized_deductions=true on a ${filingStatus} return; applies to MFS only, not sent`);
  }

  if (filingStatus === "hoh" && livedLastHalf !== undefined) {
    const married = r.peek("profile.primary.basic_info.tax_situation_indicators.is_married_on_final_day_of_tax_year") === true;
    if (!livedLastHalf && married) {
      r.assume("HOH: married filer who lived apart from the spouse for the last 6 months has a separate-residence record");
      general.hoh_spouse_lived_apart_review = {
        lived_apart_last_six_months_of_tax_year_verified: true,
        separate_residence_record_reference: `april:${ls.slice(8)}.is_last_half_of_year`,
      };
    } else if (livedLastHalf && married) {
      r.warnings.push("HOH filer is married and lived with the spouse in the last 6 months; not considered unmarried (sent as April filed)");
    }
  }
}

const DEATH_YEAR_CHOICE: Record<string, number> = { LASTYEAR: 1, TWOYEARSAGO: 2, THISYEAR: 0, CURRENTYEAR: 0 };

function mapSpouseDeath(ctx: MapContext, filingStatus: string | undefined): void {
  const { r, year, general } = ctx;
  const isDead = yesNo(r, "profile.spouse.is_dead") ?? false;
  const deathDate = r.str("profile.spouse.death_date");
  const choicePath = "profile.flow.filing_status.spouse_death_year";
  const choice = r.take(choicePath);
  let deathYear: number | undefined;
  if (choice !== null && choice !== undefined && choice !== "") {
    const s = String(choice);
    if (/^\d{4}$/.test(s)) deathYear = Number(s);
    else {
      const back = DEATH_YEAR_CHOICE[s.toUpperCase().replace(/[^A-Z]/g, "")];
      if (back === undefined) r.errors.push(`${choicePath}: unrecognized value ${JSON.stringify(choice)}`);
      else deathYear = year - back;
    }
  }
  if (deathDate && !/^\d{4}-\d{2}-\d{2}$/.test(deathDate)) {
    r.errors.push(`spouse.death_date: expected YYYY-MM-DD, got ${JSON.stringify(deathDate)}`);
  }
  const dateYear = deathDate ? Number(deathDate.slice(0, 4)) : undefined;
  if (deathYear !== undefined && dateYear !== undefined && deathYear !== dateYear) {
    r.warnings.push(`spouse_death_year ${deathYear} disagrees with spouse.death_date ${deathDate}; death_date used for the deceased-spouse fields`);
  }

  if (filingStatus === "qss") {
    const qssYear = deathYear ?? dateYear;
    if (qssYear === undefined) r.warnings.push("QSS return without a spouse death year; qss_spouse_death_year not sent");
    else {
      if (![year - 1, year - 2].includes(qssYear)) {
        r.warnings.push(`QSS: spouse died in ${qssYear}; QSS needs a death in ${year - 2} or ${year - 1} (sent as April filed)`);
      }
      general.qss_spouse_death_year = qssYear;
    }
    return;
  }
  if (!isDead) {
    if (deathDate || deathYear !== undefined) r.warnings.push("spouse death date/year given but spouse.is_dead is not true; not sent");
    return;
  }
  if (filingStatus !== "mfj" && filingStatus !== "mfs") {
    r.warnings.push(`spouse.is_dead=true on a ${filingStatus} return; the spouse is not on this return, deceased-spouse fields not sent`);
    return;
  }
  general.spouse_deceased = true;
  if (deathDate) general.spouse_death_date = deathDate;
  if ((dateYear ?? deathYear) !== year) {
    r.warnings.push(`spouse.is_dead=true with death in ${dateYear ?? deathYear ?? "an unknown year"}; a ${filingStatus} return with a deceased spouse needs a ${year} death (sent as April filed)`);
  }
  if (filingStatus === "mfj") {
    r.assume("Deceased spouse (MFJ): no personal representative was appointed; the surviving spouse signs the joint return (Pub. 559)");
    general.surviving_spouse_joint_return_review = {
      death_record_reference: "april:spouse.death_date",
      no_personal_representative_appointed_verified: true,
      surviving_spouse_signs_verified: true,
    };
  }
}

// ─── digital assets, credit disallowance, saver's credit distributions ───────

function digitalAssets(ctx: MapContext): boolean {
  const r = ctx.r;
  const sold = yesNo(r, "profile.household.tax_situation_indicators.is_sale_of_virtual_currency") ?? false;
  // Digital assets received as income (wages_income maps the amount) also answer Yes.
  const received = ctx.people.some(([who]) => Number(r.peek(`profile.${who}.other_income.digital_assets_ordinary_income_amt`) ?? 0) > 0);
  if (!sold && !received) {
    r.assume("Digital assets: answered No unless April records a sale or digital-asset income (April asks about sales only, not every receipt)");
  }
  return sold || received;
}

const DISALLOWANCE = "profile.primary.elections_and_disallowances.disallowances";

/** CTC/ODC and AOTC disallowed in a prior year → reviewed notice facts on `general` + Form 8862. */
function creditDisallowance(ctx: MapContext): { ctc: boolean; aotc: boolean } {
  const r = ctx.r;
  const ctc = (yesNo(r, `${DISALLOWANCE}.is_ctc_odc_disallowed`) ?? false) ||
    (yesNo(r, `${DISALLOWANCE}.is_ctc_disallowed`) ?? false); // catalog option key alias
  const aotc = yesNo(r, `${DISALLOWANCE}.is_aotc_disallowed`) ?? false;
  // Form 8862 is filed only for a credit claimed this year; OpenTax's credit
  // nodes need their own source (dependents / Form 8863 students) to take it.
  const hasDependents = r.arr("profile.related_parties") > 0;
  const hasStudents = r.arr("profile.form_staging_data.educational_expenses") > 0;
  if (ctc && !hasDependents) r.warnings.push("is_ctc_odc_disallowed=true but no dependents; CTC/ODC not claimed, Form 8862 not sent");
  if (aotc && !hasStudents) r.warnings.push("is_aotc_disallowed=true but no education expenses; AOTC not claimed, Form 8862 not sent");
  return { ctc: ctc && hasDependents, aotc: aotc && hasStudents };
}

const noticeRef = (credit: string) => `april:${DISALLOWANCE.slice(8)}.is_${credit}_disallowed`;

function mapCreditDisallowance(ctx: MapContext): OpenTaxForm[] {
  const { r, year, general } = ctx;
  const { ctc, aotc } = creditDisallowance(ctx);
  const review = (credit: string) => ({
    disallowed_year: year - 1,
    notice_reference: noticeRef(credit),
    notice_copy_reference: `${noticeRef(credit)}:notice-copy`,
    taxpayer_ssn: SYNTHETIC_SSN.T,
    nonclerical_disallowance_verified: true,
    no_active_ban_verified: true,
  });
  if (ctc || aotc) {
    r.assume(`Form 8862: a credit April marks disallowed was disallowed in ${year - 1} (non-clerical), no 2- or 10-year ban is active, and the filer is recertifying on Form 8862 this year`);
  }
  if (ctc) general.prior_ctc_disallowance_review = review("ctc");
  if (aotc) general.prior_aotc_disallowance_review = review("aotc");
  if (!ctc && !aotc) return [];
  const y = year - 1;
  return [{
    node_type: "f8862",
    data: compact({
      claim_ctc: ctc || undefined,
      ctc_disallowed_year: ctc ? y : undefined,
      ctc_disallowance_notice_reference: ctc ? noticeRef("ctc") : undefined,
      claim_aotc: aotc || undefined,
      aotc_disallowed_year: aotc ? y : undefined,
      aotc_disallowance_notice_reference: aotc ? noticeRef("aotc") : undefined,
      credit_disallowance_ban_active: false,
    }),
  }];
}

/** Form 8880 line 4: April gives one Jan 1 TY-3 … Dec 31 TY total per filer. */
function mapSaverDistributions(ctx: MapContext, filingStatus: string | undefined): void {
  const { r, year, general } = ctx;
  const amt: Record<Owner, number> = { T: 0, S: 0 };
  for (const [who, owner] of ctx.people) {
    amt[owner] = r.num(`profile.${who}.basic_info.pension.distributions_taken.over_prior_3_years`);
  }
  if (amt.T <= 0 && amt.S <= 0) return;
  const extended = r.peek("profile.household.tax_situation_indicators.is_filed_extension_previously") === true;
  const due = extended
    ? { filing_due_date: `${year + 1}-10-15`, extension_confirmation_ref: "april:household.tax_situation_indicators.is_filed_extension_previously" }
    : { filing_due_date: `${year + 1}-04-15` };
  const src = (who: Who) => `april:${who}.basic_info.pension.distributions_taken.over_prior_3_years`;
  const received = `${year - 1}-12-31`;
  const assumeLedger = () => r.assume(`Form 8880 line 4: April's lookback distribution total is one prior-year (${received}) distribution from a qualifying plan, all of it counted on line 4`);

  if (filingStatus === "mfj") {
    assumeLedger();
    r.assume("Form 8880 line 4 (MFJ): the filers also filed jointly in the distribution year");
    general.form8880_joint_distribution_review = {
      ...due,
      reviewed_distribution_sources_ref: "april:basic_info.pension.distributions_taken",
      entries: ctx.people.filter(([, o]) => amt[o] > 0).map(([who, o]) => ({
        recipient: o,
        received_date: received,
        qualifying_amount: amt[o],
        source_document_ref: src(who),
        filed_jointly_in_distribution_year: true,
        distribution_year_return_ref: `april:assumed-joint-${year - 1}-return`,
      })),
      no_other_qualifying_distributions_in_lookback: true,
    };
    return;
  }
  if (amt.S > 0) r.warnings.push(`spouse distributions_taken ${amt.S} on a ${filingStatus} return; only the taxpayer's distributions count on Form 8880`);
  if (amt.T <= 0) return;
  // OpenTax's nonjoint ledger must list each current-year 1099-R exactly; April has only a total.
  const base = "profile.form_staging_data.retirement.f1099r_forms";
  const has1099R = Array.from({ length: r.arr(base) }, (_, i) => i).some((i) =>
    Number(r.peek(`${base}[${i}].gross_distribution`) ?? 0) > 0 &&
    r.peek(`${base}[${i}].input_form_addressing_info.recipients[0]._id`) !== ctx.ids.S
  );
  if (has1099R) {
    r.notComparable(["schedule3_line4", "line20", "line22"], "Form 8880 line 4: the taxpayer has current-year Forms 1099-R, and OpenTax's nonjoint ledger needs each one itemized; April gives one 3-year total, so line 4 is not sent");
    return;
  }
  assumeLedger();
  general.form8880_nonjoint_distribution_review = {
    taxpayer_ssn: SYNTHETIC_SSN.T,
    reviewed_by: "april",
    reviewed_on: `${year + 1}-01-01`,
    ...due,
    reviewed_distribution_sources_ref: "april:basic_info.pension.distributions_taken",
    complete_distribution_inventory_confirmed: true,
    entries: [{
      recipient_ssn: SYNTHETIC_SSN.T,
      received_date: received,
      gross_amount: amt.T,
      source_document_ref: src("primary"),
      classification_review_ref: src("primary"),
      treatment: "included",
    }],
  };
}

// ─── payments ─────────────────────────────────────────────────────────────────

/** Split a total into four quarterly amounts (cents exact; remainder on Q4). */
function evenSplit(total: number): number[] {
  const cents = Math.round(total * 100);
  const q = Math.floor(cents / 4);
  return [q, q, q, cents - 3 * q].map((c) => c / 100);
}

function mapEstimatedPayments(ctx: MapContext): OpenTaxForm[] {
  const { r, year } = ctx;
  const total = r.num("profile.primary.estimated_tax_payments.federal.payment.amount");
  const applied = r.num("profile.primary.elections_and_disallowances.localities.federal.refund_applied_from_last_years_tax_refund");
  if (total < 0 || applied < 0) r.errors.push("estimated payments / prior-year refund applied: negative amount");
  if (total <= 0 && applied <= 0) return [];
  const data: Record<string, unknown> = {};
  if (total > 0) {
    r.assume(`Estimated payments: April's federal total is split evenly over the four ${year} due dates (Apr 15, Jun 16, Sep 15, Jan 15) and paid on time by the taxpayer`);
    const dates = year === 2025
      ? ["2025-04-15", "2025-06-16", "2025-09-15", "2026-01-15"]
      : [`${year}-04-15`, `${year}-06-15`, `${year}-09-15`, `${year + 1}-01-15`];
    const records: Record<string, unknown>[] = [];
    evenSplit(total).forEach((amount, k) => {
      if (amount <= 0) return;
      const q = `q${k + 1}`;
      data[`payment_${q}`] = amount;
      data[`payment_${q}_date`] = dates[k];
      records.push({
        tax_year: year,
        quarter: q,
        amount,
        payer_tin: SYNTHETIC_SSN.T,
        payment_date: dates[k],
        payment_record_reference: `april:estimated_tax_payments.federal.payment.amount#${q}`,
      });
    });
    data.quarter_payment_records = records;
  }
  if (applied > 0) {
    r.assume(`Prior-year refund applied: the accepted ${year - 1} return elected it and the IRS account shows it posted (treated as paid Apr 15)`);
    data.applied_from_prior_year = applied;
    data.prior_year_applied_credit_review = {
      accepted_2024_return_reference: `april:assumed-accepted-${year - 1}-return`,
      irs_account_credit_record_reference: "april:elections_and_disallowances.localities.federal.refund_applied_from_last_years_tax_refund",
      applied_amount: applied,
    };
  }
  return [{ node_type: "f1040es", data }];
}

function mapExtension(ctx: MapContext, filingStatus: string | undefined): OpenTaxForm[] {
  const { r, year } = ctx;
  const ext = "profile.primary.extension.federal";
  const paid = r.num("profile.primary.extension_payments.federal");
  const payingNow = r.num(`${ext}.paying_amt`);
  const line4 = r.num(`${ext}.total_tax_liability_amt`);
  const line5 = r.num(`${ext}.total_payments_amt`);
  const outOfCountry = yesNo(r, `${ext}.is_citizen_out_of_country`);
  if (paid && payingNow && paid !== payingNow) {
    r.warnings.push(`extension_payments.federal ${paid} differs from extension.federal.paying_amt ${payingNow}; the amount paid (extension_payments) is used`);
  }
  let amount = paid || payingNow;
  if (!paid && payingNow) r.assume("Extension: the Form 4868 'amount to pay now' was paid (no separate extension_payments amount in April)");
  if (amount !== Math.round(amount)) {
    r.warnings.push(`extension payment ${amount} rounded to whole dollars (OpenTax payment evidence takes whole dollars)`);
    amount = Math.round(amount);
  }
  if (!amount && !line4 && !line5 && !outOfCountry) return [];
  const data: Record<string, unknown> = compact({
    line_4_total_tax: line4 || undefined,
    line_5_total_payments: line5 || undefined,
    line_7_amount_paying: amount || undefined,
    line_8_out_of_country: outOfCountry,
    extension_previously_filed: r.peek("profile.household.tax_situation_indicators.is_filed_extension_previously") === true || undefined,
  });
  if (amount > 0) {
    r.assume(`Extension payment: paid by the ${year + 1}-04-15 due date with an accepted Form 4868 (April keeps no payment date or confirmation)`);
    data.payment_evidence = compact({
      tax_year: year,
      primary_ssn: SYNTHETIC_SSN.T,
      spouse_ssn: filingStatus === "mfj" ? SYNTHETIC_SSN.S : undefined,
      payment_date: `${year + 1}-04-15`,
      amount,
      payment_confirmation_reference: "april:extension_payments.federal",
      extension_request_reference: "april:assumed-form-4868",
      extension_request_accepted_confirmed: true,
    });
  }
  return [{ node_type: "ext", data }];
}

// ─── Trump accounts (Form 4547) ──────────────────────────────────────────────

function mapF4547(ctx: MapContext): OpenTaxForm[] {
  const r = ctx.r;
  const requests: Record<string, unknown>[] = [];
  for (let i = 0; i < r.arr("profile.related_parties"); i++) {
    const t = `profile.related_parties[${i}].dependent_info.qualifiers.trump_account`;
    const wants = yesNo(r, `${t}.is_wants_contribution`);
    const responsible = r.str(`${t}.responsible_party_owner._id`);
    if (!wants) continue;
    const dob = r.peek(`profile.related_parties[${i}].basic_info.age.birth_date`) as string | undefined;
    const by = dob ? Number(dob.slice(0, 4)) : 0;
    const pilot = by >= 2025 && by <= 2028;
    r.assume("Form 4547: the person opening a Trump account is authorized and confirmed the election; a child born 2025-2028 also requests the $1,000 pilot contribution");
    if (responsible && responsible !== ctx.ids.T && responsible !== ctx.ids.S) {
      r.warnings.push(`related_parties[${i}]: Trump-account responsible party ${responsible} is neither filer`);
    }
    requests.push({
      child_ssn: digits(dependentSsn(i)),
      initial_account_requested: true,
      pilot_contribution_requested: pilot,
      request_confirmed_by_authorized_person: true,
      request_record_reference: `april:related_parties[${i}].dependent_info.qualifiers.trump_account`,
    });
  }
  return requests.length ? [{ node_type: "f4547", data: { requests } }] : [];
}

export const identity: AreaMapper = {
  name: "identity",
  ignore: IGNORE,
  map(ctx): OpenTaxForm[] {
    mapGeneral(ctx);
    mapDependents(ctx);
    const fs = ctx.general.filing_status as string | undefined;
    const dis: Record<Owner, Disability> = {
      T: filerDisability(ctx.r, "primary"),
      S: ctx.hasSpouse ? filerDisability(ctx.r, "spouse") : { disabled: false },
    };
    // Form 2441 deemed earned income (IRC 21(d)(2)) for a student / disabled filer
    // lives on the f2441 item, which deductions_credits builds.
    const g = ctx.general;
    const studentOrDisabled = dis.T.disabled || dis.S.disabled ||
      g.taxpayer_form8880_student_five_months === true || g.spouse_form8880_student_five_months === true;
    if (studentOrDisabled && ctx.r.arr("profile.form_staging_data.cdcc_child_dependent_care_credit") > 0) {
      ctx.r.notComparable(["schedule3_line2", "line20", "line22"], "Form 2441: a filer is a full-time student or disabled, but the deemed-earned-income flags (f2441 taxpayer/spouse_is_full_time_student / _is_disabled, monthly count) are not set on the f2441 item");
    }
    return [
      ...mapScheduleR(ctx, fs, dis),
      ...mapCreditDisallowance(ctx),
      ...mapEstimatedPayments(ctx),
      ...mapExtension(ctx, fs),
      ...mapF4547(ctx),
    ];
  },
};
