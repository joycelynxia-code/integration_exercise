// April profile payload → OpenTax TY2025 f1040 inputs.
//
// Policy (agreed with the tax team):
// - Faithful: map what April stored, do not correct it. Inconsistencies are
//   reported as warnings so diffs can be attributed to data, not engines.
// - Strict: every non-empty payload field must be consumed here or listed in
//   ignore-list.ts, otherwise the case fails (see coverage.ts).
// - Ownership comes from input_form_addressing_info.recipients[]._id.
// - Real SSNs are never sent; each spouse gets a fixed synthetic SSN.
// - The IRA deduction needs MAGI, so it is returned separately and added by
//   the runner on a second pass (see run.ts).

import type { Json } from "./paths.ts";

export type Owner = "T" | "S";
export type OpenTaxForm = { node_type: string; data: Record<string, unknown> };

export type IraPlan = {
  owner: Owner;
  contribution: number;
  age_50_or_older: boolean;
  active_participant: boolean;
  spouse_active_participant: boolean;
  filing_status: string;
  /** Owner has no traditional-IRA distributions or conversions this year. */
  no_ira_distributions: boolean;
};

export type MapResult = {
  year: number;
  forms: OpenTaxForm[];
  ira: IraPlan | null;
  warnings: string[];
  errors: string[];
  /** Concrete payload paths (or subtree prefixes) the mapper read. */
  consumed: Set<string>;
};

export const SYNTHETIC_SSN: Record<Owner, string> = {
  T: "401-23-4561",
  S: "401-23-4562",
};
const digits = (s: string) => s.replace(/\D/g, "");

const FILING_STATUS: Record<string, string> = {
  SINGLE: "single",
  MFJ: "mfj",
  MFS: "mfs",
  HOH: "hoh",
  QSS: "qss",
  QW: "qss",
};

const DISTRIBUTION_CODE: Record<string, string> = {
  ONE: "1", TWO: "2", THREE: "3", FOUR: "4", FIVE: "5", SIX: "6", SEVEN: "7", EIGHT: "8",
};

// ─── payload access with consumption tracking ───────────────────────────────

class Reader {
  readonly consumed = new Set<string>();
  readonly warnings: string[] = [];
  readonly errors: string[] = [];
  constructor(readonly root: Json) {}

  /** Raw lookup of a concrete path ("a.b[0].c"); does not mark consumption. */
  peek(path: string): Json | undefined {
    let cur: Json | undefined = this.root;
    for (const part of path.match(/[^.[\]]+/g) ?? []) {
      if (cur === null || cur === undefined || typeof cur !== "object") return undefined;
      cur = Array.isArray(cur) ? cur[Number(part)] : (cur as Record<string, Json>)[part];
    }
    return cur;
  }

  /** Read a value and mark it (and its subtree) consumed. */
  take(path: string): Json | undefined {
    this.consumed.add(path);
    return this.peek(path);
  }

  num(path: string): number {
    const v = this.take(path);
    if (v === null || v === undefined || v === "") return 0;
    const n = typeof v === "number" ? v : Number(v);
    if (!Number.isFinite(n)) {
      this.errors.push(`${path}: expected a number, got ${JSON.stringify(v)}`);
      return 0;
    }
    return n;
  }

  str(path: string): string | undefined {
    const v = this.take(path);
    return v === null || v === undefined || v === "" ? undefined : String(v);
  }

  bool(path: string): boolean {
    return this.take(path) === true;
  }

  arr(path: string): number {
    const v = this.peek(path);
    return Array.isArray(v) ? v.length : 0;
  }

  /** Mark a field consumed only when it is empty; a non-empty value is left
   * for coverage to report as unsupported. */
  onlyIfEmpty(path: string): void {
    const v = this.peek(path);
    if (v === null || v === undefined || v === 0 || v === false || v === "") this.consumed.add(path);
  }
}

// ─── helpers ────────────────────────────────────────────────────────────────

/** Drop absent values. Zeros and false are kept: OpenTax requires some of them
 * (e.g. W-2 box 2, box 14 is_state_sdi_pfml). Fields in OPTIONAL_ZERO are
 * dropped when 0 because OpenTax rejects 0 for them (a year or percentage). */
const OPTIONAL_ZERO = new Set(["box11_first_year_roth", "box9a_pct_total"]);
function compact(obj: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(obj).filter(([k, v]) =>
      v !== undefined && v !== null && v !== "" && !(v === 0 && OPTIONAL_ZERO.has(k))
    ),
  );
}

function ageAtYearEnd(dob: string | undefined, year: number): number | undefined {
  if (!dob) return undefined;
  const [y, m, d] = dob.split("-").map(Number);
  // Age on Dec 31 of the tax year. IRS: you attain an age the day before your
  // birthday, so someone born Jan 1 of the next year is a year older.
  return year - y + (m === 1 && d === 1 ? 1 : 0);
}

function ownerOf(r: Reader, base: string, ids: Record<Owner, string | undefined>, label: string): Owner {
  const n = r.arr(`${base}.input_form_addressing_info.recipients`);
  if (n !== 1) {
    // Some forms (e.g. 1099-NEC under a business) have no recipient; callers decide.
    if (n > 1) r.errors.push(`${label}: ${n} recipients; expected exactly one`);
    return "T";
  }
  const id = r.str(`${base}.input_form_addressing_info.recipients[0]._id`);
  if (id && id === ids.T) return "T";
  if (id && id === ids.S) return "S";
  r.errors.push(`${label}: recipient _id ${id} matches neither primary nor spouse`);
  return "T";
}

function stateBoxes(r: Reader, base: string, label: string) {
  const n = r.arr(`${base}.state_input_form_info`);
  if (n > 1) r.errors.push(`${label}: ${n} state entries; only one is supported`);
  if (n === 0) return {};
  const s = `${base}.state_input_form_info[0]`;
  return {
    state: r.str(`${s}.state`),
    amount: r.num(`${s}.state_amount`),
    withheld: r.num(`${s}.state_tax_withheld`),
  };
}

// ─── sections ───────────────────────────────────────────────────────────────

function mapGeneral(r: Reader, year: number, hasSpouse: boolean): Record<string, unknown> {
  const fsRaw = r.str("profile.household.filing_status.federal");
  const filing_status = fsRaw ? FILING_STATUS[fsRaw.toUpperCase()] : undefined;
  if (!filing_status) r.errors.push(`household.filing_status.federal: unsupported value ${JSON.stringify(fsRaw)}`);

  const person = (who: "primary" | "spouse", prefix: "taxpayer" | "spouse", owner: Owner) => {
    const b = `profile.${who}.basic_info`;
    const middle = r.str(`${b}.name.middle_name`);
    const student = r.str(`${b}.education.student_status`);
    if (student && student !== "NONE") {
      r.errors.push(`${who}.basic_info.education.student_status=${student}: student handling (Form 8880 / education) not mapped`);
    }
    if (r.bool(`${b}.disability.is_disabled`)) {
      r.errors.push(`${who}.basic_info.disability.is_disabled=true: Schedule R / disability not mapped`);
    }
    const dob = r.str(`${b}.age.birth_date`);
    return {
      [`${prefix}_first_name`]: r.str(`${b}.name.first_name`),
      [`${prefix}_last_name`]: r.str(`${b}.name.last_name`),
      [`${prefix}_middle_initial`]: middle?.slice(0, 1),
      [`${prefix}_suffix`]: r.str(`${b}.name.suffix`),
      [`${prefix}_ssn`]: SYNTHETIC_SSN[owner],
      // April does not store these; assume a normal, valid SSN (required for the senior deduction / CTC).
      [`${prefix}_ssn_valid_for_employment`]: true,
      [`${prefix}_ssn_issued_before_due_date`]: true,
      [`${prefix}_dob`]: dob,
      [`${prefix}_age_65_or_older`]: (ageAtYearEnd(dob, year) ?? 0) >= 65,
      [`${prefix}_blind`]: r.bool(`${b}.tax_situation_indicators.is_blind`),
      [`${prefix}_can_be_claimed_as_dependent`]: r.bool(
        `${b}.person_claimed_as_dependent_check.is_possible_to_be_claimed_as_dependent_of_another`,
      ),
      // Form 8880 (saver's credit) eligibility answers.
      [`${prefix}_form8880_student_five_months`]: !!student && student !== "NONE",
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
  const general: Record<string, unknown> = {
    filing_status,
    ...person("primary", "taxpayer", "T"),
    ...(hasSpouse ? person("spouse", "spouse", "S") : {}),
    address_line1: r.str(`${a}.address_line_1`),
    address_line2: r.str(`${a}.apt_number`),
    address_city: r.str(`${a}.city`),
    address_state: r.str(`${a}.state`),
    address_zip: r.str(`${a}.zip_code`),
    // The 1040 digital-assets yes/no question is not in the payload; any
    // digital-asset income amount fails coverage, so "No" is the only case that reaches here.
    digital_assets: false,
  };
  // ── EIC attestations ──────────────────────────────────────────────────────
  // OpenTax allows EIC only with explicit review facts. April does not ask
  // them directly; derive what its answers support and assume the rest
  // (listed in README "Assumptions").
  const claimable = (who: "primary" | "spouse") =>
    r.peek(`profile.${who}.basic_info.person_claimed_as_dependent_check.is_possible_to_be_claimed_as_dependent_of_another`);
  const notClaimable = claimable("primary") === false && (!hasSpouse || claimable("spouse") === false);
  // April only collects US home addresses.
  general.main_home_in_us_over_half_year = true;
  general.eic_tax_residency_review = {
    status: "all_year_resident",
    taxpayer_status_record_reference: "april:assumed-us-resident-all-year",
    ...(filing_status === "mfj" && { spouse_status_record_reference: "april:assumed-us-resident-all-year" }),
  };
  // Prior EIC disallowance: April asks it in the "Disallowed credits" section
  // (only shown when the filer selects it, so absent means "no").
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

  if (hasSpouse) {
    if (r.bool("profile.spouse.is_dead")) {
      r.errors.push("spouse.is_dead=true: deceased spouse handling not mapped");
    }
  }
  // Every key is emitted (compact drops empties) except the SSN-validity flags, which must stay true.
  return compact(general);
}

// ─── dependents ───────────────────────────────────────────────────────────────

// April's field catalog does not publish the option values for relationship,
// months-in-home or months-as-student, so values are normalized defensively and
// anything unrecognized fails the case rather than being guessed.

/** April relationship (normalized: uppercase letters only) → OpenTax DependentRelationship. */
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
/** MeF relationship code (Form 1040 dependents column 3). Gendered codes come
 * from April's own answer; a gender-neutral answer (e.g. "SIBLING") leaves it
 * unset, which only blocks the XML export. */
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
/** Gender-neutral "child" answers: son/daughter are taxed identically; only the MeF relationship code differs. */
const NEUTRAL_CHILD = new Set(["CHILD", "SONDAUGHTER", "SONORDAUGHTER"]);

const NUMBER_WORDS: Record<string, number> = {
  ZERO: 0, ONE: 1, TWO: 2, THREE: 3, FOUR: 4, FIVE: 5, SIX: 6, SEVEN: 7, EIGHT: 8,
  NINE: 9, TEN: 10, ELEVEN: 11, TWELVE: 12, ALLYEAR: 12, FULLYEAR: 12, WHOLEYEAR: 12, NONE: 0,
};

/** A 0–12 month count from an April choice ("12", 12, "VALUE_7", "TWELVE", "ALL_YEAR"). */
function monthCount(r: Reader, path: string): number | undefined {
  const v = r.take(path);
  if (v === null || v === undefined || v === "") return undefined;
  let n: number | undefined;
  if (typeof v === "number") n = v;
  else {
    const s = String(v).toUpperCase();
    const letters = s.replace(/[^A-Z]/g, "");
    if (/LESS|UNDER|FEWER|MORE|OVER/.test(s)) n = undefined; // ranges are ambiguous
    else if (/\d/.test(s)) n = Number(s.match(/\d+/)![0]);
    else n = NUMBER_WORDS[letters];
  }
  if (n === undefined || !Number.isInteger(n) || n < 0 || n > 12) {
    r.errors.push(`${path}: cannot read a month count (0-12) from ${JSON.stringify(v)}`);
    return undefined;
  }
  return n;
}

function mapDependents(r: Reader): Record<string, unknown>[] {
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

    const monthsHome = monthCount(r, `${b}.dependent_info.qualifiers.number_months_living_with_taxpayer`);
    if (monthsHome === undefined && !r.errors.some((e) => e.startsWith(`${b}.dependent_info.qualifiers.number_months`))) {
      r.errors.push(`${label}: number_months_living_with_taxpayer is required`);
    }

    // Full-time student: April asks "full-time college student?" and, if so, for how many months.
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

    // Form 8332 release from the custodial parent needs custody facts OpenTax models separately.
    r.onlyIfEmpty(`${b}.dependent_info.qualifiers.is_non_custodial_dependent`);
    r.take(`${b}.basic_info.name.suffix`); // no OpenTax field; no tax effect

    const middle = r.str(`${b}.basic_info.name.middle_name`);
    const last = r.str(`${b}.basic_info.name.last_name`);
    // IRS name control: first four characters of the last name (letters, hyphen, space).
    const nameControl = (last ?? "").toUpperCase().replace(/[^A-Z\- ]/g, "").trimStart().slice(0, 4).trimEnd();
    deps.push({
      first_name: r.str(`${b}.basic_info.name.first_name`),
      last_name: last,
      ...(/^[A-Z]/.test(nameControl) && { name_control: nameControl }),
      ...(middle && { middle_initial: middle.slice(0, 1) }),
      // Real SSNs are never sent. April does not collect SSN validity or
      // citizenship, so assume the common case (same as for filers).
      ssn: `401-23-${String(4601 + i).padStart(4, "0")}`,
      ssn_valid_for_employment: true,
      ssn_issued_before_due_date: true,
      tin_issued_by_due_date: true, // not implied for dependents; CTC and ODC both test it
      us_citizen_national_or_resident: true,
      dob: r.str(`${b}.basic_info.age.birth_date`),
      relationship,
      ...(irs_relationship_code && { irs_relationship_code }),
      months_in_home: monthsHome ?? 0,
      // April asks months lived with the filer *in the US*.
      months_lived_with_you_in_us: monthsHome ?? 0,
      lived_in_us_over_half_year: (monthsHome ?? 0) > 6,
      full_time_student,
      disabled: r.bool(`${b}.basic_info.disability.is_disabled`),
      gross_income: income,
      provided_over_half_own_support: r.bool(`${b}.dependent_info.qualifiers.is_paying_over_half_own_support`),
      taxpayer_provided_over_half_support: r.bool(`${b}.dependent_info.qualifiers.is_taxpayer_providing_over_half_support`),
      // April's question: "married and filing jointly for a reason other than to receive a refund?"
      filed_joint_return_except_refund_only: r.bool(`${b}.basic_info.tax_situation_indicators.is_married_on_final_day_of_tax_year`),
    });
  }
  return deps;
}

function mapW2s(
  r: Reader,
  ids: Record<Owner, string | undefined>,
  statutoryBusinessRef: (owner: Owner, amount: number, label: string) => string | undefined,
): OpenTaxForm[] {
  const forms: OpenTaxForm[] = [];
  const n = r.arr("profile.form_staging_data.jobs");
  for (let i = 0; i < n; i++) {
    const b = `profile.form_staging_data.jobs[${i}].w2_info`;
    const label = `jobs[${i}] W-2`;
    const owner = ownerOf(r, b, ids, label);
    const iss = `${b}.input_form_addressing_info.issuer`;
    const ein = r.str(`${iss}.tin_tax_identification_number`);
    const wages = r.num(`${b}.wages`);
    const statutory = r.bool(`${b}.is_statutory_employee`);

    const box14 = r.arr(`${b}.box14_info`);
    const box14_entries = Array.from({ length: box14 }, (_, k) => {
      const e = `${b}.box14_info[${k}]`;
      const description = r.str(`${e}.description`) ?? "";
      return compact({
        description,
        amount: r.num(`${e}.amount`),
        is_state_sdi_pfml: /\b(SDI|PFML|FLI|TDI)\b/i.test(description),
      });
    }).filter((e) => e.amount);

    const nq = r.num(`${b}.nonqualified_plans`);
    for (const e of box14_entries) {
      if (nq && e.amount === nq && e.is_state_sdi_pfml) {
        r.warnings.push(`${label}: box 11 nonqualified plans (${nq}) equals box 14 "${e.description}"; likely mis-keyed SDI. Sent as entered.`);
      }
    }

    const fit = r.take(`${b}.fit_withheld`);
    if (fit === null) r.warnings.push(`${label}: fit_withheld is null; sent as 0`);

    r.onlyIfEmpty(`${b}.qualified_overtime_amt`);
    const st = stateBoxes(r, b, label);
    const loc = r.arr(`${b}.locality_info`);
    if (loc > 1) r.errors.push(`${label}: ${loc} localities; only one is supported`);

    let schedule_c_business_reference: string | undefined;
    if (statutory) schedule_c_business_reference = statutoryBusinessRef(owner, wages, label);

    forms.push({
      node_type: "w2",
      data: compact({
        employer_name: r.str(`${iss}.name`),
        employer_ein: ein ? digits(ein) : undefined,
        employer_address_line1: r.str(`${iss}.address.address_line_1`),
        employer_address_line2: r.str(`${iss}.address.apt_number`),
        employer_address_city: r.str(`${iss}.address.city`),
        employer_address_state: r.str(`${iss}.address.state`),
        employer_address_zip: r.str(`${iss}.address.zip_code`),
        employee_ssn: SYNTHETIC_SSN[owner],
        source_document_reference: `april:${label}`,
        box1_wages: wages,
        box2_fed_withheld: r.num(`${b}.fit_withheld`),
        box3_ss_wages: r.num(`${b}.social_security_wages`),
        box4_ss_withheld: r.num(`${b}.social_security_tax_withheld`),
        box5_medicare_wages: r.num(`${b}.medicare_wages`),
        box6_medicare_withheld: r.num(`${b}.medicare_tax_withheld`),
        box7_ss_tips: r.num(`${b}.social_security_tips`),
        box8_allocated_tips: r.num(`${b}.allocated_tips`),
        box10_dep_care: r.num(`${b}.dependent_care_benefits`),
        box11_nonqual_plans: nq,
        box13_statutory_employee: statutory,
        box13_retirement_plan: r.bool(`${b}.is_retirement_plan`),
        box13_third_party_sick: r.bool(`${b}.is_third_party_sick_pay`),
        box14_entries: box14_entries.length ? box14_entries : undefined,
        box15_state: st.state,
        box16_state_wages: st.amount,
        box17_state_withheld: st.withheld,
        schedule_c_business_reference,
      }),
    });
  }
  return forms;
}

type Business = { ref: string; owner: Owner | undefined; statutory: number; index: number };

function mapScheduleC(r: Reader, businesses: Business[]): OpenTaxForm[] {
  const forms: OpenTaxForm[] = [];
  for (const biz of businesses) {
    const b = `profile.form_staging_data.schedule_c_businesses[${biz.index}]`;
    const label = `schedule_c_businesses[${biz.index}]`;
    const inc = `${b}.income_statement.income`;
    const exp = `${b}.income_statement.expenses`;
    const gross = r.num(`${inc}.total_gross_receipts_amount`);

    // 1099-NECs are supporting documents for April's gross receipts; April's
    // Schedule C line 1 is authoritative, so the 1099-NEC itself is not sent.
    const necs = r.arr(`${b}.f1099nec_forms`);
    let necTotal = 0;
    for (let k = 0; k < necs; k++) {
      const f = `${b}.f1099nec_forms[${k}]`;
      necTotal += r.num(`${f}.nonemployee_compensation_amt`);
      r.take(`${f}.input_form_addressing_info.issuer.name`);
      r.take(`${f}.input_form_addressing_info.issuer.tin_tax_identification_number`);
      r.onlyIfEmpty(`${f}.fit_withheld`); // withholding would need the 1099-NEC node
      r.onlyIfEmpty(`${f}.excess_golden_parachute_pmt_amt`);
    }
    r.take(`${inc}.is_1099miscnec_withholding`); // UI flag; amounts are enforced above
    const statutoryAmt = r.num(`${inc}.total_statutory_wages_amt`);
    if (necs && Math.abs(necTotal - gross) > 1) {
      r.warnings.push(
        `${label}: 1099-NEC total ${necTotal.toFixed(2)} ≠ Schedule C gross receipts ${gross.toFixed(2)}` +
          (statutoryAmt ? ` (statutory W-2 wages ${statutoryAmt.toFixed(2)} also on this business — likely the same income)` : "") +
          ". Following April's gross receipts; 1099-NEC not sent.",
      );
    }
    if (statutoryAmt && Math.abs(statutoryAmt - biz.statutory) > 1) {
      r.warnings.push(`${label}: total_statutory_wages_amt ${statutoryAmt} ≠ linked statutory W-2 box 1 total ${biz.statutory.toFixed(2)}`);
    }

    // Flags that imply data April did not collect.
    for (const [flag, what] of [
      ["is_business_vehicles", "vehicle expenses"],
      ["is_business_depreciable_assets", "depreciable assets"],
    ] as const) {
      if (r.bool(`${b}.${flag}`)) r.warnings.push(`${label}: ${flag}=true but no ${what} data in payload; nothing sent`);
    }
    for (const flag of ["is_business_cogs", "is_business_returns_allowances", "is_other_business_expenses"]) {
      if (r.bool(`${b}.${flag}`)) r.errors.push(`${label}: ${flag}=true is not mapped yet`);
    }
    if (r.bool(`${b}.home_business.is_home_business`)) r.errors.push(`${label}: home office is not mapped yet`);
    r.take(`${b}.is_work_and_home_same_address`);
    r.take(`${b}.is_schedule_c_filed_last_year`);
    r.take(`${b}.business_setup`);
    r.take(`${b}.qualified_business_income_deduction_info.qbi_category`);
    r.take(`${exp}.expense_types`); // UI groupings
    r.onlyIfEmpty(`${b}.qualified_tips_amt`);
    r.onlyIfEmpty(`${b}.qualified_overtime_amt`);
    r.onlyIfEmpty(`${b}.depreciation_carryover_disallowed_deduction_prior_year`);
    r.onlyIfEmpty(`${b}.health_insurance.health_insurance_premiums_paid_amt`);

    forms.push({
      node_type: "schedule_c",
      data: compact({
        business_reference: biz.ref,
        proprietor_recipient: biz.owner,
        line_a_principal_business: r.str(`${b}.business_description.business_activity`),
        line_b_business_code: r.str(`${b}.business_code_number`),
        // April does not collect these; assume the common case.
        line_f_accounting_method: "cash",
        line_g_material_participation: true,
        statutory_employee: biz.statutory > 0,
        // IRS Schedule C line 1 includes statutory-employee W-2 box 1, and
        // OpenTax requires it to equal the linked W-2s exactly.
        line_1_gross_receipts: Math.round((gross + biz.statutory) * 100) / 100,
        line_6_other_income: r.num(`${inc}.other_income_info.amount`),
        line_15_insurance: r.num(`${exp}.insurance_amount`),
        line_20a_rent_vehicles: r.num(`${exp}.rental.machinery_and_equipment_rent_amount`),
        line_20b_rent_other: r.num(`${exp}.rental.other_business_property_rent_amount`),
        line_21_repairs: r.num(`${exp}.repairs_and_maintenance_amount`),
        line_22_supplies: r.num(`${exp}.supplies_expense_amount`),
        line_23_taxes_licenses: r.num(`${exp}.taxes_licenses_amount`),
        line_24a_travel: r.num(`${exp}.travel_amount`),
        line_24b_meals: r.num(`${exp}.meals.other_meals_expense_amount`),
        line_25_utilities: r.num(`${exp}.utilities_amount`),
      }),
    });
  }
  return forms;
}

/** Box 11 is a DATE question in April's interview but some payloads hold a bare year. */
function firstRothYear(r: Reader, path: string): number | undefined {
  const v = r.take(path);
  if (v === null || v === undefined || v === "") return undefined;
  const year = typeof v === "number" ? v : Number(String(v).slice(0, 4));
  if (!Number.isInteger(year) || year < 1998 || year > 2100) {
    r.errors.push(`${path}: cannot read a year from ${JSON.stringify(v)}`);
    return undefined;
  }
  return year;
}

function mapF1099Rs(r: Reader, ids: Record<Owner, string | undefined>, names: Record<Owner, string | undefined>): OpenTaxForm[] {
  const forms: OpenTaxForm[] = [];
  const base = "profile.form_staging_data.retirement.f1099r_forms";
  const n = r.arr(base);
  for (let i = 0; i < n; i++) {
    const b = `${base}[${i}]`;
    const label = `f1099r_forms[${i}]`;
    const owner = ownerOf(r, b, ids, label);
    const iss = `${b}.input_form_addressing_info.issuer`;
    const ein = r.str(`${iss}.tin_tax_identification_number`);

    const ownerName = r.str(`${b}.form_owner_first_name`);
    if (ownerName && names[owner] && ownerName.toLowerCase() !== names[owner]!.toLowerCase()) {
      r.warnings.push(`${label}: form_owner_first_name "${ownerName}" but recipient _id is ${owner === "T" ? "primary" : "spouse"} (${names[owner]}); using recipient _id`);
    }

    const codes = (r.take(`${b}.distribution_codes`) as Json[] | null) ?? [];
    for (let k = 0; k < codes.length; k++) r.take(`${b}.distribution_codes[${k}]`);
    const mapped = codes.map((c) => DISTRIBUTION_CODE[String(c)] ?? String(c));
    if (mapped.length === 0) r.errors.push(`${label}: no distribution code`);
    if (mapped.length > 2) r.errors.push(`${label}: ${mapped.length} distribution codes; max 2`);

    const notDetermined = r.bool(`${b}.is_taxable_amount_not_determined`);
    const gross = r.num(`${b}.gross_distribution`);
    const taxable = r.num(`${b}.taxable_amount`);
    if (notDetermined && taxable === gross && gross > 0) {
      r.warnings.push(`${label}: box 2b "not determined" is checked but taxable_amount equals gross (${gross}); sent as entered`);
    }

    if (r.bool(`${b}.is_rolled_over`)) r.errors.push(`${label}: rollovers are not mapped yet`);
    if (r.bool(`${b}.is_backdoor_roth_rollover`)) r.errors.push(`${label}: backdoor Roth is not mapped yet`);
    const st = stateBoxes(r, b, label);

    forms.push({
      node_type: "f1099r",
      data: compact({
        payer_name: r.str(`${iss}.name`),
        payer_ein: ein ? digits(ein) : undefined,
        recipient_ssn: SYNTHETIC_SSN[owner],
        ts: owner, // OpenTax's 1099-R owner (T/S); must agree with recipient_ssn
        box1_gross_distribution: gross,
        box2a_taxable_amount: taxable,
        box2b_not_determined: notDetermined,
        box2b_total_dist: r.bool(`${b}.is_total_distribution`),
        box3_capital_gain: r.num(`${b}.capital_gain`),
        box4_federal_withheld: r.num(`${b}.fit_withheld`),
        box5_employee_contributions: r.num(`${b}.employee_contributions_amt`),
        box7_distribution_code: mapped[0],
        box7_code2: mapped[1],
        box7_ira_simple_indicator: r.bool(`${b}.is_ira_sep_simple`),
        box9a_pct_total: r.num(`${b}.percentage_of_total_distribution`),
        box11_first_year_roth: firstRothYear(r, `${b}.first_year_of_designated_roth_contribution`),
        box14_state_tax: st.withheld,
        box15_payer_state: st.state,
        box16_state_distribution: st.amount,
      }),
    });
  }
  return forms;
}

function mapSsa(r: Reader, who: "primary" | "spouse", owner: Owner): OpenTaxForm[] {
  const base = `profile.${who}.retirement.fssa1099_forms`;
  const n = r.arr(base);
  return Array.from({ length: n }, (_, i) => {
    const b = `${base}[${i}]`;
    return {
      node_type: "ssa1099",
      data: compact({
        payer_name: "Social Security Administration",
        recipient_tin: digits(SYNTHETIC_SSN[owner]),
        box3_gross_benefits: r.num(`${b}.ssa_benefits_paid`),
        box4_repaid: r.num(`${b}.benefits_repaid_to_ssa`),
        box5_net_benefits: r.num(`${b}.ssa_net_benefits`),
        box6_federal_withheld: r.num(`${b}.fit_withheld`),
      }),
    };
  });
}

function mapF1099Ints(r: Reader, ids: Record<Owner, string | undefined>): OpenTaxForm[] {
  const base = "profile.form_staging_data.interest_income.f1099int_forms";
  const n = r.arr(base);
  return Array.from({ length: n }, (_, i) => {
    const b = `${base}[${i}]`;
    const owner = ownerOf(r, b, ids, `f1099int_forms[${i}]`);
    const iss = `${b}.input_form_addressing_info.issuer`;
    const tin = r.str(`${iss}.tin_tax_identification_number`);
    r.onlyIfEmpty(`${b}.foreign_country_or_us_possession`);
    return {
      node_type: "f1099int",
      data: compact({
        payer_name: r.str(`${iss}.name`),
        payer_tin: tin ? digits(tin) : undefined,
        recipient_tin: digits(SYNTHETIC_SSN[owner]),
        // Distinguishes several copies from one payer (e.g. two accounts).
        source_document_reference: `april:f1099int_forms[${i}]`,
        box1: r.num(`${b}.interest_income_amount`),
        box2: r.num(`${b}.early_withdrawal_penalty_amount`),
        box3: r.num(`${b}.interest_us_savings_bond_treasury_obligations_amount`),
        box4: r.num(`${b}.fit_withheld`),
        box5: r.num(`${b}.investment_expenses_amount`),
        box6: r.num(`${b}.foreign_tax_paid_amount`),
        box8: r.num(`${b}.tax_exempt_interest_amount`),
        box9: r.num(`${b}.specified_private_activity_bond_interest_amount`),
      }),
    };
  });
}

function mapCharity(r: Reader, people: Array<"primary" | "spouse">): OpenTaxForm[] {
  let cash = 0;
  let noncash = 0;
  for (const who of people) {
    cash += r.num(`profile.${who}.charity.gifts_by_cash_check_amt`);
    noncash += r.num(`profile.${who}.charity.gifts_not_by_cash_check_amt`);
  }
  if (noncash > 500) r.warnings.push(`noncash charity ${noncash} > $500 needs Form 8283 detail; not collected`);
  if (!cash && !noncash) return [];
  // OpenTax refuses unclassified line 11/12 totals. April does not record the
  // recipient type, so assume the common case: gifts to 50%-limit public
  // charities, noncash property that is not appreciated capital-gain property.
  return [{
    node_type: "schedule_a",
    data: compact({
      cash_contributions_to_50_percent_organizations: cash || undefined,
      noncash_contribution_items: noncash
        ? [{ source: "april:charity.gifts_not_by_cash_check_amt", amount: noncash, category: "noncash_50" }]
        : undefined,
    }),
  }];
}

function mapIra(
  r: Reader,
  people: Array<["primary" | "spouse", Owner]>,
  ages: Record<Owner, number | undefined>,
  coveredByPlan: Record<Owner, boolean>,
  filing_status: string,
  ira1099rOwners: Set<Owner>,
): IraPlan | null {
  const contributors: Array<{ owner: Owner; amount: number }> = [];
  for (const [who, owner] of people) {
    const pc = `profile.${who}.retirement.plan_contributions`;
    const amount = r.num(`${pc}.traditional_ira_amount`);
    r.onlyIfEmpty(`${pc}.is_trad_py_excess_contributions`);
    const yearEnd = r.num(`${pc}.year_end_trad_ira_amt`);
    const f = `profile.${who}.retirement.form_8606`;
    r.onlyIfEmpty(`${f}.is_prior_nondeductible_contribution`);
    r.onlyIfEmpty(`${f}.fthb_expenses_amt`);
    r.onlyIfEmpty(`${f}.basis_conversions_rollovers_amt`);
    r.onlyIfEmpty(`${f}.basis_roth_ira_contributions_amt`);
    const basis = r.num(`${f}.traditional_iras_basis_amt`);
    const nextYear = r.num(`${f}.ctyplus1_contribution_amt`);
    if (basis && ira1099rOwners.has(owner)) {
      r.errors.push(`${who}: IRA basis ${basis} with traditional IRA distributions needs Form 8606 Part I; not mapped yet`);
    } else if (basis || yearEnd) {
      r.warnings.push(
        `${who}: Form 8606 data (basis ${basis}, year-end value ${yearEnd}) not sent; no traditional IRA distributions for this person so it does not change the 1040`,
      );
    }
    if (nextYear) {
      r.warnings.push(`${who}: ctyplus1_contribution_amt ${nextYear} (contribution made in the next year for this tax year) — assumed already included in traditional_ira_amount ${amount}`);
    }
    if (amount) contributors.push({ owner, amount });
  }
  if (contributors.length === 0) return null;
  if (contributors.length > 1) {
    r.errors.push("both spouses made traditional IRA contributions; OpenTax's IRA worksheet takes one contribution");
    return null;
  }
  const { owner, amount } = contributors[0];
  const other: Owner = owner === "T" ? "S" : "T";
  return {
    owner,
    contribution: amount,
    age_50_or_older: (ages[owner] ?? 0) >= 50,
    active_participant: coveredByPlan[owner],
    spouse_active_participant: coveredByPlan[other],
    filing_status,
    no_ira_distributions: !ira1099rOwners.has(owner),
  };
}

// ─── entry point ────────────────────────────────────────────────────────────

export function mapAprilToOpenTax(payload: Json, year = 2025): MapResult {
  const r = new Reader(payload);
  if (r.peek("profile") === undefined) r.errors.push("payload has no top-level `profile`");

  const hasSpouse = r.peek("profile.spouse") !== undefined && r.peek("profile.spouse") !== null;
  const ids: Record<Owner, string | undefined> = {
    T: r.peek("profile.primary._id") as string | undefined,
    S: hasSpouse ? (r.peek("profile.spouse._id") as string | undefined) : undefined,
  };
  const names: Record<Owner, string | undefined> = {
    T: r.peek("profile.primary.basic_info.name.first_name") as string | undefined,
    S: r.peek("profile.spouse.basic_info.name.first_name") as string | undefined,
  };
  const ages: Record<Owner, number | undefined> = {
    T: ageAtYearEnd(r.peek("profile.primary.basic_info.age.birth_date") as string | undefined, year),
    S: ageAtYearEnd(r.peek("profile.spouse.basic_info.age.birth_date") as string | undefined, year),
  };

  const general = mapGeneral(r, year, hasSpouse);
  const dependents = mapDependents(r);
  if (dependents.length) general.dependents = dependents;
  const declared = r.peek("profile.primary.basic_info.tax_situation_indicators.is_dependents");
  if (declared === true && dependents.length === 0) {
    r.warnings.push("is_dependents=true but related_parties is empty; no dependents sent");
  }
  // OpenTax's "start" node carries general (+ dependents); keep the SSN flags even if compact dropped nothing.
  const forms: OpenTaxForm[] = [{ node_type: "start", data: { general } }];

  // Schedule C businesses: decide refs/owners first so statutory W-2s can link to them.
  const bizCount = r.arr("profile.form_staging_data.schedule_c_businesses");
  const businesses: Business[] = Array.from({ length: bizCount }, (_, i) => {
    // April records the owner on the business; fall back to the statutory W-2 link below.
    const ownerPath = `profile.form_staging_data.schedule_c_businesses[${i}].business_owner_or_signer._id`;
    const ownerId = r.str(ownerPath);
    let owner: Owner | undefined;
    if (ownerId === ids.T) owner = "T";
    else if (ownerId !== undefined && ownerId === ids.S) owner = "S";
    else if (ownerId !== undefined) r.errors.push(`schedule_c_businesses[${i}]: owner _id ${ownerId} matches neither primary nor spouse`);
    return { ref: `april:schedule_c_businesses[${i}]`, owner, statutory: 0, index: i };
  });
  const statutoryTargets = businesses.filter((b) =>
    Number(r.peek(`profile.form_staging_data.schedule_c_businesses[${b.index}].income_statement.income.total_statutory_wages_amt`) ?? 0) > 0
  );
  const statutoryBusinessRef = (owner: Owner, amount: number, label: string) => {
    const candidates = statutoryTargets.filter((b) => b.owner === undefined || b.owner === owner);
    if (candidates.length !== 1) {
      r.errors.push(`${label}: statutory W-2 but ${candidates.length} Schedule C businesses report statutory wages for this person; cannot link`);
      return undefined;
    }
    candidates[0].owner = owner;
    candidates[0].statutory += amount;
    return candidates[0].ref;
  };

  const w2s = mapW2s(r, ids, statutoryBusinessRef);
  for (const b of businesses) {
    if (b.owner === undefined) {
      b.owner = "T";
      if (hasSpouse) r.warnings.push(`schedule_c_businesses[${b.index}]: April does not record the owner; assumed primary`);
    }
  }
  const coveredByPlan: Record<Owner, boolean> = { T: false, S: false };
  for (const w of w2s) {
    if (w.data.box13_retirement_plan === true) {
      coveredByPlan[w.data.employee_ssn === SYNTHETIC_SSN.S ? "S" : "T"] = true;
    }
  }

  const f1099rs = mapF1099Rs(r, ids, names);
  const iraDistOwners = new Set<Owner>(
    f1099rs
      .filter((f) => f.data.box7_ira_simple_indicator === true && f.data.box7_distribution_code !== "T" && f.data.box7_distribution_code !== "Q")
      .map((f) => (f.data.recipient_ssn === SYNTHETIC_SSN.S ? "S" : "T")),
  );
  const people: Array<["primary" | "spouse", Owner]> = hasSpouse
    ? [["primary", "T"], ["spouse", "S"]]
    : [["primary", "T"]];

  forms.push(
    ...w2s,
    ...mapScheduleC(r, businesses),
    ...f1099rs,
    ...people.flatMap(([who, owner]) => mapSsa(r, who, owner)),
    ...mapF1099Ints(r, ids),
    ...mapCharity(r, people.map(([who]) => who)),
  );

  // Schedule B Part III needs an explicit foreign-account answer whenever
  // Schedule B is filed. April asks it on the primary; foreign trusts are not
  // asked, so assume no.
  const foreignAnswer = r.peek("profile.primary.capital_gain_loss.schedule_b.is_foreign_accounts");
  if (typeof foreignAnswer === "boolean") {
    forms.push({
      node_type: "schedule_b_part_iii",
      data: { foreign_accounts_question: foreignAnswer, foreign_trust_question: false },
    });
  }

  for (const [who] of people) {
    // Other income buckets we know about but have not mapped: empty is fine, a value fails coverage.
    r.onlyIfEmpty(`profile.${who}.other_income.espp_income_amt`);
    r.onlyIfEmpty(`profile.${who}.other_income.digital_assets_ordinary_income_amt`);
    r.onlyIfEmpty(`profile.${who}.capital_gain_loss.investment_exp.is_investment_interest_expenses`);
    if (r.bool(`profile.${who}.capital_gain_loss.schedule_b.is_foreign_accounts`)) {
      r.errors.push(`${who}: foreign accounts (Schedule B Part III / FBAR) not mapped`);
    }
    r.take(`profile.${who}.affordable_care_act.localities.all_states.is_household_covered_all_year`);
    r.take(`profile.${who}.affordable_care_act.localities.all_states.is_minimum_essential_coverage`);
  }

  const ira = mapIra(r, people, ages, coveredByPlan, String(general.filing_status ?? ""), iraDistOwners);

  return { year, forms, ira, warnings: r.warnings, errors: r.errors, consumed: r.consumed };
}
