// Deductions & credits: Schedule A (medical, SALT, mortgage interest, gambling
// losses, charity incl. Form 8283 noncash items), educator expenses, 1098-E,
// 1098-T / 8863, HSA / 8889, 1095-A / PTC, child care (2441), energy credits
// (5695), car loan interest (Schedule 1-A).
//
// Owns the single `schedule_a` node: any schedule_a an earlier area emitted is
// merged into it. A `schedule1a` emitted earlier gets the vehicle loans merged in.
//
// Docs: docs/assumptions/deductions_credits.md

import type { IgnoreRule } from "../ignore-list.ts";
import { type AreaMapper, compact, digits, type MapContext, type OpenTaxForm, type Owner, SYNTHETIC_SSN, type Who } from "./core.ts";

const A = "deductions_credits";
const FSD = "profile.form_staging_data";
const key = (v: unknown) => String(v ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
const round = (n: number) => Math.round(n);
/** Placeholder 64-hex record digest (OpenTax wants a SHA-256 of a retained record April doesn't have). */
const sha = (s: string) =>
  Array.from({ length: 8 }, (_, seed) => {
    let h = (0x811c9dc5 ^ seed) >>> 0;
    for (const ch of s) h = Math.imul(h ^ ch.charCodeAt(0), 0x01000193) >>> 0;
    return h.toString(16).padStart(8, "0");
  }).join("");

// ─── people ─────────────────────────────────────────────────────────────────

type Person = { first: string; last: string; ssn: string; dob?: string; disabled: boolean; owner?: Owner; dep?: number };

function filer(ctx: MapContext, owner: Owner): Person {
  const who = owner === "T" ? "primary" : "spouse";
  const r = ctx.r;
  return {
    first: String(r.peek(`profile.${who}.basic_info.name.first_name`) ?? (owner === "T" ? "Taxpayer" : "Spouse")),
    last: String(r.peek(`profile.${who}.basic_info.name.last_name`) ?? "Filer"),
    ssn: SYNTHETIC_SSN[owner],
    dob: r.peek(`profile.${who}.basic_info.age.birth_date`) as string | undefined,
    disabled: false,
    owner,
  };
}

/** Resolve a person `_id` (filer or related party) to name + synthetic SSN. */
function personById(ctx: MapContext, id: string | undefined, label: string): Person | undefined {
  const r = ctx.r;
  if (id && id === ctx.ids.T) return filer(ctx, "T");
  if (id && id === ctx.ids.S) return filer(ctx, "S");
  const n = r.arr("profile.related_parties");
  for (let i = 0; i < n; i++) {
    const b = `profile.related_parties[${i}]`;
    if (id && r.peek(`${b}._id`) === id) {
      return {
        first: String(r.peek(`${b}.basic_info.name.first_name`) ?? "Dependent"),
        last: String(r.peek(`${b}.basic_info.name.last_name`) ?? String(i + 1)),
        ssn: `401-23-${String(4601 + i).padStart(4, "0")}`,
        dob: r.peek(`${b}.basic_info.age.birth_date`) as string | undefined,
        disabled: r.peek(`${b}.basic_info.disability.is_disabled`) === true,
        dep: i,
      };
    }
  }
  r.errors.push(`${label}: _id ${id} matches no filer or related party`);
  return undefined;
}

/** Filers whose items belong on this return (a separate filer's spouse does not). */
const onReturn = (ctx: MapContext) => ctx.people.filter(([w]) => w === "primary" || ctx.general.filing_status === "mfj");

const nameControl = (s: string) => s.toUpperCase().replace(/[^A-Z]/g, "").slice(0, 4) || "XXXX";
const allSsns = (ctx: MapContext) => [
  ...onReturn(ctx).map(([, o]) => SYNTHETIC_SSN[o]),
  ...((ctx.general.dependents as Array<{ ssn: string }> | undefined) ?? []).map((d) => d.ssn),
];

function usAddress(ctx: MapContext, base: string, label: string) {
  const r = ctx.r;
  const line1 = r.str(`${base}.address_line_1`);
  const line2 = r.str(`${base}.apt_number`);
  const city = r.str(`${base}.city`);
  const state = r.str(`${base}.state`);
  const zip = r.str(`${base}.zip_code`);
  if (!line1 && !city && !state && !zip) return undefined;
  if (!line1 || !city || !state || !zip) r.warnings.push(`${label}: incomplete address`);
  return compact({ line1, line2, city, state: state ? key(state).replace(/^STATE/, "").slice(-2) : undefined, zip: zip ? zip.replace(/[^\d-]/g, "") : undefined });
}

function homeAddress(ctx: MapContext) {
  const g = ctx.general;
  if (!g.address_line1 || !g.address_city || !g.address_state || !g.address_zip) return undefined;
  return compact({ line1: g.address_line1, line2: g.address_line2, city: g.address_city, state: g.address_state, zip: String(g.address_zip).slice(0, 5) });
}

// ─── Schedule A ─────────────────────────────────────────────────────────────

function mapScheduleA(ctx: MapContext): OpenTaxForm[] {
  const r = ctx.r;
  const d = "profile.primary.deductions";
  const data: Record<string, unknown> = {
    line_1_medical: r.num(`${d}.medical_and_dental_expenses_amt`) || undefined,
    line_5a_other_state_income_tax: r.num(`${d}.other_state_local_tax_amt`) || undefined,
    line_5b_real_estate_tax: r.num(`${d}.real_estate_taxes_amt`) || undefined,
    line_5c_personal_property_tax: r.num(`${d}.personal_property_taxes_amt`) || undefined,
    line_8a_mortgage_interest_1098: r.num(`${d}.home_mortgage_interest_amt`) || undefined,
  };
  if (data.line_5a_other_state_income_tax) {
    r.assume(`${A}: other state/local taxes are income taxes paid beyond W-2 withholding (Schedule A line 5a), not sales tax`);
  }
  if (data.line_8a_mortgage_interest_1098) {
    r.assume(`${A}: mortgage interest is Form 1098 interest on qualified home acquisition debt within the $750,000 limit (no 1098 detail collected)`);
  }

  // Gambling losses: wages_income owns the path; read it here only if no
  // earlier area did (Schedule A line 16, limited to gambling winnings).
  const glPath = `${d}.gambling_losses_amt`;
  if (!r.consumed.has(glPath)) {
    const losses = r.num(glPath);
    if (losses > 0) {
      const winnings = ctx.forms.filter((f) => f.node_type === "w2g")
        .reduce((s, f) => s + Number(f.data.box1_winnings ?? 0), 0);
      const allowed = Math.min(losses, winnings);
      if (allowed < losses) r.warnings.push(`gambling losses ${losses} limited to W-2G winnings ${winnings}`);
      if (allowed > 0) data.line_16_other_deductions = allowed;
    }
  }

  // Charity.
  let cash = 0;
  let noncashTotal = 0;
  for (const [who] of onReturn(ctx)) {
    cash += r.num(`profile.${who}.charity.gifts_by_cash_check_amt`);
    noncashTotal += r.num(`profile.${who}.charity.gifts_not_by_cash_check_amt`);
  }
  const itemForms = mapNoncashItems(ctx);
  const itemSum = itemForms.reduce((s, f) => s + (f.data.section_a_items as Array<{ fmv: number }>).reduce((t, i) => t + i.fmv, 0), 0);
  if (cash) data.cash_contributions_to_50_percent_organizations = cash;
  if (noncashTotal && itemForms.length) {
    r.warnings.push(`charity: both a noncash total (${noncashTotal}) and itemized noncash gifts (${itemSum}); the items are used`);
  } else if (noncashTotal) {
    if (noncashTotal > 500) r.warnings.push(`noncash charity ${noncashTotal} > $500 without itemized Form 8283 detail`);
    data.noncash_contribution_items = [{ source: "april:charity.gifts_not_by_cash_check_amt", amount: noncashTotal, category: "noncash_50" }];
  }
  if (cash || noncashTotal || itemForms.length) {
    r.assume(`${A}: charity — cash gifts to 50%-limit organizations; noncash gifts are not appreciated capital-gain property (noncash_50)`);
  }

  // Merge any schedule_a an earlier area emitted.
  for (let i = ctx.forms.length - 1; i >= 0; i--) {
    const f = ctx.forms[i];
    if (f.node_type !== "schedule_a") continue;
    for (const [k, v] of Object.entries(f.data)) {
      if (typeof v === "number") data[k] = Number(data[k] ?? 0) + v;
      else if (Array.isArray(v)) data[k] = [...((data[k] as unknown[]) ?? []), ...v];
      else if (data[k] === undefined) data[k] = v;
      else if (JSON.stringify(data[k]) !== JSON.stringify(v)) r.errors.push(`schedule_a.${k}: conflicting values from two areas`);
    }
    ctx.forms.splice(i, 1);
  }
  const out = compact(data);
  return [...(Object.keys(out).length ? [{ node_type: "schedule_a", data: out }] : []), ...itemForms];
}

const FMV_METHOD: Record<string, string> = {
  APPRAISAL: "appraisal", THRIFTSHOPVALUE: "thrift_shop_value", THRIFTSHOP: "thrift_shop_value", THRIFT: "thrift_shop_value",
  CATALOGVALUE: "catalog_value", CATALOG: "catalog_value", COMPARABLESALES: "comparable_sales", COMPARABLE: "comparable_sales",
  FORMULA: "formula", OTHER: "other",
};
const ACQUISITION: Record<string, string> = {
  PURCHASE: "purchase", PURCHASED: "purchase", GIFT: "gift", INHERITANCE: "inheritance", INHERITED: "inheritance",
  EXCHANGE: "exchange", OTHER: "other",
};
const CLOTHING_HOUSEHOLD = /CLOTH|HOUSEHOLD|FURNITURE|ELECTRONIC|APPLIANCE|LINEN/;

/** Noncash gift items → Form 8283 Section A (which feeds Schedule A itself). */
function mapNoncashItems(ctx: MapContext): OpenTaxForm[] {
  const r = ctx.r;
  const base = "profile.primary.charity.noncash_contributions";
  const n = r.arr(base);
  const items: Record<string, unknown>[] = [];
  for (let i = 0; i < n; i++) {
    const b = `${base}[${i}]`;
    const label = `charity.noncash_contributions[${i}]`;
    const fmv = r.num(`${b}.fmv_amt`);
    const methodRaw = r.str(`${b}.fmv_method`);
    const method = methodRaw === undefined ? undefined : FMV_METHOD[key(methodRaw).replace(/METHOD$/, "")];
    if (methodRaw !== undefined && !method) r.errors.push(`${label}: unrecognized fmv_method ${JSON.stringify(methodRaw)}`);
    const acqRaw = r.str(`${b}.donor_acquisition_description`);
    const acq = acqRaw === undefined ? undefined : ACQUISITION[key(acqRaw)];
    if (acqRaw !== undefined && !acq) r.errors.push(`${label}: unrecognized donor_acquisition_description ${JSON.stringify(acqRaw)}`);
    const propRaw = r.str(`${b}.property_description`);
    const vin = r.str(`${b}.vehicle_identification_number`);
    if (vin && fmv > 500) {
      r.notComparable(["schedule_a_line12", "line12"], `${label}: vehicle donation over $500 needs the Form 1098-C acknowledgment (sale proceeds or use), which April does not collect; the vehicle gift is not sent`);
      r.take(b);
      continue;
    }
    if (!fmv) continue;
    if (fmv > 5000) r.warnings.push(`${label}: FMV ${fmv} > $5,000 belongs in Form 8283 Section B (appraisal); sent in Section A`);
    const date = r.str(`${b}.contribution_date`);
    if (date && !date.startsWith(`${ctx.year}-`)) r.warnings.push(`${label}: contribution_date ${date} is not in ${ctx.year}`);
    items.push(compact({
      property_description: propRaw ? propRaw.replace(/_/g, " ").toLowerCase() : "donated property",
      donee_organization_name: r.str(`${b}.charity_name`),
      donee_organization_us_address: usAddress(ctx, `${b}.address`, label),
      date_acquired: r.str(`${b}.donor_acquired_date`),
      date_contributed: date,
      donor_acquisition_description: acq,
      fmv,
      fmv_method: method,
      cost_or_adjusted_basis: r.take(`${b}.donor_cost_basis_amt`) == null ? undefined : r.num(`${b}.donor_cost_basis_amt`),
      charitable_limit_category: "noncash_50",
      is_capital_gain_property: false,
      is_clothing_household: propRaw ? CLOTHING_HOUSEHOLD.test(key(propRaw)) : undefined,
      is_vehicle: vin ? true : undefined,
      vehicle_vin: vin ? vin.toUpperCase().replace(/[^A-Z0-9]/g, "") : undefined,
    }));
  }
  if (!items.length) return [];
  if (items.length > 1) items.forEach((it, i) => { it.similar_item_group = `april-gift-${i + 1}`; });
  return [{ node_type: "f8283", data: { section_a_items: items } }];
}

// ─── adjustments: educator expenses, student loan interest ──────────────────

function mapEducator(ctx: MapContext): OpenTaxForm[] {
  const r = ctx.r;
  const t = r.num("profile.primary.educator_expense_deductions.educator_expenses_amount");
  const s = onReturn(ctx).length > 1 ? r.num("profile.spouse.educator_expense_deductions.educator_expenses_amount") : 0;
  if (!t && !s) return [];
  r.assume(`${A}: educators worked at least 900 hours as K-12 teachers (not asked)`);
  return [{ node_type: "educator_expenses", data: compact({ educator1_expenses: t, educator2_expenses: s || undefined, filing_status: ctx.general.filing_status }) }];
}

function mapStudentLoans(ctx: MapContext): OpenTaxForm[] {
  const r = ctx.r;
  const forms: OpenTaxForm[] = [];
  for (const [who, owner] of onReturn(ctx)) {
    const amt = r.num(`profile.${who}.student_loans.f1098e_form.student_loan_interest_paid`);
    if (!amt) continue;
    forms.push({
      node_type: "f1098e",
      data: { box1_student_loan_interest: amt, borrower_tin: SYNTHETIC_SSN[owner], source_document_reference: `april:${who}.student_loans.f1098e_form` },
    });
  }
  return forms;
}

// ─── education credits (1098-T → Form 8863) ─────────────────────────────────

function mapEducation(ctx: MapContext): OpenTaxForm[] {
  const r = ctx.r;
  const base = `${FSD}.educational_expenses`;
  const n = r.arr(base);
  const forms: OpenTaxForm[] = [];
  const seen = new Set<string>();
  const Y = ctx.year;
  for (let i = 0; i < n; i++) {
    const b = `${base}[${i}]`;
    const label = `educational_expenses[${i}]`;
    let studentId = r.str(`${b}.student._id`);
    const halfTime = r.bool(`${b}.is_at_least_half_time_student`);
    const fourYears = r.bool(`${b}.is_graduate_student`);
    const claimed4 = r.bool(`${b}.is_hope_or_aotc_claimed_already`);
    const felony = r.bool(`${b}.is_student_convict`);
    const m = r.arr(`${b}.f1098t_forms`);
    type School = { name: string; ein?: string; addr?: Record<string, unknown>; received: boolean; box7: boolean; amount: number; ref: string };
    const schools: School[] = [];
    for (let k = 0; k < m; k++) {
      const f = `${b}.f1098t_forms[${k}]`;
      const fl = `${label}.f1098t_forms[${k}]`;
      const amount = r.num(`${f}.payment_qualified_education_expense_amount`);
      const nr = r.arr(`${f}.input_form_addressing_info.recipients`);
      for (let j = 0; j < nr; j++) {
        const rid = r.str(`${f}.input_form_addressing_info.recipients[${j}]._id`);
        if (!studentId) studentId = rid;
        else if (rid && rid !== studentId) r.warnings.push(`${fl}: recipient differs from the student; the student is used`);
      }
      const iss = `${f}.input_form_addressing_info.issuer`;
      const name = r.str(`${iss}.name`);
      const einRaw = digits(r.str(`${iss}.tin_tax_identification_number`) ?? "");
      const addr = usAddress(ctx, `${iss}.address`, fl);
      const received = r.take(`${f}.is_received_f1098t`);
      const box7 = r.bool(`${f}.is_prior_year_1098t_with_box7_checked`);
      if (!amount) continue;
      if (!name || !addr) {
        r.errors.push(`${fl}: Form 8863 needs the school's name and US address`);
        continue;
      }
      if (addr.zip) addr.zip = String(addr.zip).replace(/-/g, "");
      schools.push({
        name, ein: einRaw.length === 9 ? `${einRaw.slice(0, 2)}-${einRaw.slice(2)}` : undefined, addr,
        received: received !== false, box7, amount, ref: `april:${fl}`,
      });
    }
    const expenses = schools.reduce((s, x) => s + x.amount, 0);
    if (!expenses) continue;
    const student = personById(ctx, studentId, label);
    if (!student) continue;
    if (seen.has(student.ssn)) r.warnings.push(`${label}: student appears twice; Form 8863 lists a student once`);
    seen.add(student.ssn);
    const aoc = !claimed4 && halfTime && !fourYears && !felony;
    const credit = aoc ? "aoc" : "llc";
    r.assume(`${A}: 1098-T box 1 = April's qualified expenses (tuition and required fees paid in ${Y}); box 5 scholarships 0, no refunds or other tax-free assistance (not collected)`);
    r.assume(`${A}: education credit type is AOTC when April's AOTC eligibility answers allow it, otherwise LLC`);

    const workpaper = (s: School) => {
      const pay = `${s.ref}:payments`;
      const wp: Record<string, unknown> = {
        payment_record_ids: [pay],
        paid_tuition_required_fees: s.amount, paid_course_materials_to_institution: 0, paid_course_materials_elsewhere: 0,
        outside_materials_needed_for_course: false, institution_materials_required_for_enrollment: false,
        tax_free_assistance_applied_to_expenses: 0, qualified_expense_refunds: 0, expenses_used_for_other_tax_benefits: 0,
      };
      if (s.received) Object.assign(wp, { form1098t_document_id: s.ref, form1098t_box1_payments: s.amount, form1098t_box5_scholarships: 0 });
      else {
        r.assume(`${A}: a missing 1098-T was required but not received; requested ${Y + 1}-02-15 with full cooperation; degree program; academic period from ${Y}-08-15`);
        wp.missing_1098t_exception = {
          reason: "required_but_not_received", student_ssn: student.ssn, institution_name: s.name,
          eligible_educational_institution: true, eligible_institution_record_id: `${s.ref}:institution`, student_enrolled: true,
          enrolled_in_degree_or_credential_program: true, enrollment_record_id: `${s.ref}:enrollment`,
          academic_period_start_date: `${Y}-08-15`, payment_tax_year: Y, assistance_record_id: `${s.ref}:assistance`,
          nonreceipt_basis_record_id: `${s.ref}:nonreceipt`, institution_required_to_furnish_1098t: true,
          requested_1098t_date: `${Y + 1}-02-15`, request_record_id: `${s.ref}:request`, fully_cooperated: true,
          cooperation_record_id: `${s.ref}:cooperation`, return_filing_date: `${Y + 1}-04-15`,
        };
      }
      // Payment and assistance inventories (needed for prior-year box 7 and
      // mixed received/missing schools; harmless otherwise).
      r.assume(`${A}: education expenses paid ${Y}-08-15 from one account; no scholarships or other assistance`);
      Object.assign(wp, {
        payment_sources: [{ student_ssn: student.ssn, institution_name: s.name, tax_year: Y, payment_record_id: pay, payment_date: `${Y}-08-15`, payment_account_record_reference: `${s.ref}:account`, category: "tuition_required_fees", amount: s.amount }],
        assistance_sources: [],
        ...(s.received && s.ein ? { issued_form1098t_source: { student_ssn: student.ssn, institution_name: s.name, tax_year: Y, institution_ein: s.ein, document_id: s.ref, box1_payments: s.amount, box5_scholarships: 0 } } : {}),
      });
      if (s.box7) r.assume(`${A}: prior-year (${Y - 1}) 1098-T with box 7 checked — its box 1 taken as 0`);
      return wp;
    };
    const institutions = schools.map((s) => {
      if (s.box7 && !s.ein) r.errors.push(`${label}: ${s.name}: prior-year 1098-T needs the school EIN`);
      return compact({
        name: s.name, us_address: s.addr, current_year_1098t_received: s.received, prior_year_1098t_received: s.box7,
        prior_year_1098t_source: s.box7 && s.ein
          ? { tax_year: Y - 1, student_ssn: student.ssn, institution_name: s.name, institution_ein: s.ein, document_id: `${s.ref}:${Y - 1}`, box1_payments: 0, box7_early_2025: true }
          : undefined,
        ein: s.ein,
      });
    });
    forms.push({
      node_type: "f8863",
      data: compact({
        credit_type: credit,
        student_name: `${student.first} ${student.last}`,
        student_ssn: student.ssn,
        aoc_claimed_4_prior_years: claimed4,
        enrolled_half_time: halfTime,
        completed_4_years_postsec: fourYears,
        felony_drug_conviction: felony,
        aoc_adjusted_expenses: aoc ? expenses : undefined,
        llc_adjusted_expenses: aoc ? undefined : expenses,
        filing_details: {
          first_name: student.first.slice(0, 20), last_name: student.last.slice(0, 20),
          name_control: nameControl(student.last), institutions,
        },
        education_expense_workpaper: schools.length === 1 ? workpaper(schools[0]) : undefined,
        institution_expense_workpapers: schools.length > 1
          ? schools.map((s) => compact({ institution_ein: s.ein, institution_name: s.name, workpaper: workpaper(s) }))
          : undefined,
      }),
    });
  }
  return forms;
}

// ─── child & dependent care (Form 2441) ─────────────────────────────────────

function earnedIncome(ctx: MapContext, owner: Owner): { wages: number; selfEmployed: boolean } {
  const wages = ctx.forms.filter((f) => f.node_type === "w2" && digits(String(f.data.employee_ssn ?? "")) === digits(SYNTHETIC_SSN[owner]))
    .reduce((s, f) => s + Number(f.data.box1_wages ?? 0), 0);
  const selfEmployed = ctx.businesses.some((b) => b.owner === owner);
  return { wages: round(wages), selfEmployed };
}

function mapChildCare(ctx: MapContext): OpenTaxForm[] {
  const r = ctx.r;
  const cg = "profile.primary.cdcc_child_dependent_care_credit.caregivers";
  const nCare = r.arr(cg);
  const providers: Record<string, unknown>[] = [];
  for (let i = 0; i < nCare; i++) {
    const b = `${cg}[${i}]`;
    const label = `cdcc caregivers[${i}]`;
    const kindRaw = r.str(`${b}.caregiver_person_or_business`);
    const kind = key(kindRaw) === "SSN" ? "person" : key(kindRaw) === "EIN" ? "business" : undefined;
    if (!kind) r.errors.push(`${label}: unrecognized caregiver_person_or_business ${JSON.stringify(kindRaw)}`);
    const addr = usAddress(ctx, `${b}.care_provided_location`, label);
    const common = {
      us_address: addr,
      household_employee: r.bool(`${b}.is_household_employee`),
      amount_paid: round(r.num(`${b}.amount_paid`)),
    };
    if (kind === "business") {
      const name = r.str(`${b}.business.name`) ?? "Care provider";
      const ein = digits(r.str(`${b}.business.ein_employer_identification_number`) ?? "");
      providers.push({ kind, name, ein, name_control: nameControl(name), ...common });
    } else if (kind === "person") {
      r.take(`${b}.person.ssn_social_security_number`);
      const last = r.str(`${b}.person.last_name`) ?? "Provider";
      providers.push({ kind, first_name: r.str(`${b}.person.first_name`) ?? "Care", last_name: last, ssn: `40123${String(9001 + i)}`, name_control: nameControl(last), ...common });
      r.assume(`${A}: individual care providers get synthetic SSNs 401-23-9001, -9002, … (the real SSN is never sent)`);
    }
    if (!addr) r.errors.push(`${label}: care provider address is required for Form 2441`);
    if (common.household_employee) r.warnings.push(`${label}: household employee; Schedule H is not prepared`);
  }

  const dep = `${FSD}.cdcc_child_dependent_care_credit`;
  const nDep = r.arr(dep);
  const people: Array<Record<string, unknown> & { credit_expenses_paid: number }> = [];
  for (let i = 0; i < nDep; i++) {
    const b = `${dep}[${i}]`;
    const amt = round(r.num(`${b}.dependent_care_qualified_expenses`));
    const p = personById(ctx, r.str(`${b}.dependent_object_id`), `cdcc_child_dependent_care_credit[${i}]`);
    if (!p || !amt) continue;
    const age = p.dob ? ctx.year - Number(p.dob.slice(0, 4)) : undefined;
    people.push({
      first_name: p.first, last_name: p.last, name_control: nameControl(p.last), ssn: digits(p.ssn),
      over_12_and_disabled: age !== undefined && age > 12 && p.disabled,
      credit_expenses_paid: amt,
    });
  }
  if (!people.length) {
    if (providers.length) r.warnings.push("child care providers listed but no qualifying expenses per dependent; Form 2441 not sent");
    return [];
  }
  if (!providers.length) {
    r.errors.push("child care expenses without a care provider; Form 2441 needs at least one");
    return [];
  }

  const fs = String(ctx.general.filing_status ?? "single");
  const total = people.reduce((s, p) => s + p.credit_expenses_paid, 0);
  const paid = providers.reduce((s, p) => s + Number(p.amount_paid), 0);
  if (paid !== total) r.warnings.push(`child care: providers were paid ${paid}, dependents' expenses total ${total}`);

  const earned = (o: Owner) => {
    const e = earnedIncome(ctx, o);
    if (e.selfEmployed) {
      r.assume(`${A}: Form 2441 earned income of a self-employed filer is at least the care expenses (net SE earnings are not known before OpenTax computes them)`);
      return Math.max(e.wages, total);
    }
    return e.wages;
  };
  const tEarned = earned("T");
  const sEarned = fs === "mfj" ? earned("S") : undefined;

  // W-2 box 10 benefits: Part III needs the plan limit and total expenses;
  // credit expenses (line 2) exclude the excluded benefits (line 28).
  const benefits = ctx.forms.filter((f) => f.node_type === "w2").reduce((s, f) => s + Number(f.data.box10_dep_care ?? 0), 0);
  let benefitFields: Record<string, unknown> = {};
  if (benefits > 0) {
    const limit = fs === "mfs" ? 2500 : 5000;
    r.assume(`${A}: dependent-care FSA plan limit is the statutory $${limit}; no grace-period carryover or forfeiture`);
    const excluded = Math.min(benefits, total, tEarned, sEarned ?? tEarned, limit);
    let reduce = excluded;
    for (const p of [...people].reverse()) {
      const cut = Math.min(reduce, p.credit_expenses_paid);
      p.credit_expenses_paid -= cut;
      reduce -= cut;
    }
    benefitFields = { total_qualified_expenses_incurred: total, dependent_care_plan_limit: limit };
  }
  if (fs === "mfs") r.assume(`${A}: MFS Form 2441 — lived apart from spouse the last 6 months (eligibility met)`);
  r.assume(`${A}: Form 2441 line 10 credit limit not computed before OpenTax runs; sent as non-binding (line 22 still floors tax at 0)`);
  return [{
    node_type: "form2441",
    data: {
      filing_details: compact({
        filing_status: fs,
        care_providers: providers,
        qualifying_people: people,
        taxpayer_earned_income: tEarned,
        spouse_earned_income: sEarned,
        tax_liability_limit: 999_999_999,
        mfs_eligibility_met: fs === "mfs" ? true : undefined,
        ...benefitFields,
      }),
    },
  }];
}

// ─── HSA (Form 8889) ────────────────────────────────────────────────────────

const COVERAGE: Record<string, "self_only" | "family" | null | "medicare"> = {
  SELFONLY: "self_only", SELFONLYCOVERAGE: "self_only", SELF: "self_only",
  FAMILY: "family", FAMILYCOVERAGE: "family",
  NOCOVERAGE: null, NONE: null, NO: null,
  ENROLLEDMEDICARE: "medicare", MEDICARE: "medicare",
};

function hsaOwner(ctx: MapContext, who: Who, owner: Owner): Record<string, unknown> | undefined {
  const r = ctx.r;
  const b = `profile.${who}.health_medicare_savings_accounts`;
  const label = `${who} HSA`;
  const contrib = r.num(`${b}.taxpayer_contributions_amount`);
  const qme = r.num(`${b}.qualified_medical_expenses_paid_from_h_s_a`);
  const value = r.take(`${b}.value_of_hsaas_of_year_end`);
  const excessWithdrawn = r.num(`${b}.excess_contributions_withdrawn_amount`);
  const rollover = r.num(`${b}.rolled_over_contribution_amount`);
  const n1099 = r.arr(`${b}.f1099sa`);
  const dists: number[] = [];
  for (let i = 0; i < n1099; i++) {
    const f = `${b}.f1099sa[${i}]`;
    r.take(`${f}.input_form_addressing_info`);
    dists.push(r.num(`${f}.gross_distribution`));
  }
  const fullRaw = r.str(`${b}.full_year_coverage`);
  const monthsRaw = r.arr(`${b}.coverage_by_month`);
  let months: Array<"self_only" | "family" | null> | undefined;
  let medicareMonth: number | undefined;
  if (fullRaw !== undefined && key(fullRaw) !== "NOTFULLYEAR") {
    const c = COVERAGE[key(fullRaw)];
    if (c === undefined || c === null || c === "medicare") r.errors.push(`${label}: unrecognized full_year_coverage ${JSON.stringify(fullRaw)}`);
    else months = Array(12).fill(c);
    for (let i = 0; i < monthsRaw; i++) r.take(`${b}.coverage_by_month[${i}]`);
  } else if (monthsRaw) {
    months = [];
    for (let i = 0; i < 12; i++) {
      const raw = r.str(`${b}.coverage_by_month[${i}]`);
      const c = raw === undefined ? null : COVERAGE[key(raw)];
      if (c === undefined) r.errors.push(`${label}: unrecognized coverage_by_month[${i}] ${JSON.stringify(raw)}`);
      if (c === "medicare") { medicareMonth ??= i + 1; months.push(null); } else months.push(c ?? null);
    }
  }
  const total = dists.reduce((s, x) => s + x, 0);
  if (!contrib && !total && !qme && !excessWithdrawn && !rollover) {
    return undefined;
  }
  const id = filer(ctx, owner);
  const data: Record<string, unknown> = {
    beneficiary_identity: { owner, name: `${id.first} ${id.last}`, ssn: SYNTHETIC_SSN[owner] },
    hsa_december_31_value: value === null || value === undefined || value === "" ? undefined : r.num(`${b}.value_of_hsaas_of_year_end`),
  };
  if (contrib) {
    if (!months) {
      r.errors.push(`${label}: contributions need HDHP coverage (full_year_coverage or coverage_by_month)`);
      return undefined;
    }
    r.assume(`${A}: HSA — last-month rule not elected`);
    Object.assign(data, {
      taxpayer_hsa_contributions: contrib,
      eligible_hdhp_coverage_by_month: months,
      age_55_or_older: (ctx.ages[owner] ?? 0) >= 55,
      last_month_rule_elected: false,
      married_at_year_end: ctx.hasSpouse,
    });
    if (medicareMonth) data.medicare_enrollment = { first_ineligible_month: medicareMonth, source_reference: `april:${who}.health_medicare_savings_accounts.coverage_by_month` };
  } else if (months) {
    data.eligible_hdhp_coverage_by_month = months;
  }
  if (total) {
    r.assume(`${A}: HSA — 1099-SA distribution code 1 (normal) and box 2 earnings 0 unless the row is the excess withdrawal (code 2)`);
    // A timely excess withdrawal is reported on its own code-2 1099-SA.
    const code2 = excessWithdrawn ? dists.findIndex((x) => x === excessWithdrawn) : -1;
    if (excessWithdrawn && code2 < 0) {
      r.notComparable(["schedule2_line17c", "schedule1_line8f"], `${label}: excess contributions withdrawn (${excessWithdrawn}) match no 1099-SA; withdrawal not sent`);
    }
    const rows = dists.map((amt, i) => ({
      tax_year: ctx.year,
      recipient_ssn: SYNTHETIC_SSN[owner],
      box1_gross_distribution: amt,
      ...(i === code2 ? { box2_earnings_on_excess: 0 } : {}),
      box3_distribution_code: i === code2 ? "2" : "1",
      source_reference: `april:${who}.f1099sa[${i}]`,
    })).filter((x) => x.box1_gross_distribution > 0);
    data.hsa_distributions = total;
    data.form1099_sa_distributions = rows;
    const excluded: Record<string, unknown> = {};
    if (code2 >= 0) {
      if (rows.length !== 1 || qme || rollover) {
        r.notComparable(["schedule2_line17c"], `${label}: excess withdrawal combined with other HSA distributions; OpenTax supports it only alone. Treated as a normal distribution`);
        rows[code2].box3_distribution_code = "1";
        delete (rows[code2] as { box2_earnings_on_excess?: number }).box2_earnings_on_excess;
      } else {
        r.assume(`${A}: HSA excess withdrawal had no earnings (1099-SA box 2 = 0)`);
        excluded.timely_excess_withdrawal = {
          source: "current_year_personal", amount_including_earnings: excessWithdrawn, included_earnings: 0,
          form1099_sa_source_reference: rows[code2].source_reference, withdrawn_by_return_due_date: true,
        };
      }
    }
    if (rollover) {
      const src = rows.find((x) => x.box3_distribution_code === "1" && x.box1_gross_distribution >= rollover);
      if (!src) r.errors.push(`${label}: rollover ${rollover} exceeds every 1099-SA distribution`);
      else {
        r.assume(`${A}: HSA rollover redeposited within 60 days (distributed ${ctx.year}-06-01, redeposited ${ctx.year}-06-15), same beneficiary, first rollover in 12 months`);
        excluded.rollover = {
          amount: rollover, distribution_date: `${ctx.year}-06-01`, contribution_date: `${ctx.year}-06-15`,
          distribution_source_reference: `${src.source_reference}:distribution`, form1099_sa_source_reference: src.source_reference,
          contribution_source_reference: `april:${who}.rolled_over_contribution_amount`,
          same_beneficiary: true, receiving_hsa_no_other_rollover_in_preceding_12_months: true, not_direct_trustee_transfer: true,
        };
      }
    }
    if (Object.keys(excluded).length) data.hsa_excluded_distributions = excluded;
    const net = total - Number((excluded.rollover as { amount?: number })?.amount ?? 0) -
      Number((excluded.timely_excess_withdrawal as { amount_including_earnings?: number })?.amount_including_earnings ?? 0);
    const q = Math.min(qme, net);
    if (q < qme) r.warnings.push(`${label}: qualified medical expenses ${qme} exceed net distributions ${net}; limited to ${net}`);
    if (q) data.qualified_medical_expenses = q;
    if (net - q > 0) {
      data.exception_qualified_taxable_amount = 0;
      if ((ctx.ages[owner] ?? 0) >= 65) {
        r.notComparable(["schedule2_line17c"], `${label}: owner is 65+, so the 20% additional tax does not apply, but OpenTax needs dated age-65 evidence; the additional tax is computed`);
      } else r.assume(`${A}: HSA taxable distributions have no additional-tax exception (not disabled, under 65)`);
    }
  } else if (qme) r.warnings.push(`${label}: qualified medical expenses ${qme} without an HSA distribution; ignored`);
  else if (excessWithdrawn || rollover) r.warnings.push(`${label}: excess withdrawal / rollover without a 1099-SA; ignored`);
  return data;
}

function mapHsa(ctx: MapContext): OpenTaxForm[] {
  const r = ctx.r;
  const owners = onReturn(ctx).map(([who, o]) => ({ o, d: hsaOwner(ctx, who, o) })).filter((x) => x.d) as Array<{ o: Owner; d: Record<string, unknown> }>;
  if (!owners.length) return [];
  if (owners.length === 1) {
    const d = owners[0].d;
    if (d.married_at_year_end !== undefined || (d.eligible_hdhp_coverage_by_month as unknown[] | undefined)?.includes("family")) {
      d.married_at_year_end = ctx.hasSpouse;
      if (ctx.hasSpouse) d.spouse_has_separate_hsa = false;
    }
    return [{ node_type: "form8889", data: d }];
  }
  // Two HSAs on a joint return.
  const [t, s] = [owners[0].d, owners[1].d];
  for (const d of [t, s]) { d.married_at_year_end = true; d.spouse_has_separate_hsa = true; }
  const ct = t.eligible_hdhp_coverage_by_month as Array<string | null> | undefined;
  const cs = s.eligible_hdhp_coverage_by_month as Array<string | null> | undefined;
  const familyMonths = (c?: Array<string | null>) => (c ?? []).filter((m) => m === "family").length;
  if (familyMonths(ct) || familyMonths(cs)) {
    const same = ct && cs && ct.every((m, i) => m === cs[i]) && ct.every((m) => m === "family" || m === null);
    const bothAllYear = ct && cs && [...ct, ...cs].every((m) => m !== null);
    const months = same ? familyMonths(ct) : bothAllYear ? ct!.filter((m, i) => m === "family" || cs![i] === "family").length : -1;
    if (months < 0) {
      r.notComparable(["schedule1_line13"], "Two HSAs with differing family coverage months; OpenTax needs a sourced allocation. Only the taxpayer's HSA is sent");
      t.spouse_has_separate_hsa = false;
      return [{ node_type: "form8889", data: t }];
    }
    const shared = Math.round(8550 * months / 12);
    r.assume(`${A}: two-HSA family contribution limit split equally between spouses`);
    t.allocated_family_limit = Math.ceil(shared / 2);
    s.allocated_family_limit = shared - Math.ceil(shared / 2);
    t.family_allocation_source_reference = s.family_allocation_source_reference = "april:assumed-equal-family-allocation";
  }
  return [{ node_type: "form8889", data: { ...t, spouse_hsa: s } }];
}

// ─── premium tax credit (1095-A) ────────────────────────────────────────────

function monthly(ctx: MapContext, path: string): number[] {
  const r = ctx.r;
  const n = r.arr(path);
  if (n && n !== 12) r.warnings.push(`${path}: ${n} months; expected 12`);
  return Array.from({ length: 12 }, (_, i) => r.num(`${path}[${i}]`));
}

function mapPtc(ctx: MapContext): OpenTaxForm[] {
  const r = ctx.r;
  const base = "profile.primary.ptc_premium_tax_credit";
  const n = r.arr(`${base}.f1095a_forms`);
  const mfsExc = r.take(`${base}.is_qualifying_ptc_mfs_exceptions`);
  const forms: OpenTaxForm[] = [];
  const covered = allSsns(ctx);
  const state = ctx.general.address_state as string | undefined;
  for (let i = 0; i < n; i++) {
    const b = `${base}.f1095a_forms[${i}]`;
    const premiums = monthly(ctx, `${b}.monthly_premiums`);
    const slcsps = monthly(ctx, `${b}.second_lowest_cost_silver_plan_premium`);
    const aptcs = monthly(ctx, `${b}.monthly_advance_premium_tax_credit`);
    if (!premiums.some((x) => x > 0)) {
      if (aptcs.some((x) => x > 0)) r.errors.push(`1095-A[${i}]: APTC without premiums`);
      continue;
    }
    // OpenTax needs every covered month of a policy to have APTC, or none:
    // a mixed statement is sent as two policies (same monthly amounts).
    const anyAptc = aptcs.some((x) => x > 0);
    const mixed = anyAptc && premiums.some((p, m) => p > 0 && !(aptcs[m] > 0));
    if (mixed) r.assume(`${A}: a 1095-A with APTC in only some months is sent as two policies (APTC months / no-APTC months)`);
    const parts = mixed ? [true, false] : [anyAptc];
    for (const withAdv of parts) {
      const keep = (m: number) => premiums[m] > 0 && (aptcs[m] > 0) === withAdv;
      const prem = premiums.map((x, m) => (keep(m) ? x : 0));
      const slc = slcsps.map((x, m) => (keep(m) ? x : 0));
      const adv = aptcs.map((x, m) => (keep(m) ? x : 0));
      const policy = `APRIL1095A${i + 1}${mixed ? (withAdv ? "A" : "B") : ""}`;
      const ref = `april:ptc_premium_tax_credit.f1095a_forms[${i}]`;
      const digest = sha(ref);
      const review = (m: number) => ({
        tax_year: ctx.year, policy_number: policy, month: m, review_reference: ref, reviewed_on: `${ctx.year + 1}-04-01`,
        reviewer_name: "April payload (assumed)",
        individuals: covered.map((ssn) => ({
          individual_ssn: ssn, qhp_enrolled_for_month: true, lawfully_present_for_month: true,
          incarcerated_other_than_pending_disposition: false, employer_sponsored_mec_enrolled: false,
          employer_offer_review: "no_offer_available", government_mec_eligibility_review: "not_eligible",
          other_designated_mec_eligibility_review: "not_eligible", eligibility_record_reference: ref,
        })),
      });
      const evidence: unknown[] = [];
      const corrections: unknown[] = [];
      for (let m = 0; m < 12; m++) {
        if (!prem[m]) continue;
        const paidOn = `${ctx.year}-${String(m + 1).padStart(2, "0")}-01`;
        if (withAdv) {
          evidence.push({ month: m + 1, coverage_eligibility_review: review(m + 1), premium_payment: { amount: Math.max(0, prem[m] - adv[m]), paid_on: paidOn, reference: ref } });
        } else {
          evidence.push({
            month: m + 1, marketplace_slcsp: slc[m], marketplace_method: "marketplace_tool", marketplace_reference: ref,
            marketplace_determined_on: `${ctx.year + 1}-04-01`, marketplace_record_sha256: digest, coverage_eligibility_review: review(m + 1),
            premium_payment: { status: "paid_in_full", amount: prem[m], paid_on: paidOn, reference: ref, record_sha256: digest },
          });
          corrections.push({
            month: m + 1, basis: "no_aptc", corrected_slcsp: slc[m], determination_source: "marketplace_tool",
            determination_reference: ref, determination_record_sha256: digest, determined_on: `${ctx.year + 1}-04-01`,
          });
        }
      }
      forms.push({
        node_type: "f1095a",
        data: compact({
          issuer_name: `April 1095-A ${i + 1}`,
          policy_number: policy,
          recipient_ssn: SYNTHETIC_SSN.T,
          covered_individual_ssns: covered,
          coverage_state: n > 1 || mixed ? state : undefined,
          monthly_premiums: prem,
          monthly_slcsps: slc,
          monthly_aptcs: adv,
          annual_premium: prem.reduce((s, x) => s + x, 0),
          annual_slcsp: slc.reduce((s, x) => s + x, 0),
          annual_aptc: adv.reduce((s, x) => s + x, 0),
          aptc_monthly_evidence: withAdv ? evidence : undefined,
          no_aptc_monthly_evidence: withAdv ? undefined : evidence,
          slcsp_corrections: corrections.length ? corrections : undefined,
        }),
      });
    }
    r.assume(`${A}: 1095-A — every household member was covered, enrolled, lawfully present, had no other MEC or affordable employer offer, and paid their share of each month's premium; column B SLCSP is the Marketplace determination; issuer/policy are placeholders`);
  }
  if (forms.length && ctx.general.filing_status === "mfs") {
    if (mfsExc === true) {
      r.assume(`${A}: MFS PTC exception — domestic abuse basis, living apart, first exception year, policy covers only the filer's family`);
      ctx.general.ptc_mfs_status = { basis: "domestic_abuse", living_apart_at_filing: true, unable_to_file_joint_due_to_exception: true, prior_consecutive_exception_years: 0, no_one_can_claim_taxpayer: true, policy_scope: "family_only" };
    } else {
      ctx.general.ptc_mfs_status = { basis: "no_exception", exception_reviewed: true, no_one_can_claim_taxpayer: true, policy_scope: "family_only", all_covered_individuals_lawfully_present: true, no_self_employed_health_insurance_deduction: true };
    }
  }
  return forms;
}

// ─── energy credits (Form 5695) ─────────────────────────────────────────────

const PLACEHOLDER_QMID = "Z9Z9";
const SLOT: Record<string, [string, string | null]> = {
  CENTRALAIR: ["central_air_conditioner", "other_central_air_conditioners"],
  BIOMASSSTOVEBOILER: ["biomass_stove_or_boiler", "other_biomass_stoves_or_boilers"],
  ELECTRICGASHEATPUMP: ["heat_pump", "other_heat_pumps"],
  ELECTRICGASWATERHEATER: ["heat_pump_water_heater", "other_heat_pump_water_heaters"],
  HOTWATERBOILER: ["furnace_or_boiler", "other_furnaces_or_boilers"],
  WATERHEATER: ["water_heaters", null],
};

function qmid(ctx: MapContext, path: string, label: string): string {
  const v = ctx.r.str(path);
  const q = v ? v.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 4) : "";
  if (/^[A-Z][0-9][A-Z][0-9]$/.test(q)) return q;
  ctx.r.assume(`${A}: energy property without a valid QMID (or an aggregate "other costs" amount) uses placeholder QMID ${PLACEHOLDER_QMID}`);
  if (v) ctx.r.warnings.push(`${label}: QMID ${JSON.stringify(v)} is not letter-digit-letter-digit; placeholder used`);
  return PLACEHOLDER_QMID;
}

function mapEnergy(ctx: MapContext): OpenTaxForm[] {
  const r = ctx.r;
  const e = "profile.primary.other_deductions_and_credits.energy_credit";
  const ee = `${e}.energy_efficiency`;
  const home = homeAddress(ctx);
  const data: Record<string, unknown> = {
    solar_electric_cost: r.num(`${e}.solar_electric_amt`) || undefined,
    solar_water_heater_cost: r.num(`${e}.solar_waterheater_amt`) || undefined,
    small_wind_cost: r.num(`${e}.small_wind_amt`) || undefined,
    geothermal_cost: r.num(`${e}.geothermal_heatpump_amt`) || undefined,
    prior_year_carryforward: r.num(`${e}.carryforward_amt`) || undefined,
  };
  const battery = r.num(`${e}.qualifying_battery_storage_amt`);
  const batteryOk = r.bool(`${e}.is_qualifying_battery_storage`);
  if (battery) {
    data.battery_storage_cost = battery;
    data.battery_storage_kwh_capacity = batteryOk ? 3 : 0;
    r.assume(`${A}: battery storage capacity sent as 3 kWh when April says it is at least 3 kWh (actual kWh not collected)`);
  }
  const fc = r.num(`${e}.fuel_cell.qualifying_fuel_cell_amt`);
  const fcKw = r.num(`${e}.fuel_cell.kilowatt_capacity`);
  const fcUs = r.bool(`${e}.fuel_cell.is_qualifying_fuel_cell`);
  if (fc) {
    Object.assign(data, { fuel_cell_cost: fc, fuel_cell_kw_capacity: fcKw, fuel_cell_home_in_us: fcUs, fuel_cell_home_address: home, fuel_cell_joint_occupancy: false });
    r.assume(`${A}: fuel cell installed at the filer's main home (return address), not jointly occupied`);
  }
  if (data.solar_electric_cost || data.solar_water_heater_cost || data.small_wind_cost || data.geothermal_cost || battery) {
    data.part_i_home_address = home;
    r.assume(`${A}: residential clean energy property installed at the filer's US home (return address)`);
  }

  // Part II Section A: windows, doors, insulation.
  const qualA = r.bool(`${ee}.is_qualifies_energy_efficiency`);
  const windows: Array<{ cost: number; qmid: string }> = [];
  const nw = r.arr(`${ee}.windows.most_expensive`);
  for (let i = 0; i < nw; i++) {
    const c = r.num(`${ee}.windows.most_expensive[${i}].cost_amt`);
    r.take(`${ee}.windows.most_expensive[${i}].qmid`);
    if (c > 0) windows.push({ cost: c, qmid: qmid(ctx, `${ee}.windows.most_expensive[${i}].qmid`, `windows[${i}]`) });
  }
  const wOther = r.num(`${ee}.windows.other_costs_amt`);
  if (wOther > 0) windows.push({ cost: wOther, qmid: qmid(ctx, "-", "windows other") });
  const doors: Array<{ cost: number; qmid: string }> = [];
  const dMost = r.num(`${ee}.doors.most_expensive_amt`);
  r.take(`${ee}.doors.qmid_number`);
  if (dMost > 0) doors.push({ cost: dMost, qmid: qmid(ctx, `${ee}.doors.qmid_number`, "most expensive door") });
  const nd = r.arr(`${ee}.doors.next_expensive`);
  for (let i = 0; i < nd; i++) {
    const c = r.num(`${ee}.doors.next_expensive[${i}].cost_amt`);
    r.take(`${ee}.doors.next_expensive[${i}].qmid`);
    if (c > 0) doors.push({ cost: c, qmid: qmid(ctx, `${ee}.doors.next_expensive[${i}].qmid`, `doors.next_expensive[${i}]`) });
  }
  const dOther = r.num(`${ee}.doors.other_costs_amt`);
  if (dOther > 0) doors.push({ cost: dOther, qmid: qmid(ctx, "-", "doors other") });
  const insulation = r.num(`${ee}.insulation_amt`);
  if (windows.length || doors.length || insulation) {
    if (!qualA) r.warnings.push("energy efficiency: Section A costs but April says the home does not qualify; not sent");
    else if (!home) r.errors.push("energy efficiency: Section A needs the home address");
    else {
      r.assume(`${A}: Section A property — main home in the US, original user, expected to last 5 years, not part of a new home`);
      data.part_ii_section_a = compact({
        main_home_in_us: true, original_user: true, five_year_use: true, related_to_new_home: false, home_address: home,
        insulation_cost: insulation || undefined,
        windows: windows.length ? windows : undefined,
        exterior_doors: doors.length ? doors : undefined,
      });
    }
  }

  // Part II Section B: improvements by type.
  const qualB = r.bool(`${ee}.is_qualifies_residential_energy_property`);
  const sectionB: Record<string, unknown> = {};
  const ni = r.arr(`${ee}.improvement`);
  for (let i = 0; i < ni; i++) {
    const b = `${ee}.improvement[${i}]`;
    const typeRaw = r.str(`${b}.improvement_type`);
    const slot = SLOT[key(typeRaw)];
    const cost = r.num(`${b}.most_expensive_amt`);
    r.take(`${b}.qmid_number`);
    const q = cost > 0 ? qmid(ctx, `${b}.qmid_number`, `improvement[${i}]`) : PLACEHOLDER_QMID;
    const other = r.num(`${b}.other_costs_amt`);
    if (!slot) {
      r.errors.push(`improvement[${i}]: unrecognized improvement_type ${JSON.stringify(typeRaw)}`);
      continue;
    }
    const [main, rest] = slot;
    const add = (k: string, item: unknown) => { sectionB[k] = [...((sectionB[k] as unknown[]) ?? []), item]; };
    if (cost > 0) {
      if (rest === null) add(main, { cost, qmid: q });
      else if (sectionB[main]) add(rest, { cost, qmid: q });
      else sectionB[main] = { cost, qmid: q };
    }
    if (other > 0) add(rest ?? main, { cost: other, qmid: qmid(ctx, "-", `improvement[${i}] other`) });
  }
  if (Object.keys(sectionB).length) {
    if (!qualB) r.warnings.push("energy efficiency: Section B costs but April says the property does not qualify; not sent");
    else if (!home) r.errors.push("energy efficiency: Section B needs the home address");
    else {
      r.assume(`${A}: Section B property placed in service at the filer's US home (return address); "water heater" = gas/propane/oil, "electric/gas water heater" = heat pump water heater`);
      data.part_ii_section_b = { home_in_us: true, originally_placed_in_service: true, home_addresses: [home], ...sectionB };
    }
  }
  const audit = r.bool(`${ee}.is_home_audit`);
  const auditCost = r.num(`${ee}.home_audit_amt`);
  if (audit && auditCost > 0) {
    r.assume(`${A}: home energy audit at the main home, by a qualified auditor, with a written report`);
    data.part_ii_energy_audit = { cost: auditCost, main_home_in_us: true, written_report: true, certified_auditor: true };
  }
  const out = compact(data);
  return Object.keys(out).length ? [{ node_type: "f5695", data: out }] : [];
}

// ─── car loan interest (Schedule 1-A) ───────────────────────────────────────

function mapCarLoans(ctx: MapContext): OpenTaxForm[] {
  const r = ctx.r;
  const base = "profile.primary.other_deductions_and_credits.car_loan_interest_deduction";
  const n = r.arr(base);
  const loans: unknown[] = [];
  for (let i = 0; i < n; i++) {
    const b = `${base}[${i}]`;
    const label = `car_loan_interest_deduction[${i}]`;
    const total = r.num(`${b}.total_car_loan_interest_amt`);
    const business = r.num(`${b}.business_interest_amt`);
    const vin = (r.str(`${b}.vin_number`) ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
    const date = r.str(`${b}.purchase_date`);
    const net = round(total - business);
    if (net <= 0) continue;
    if (!/^[A-HJ-NPR-Z0-9]{17}$/.test(vin)) {
      r.errors.push(`${label}: VIN ${JSON.stringify(vin)} is not a valid 17-character VIN`);
      continue;
    }
    if (!date || !/^202[5-8]-/.test(date)) {
      r.warnings.push(`${label}: vehicle purchased ${date}; Schedule 1-A covers vehicles bought after 2024 — not sent`);
      continue;
    }
    r.assume(`${A}: car loan — taxpayer is the original borrower; loan originated on the purchase date, first-lien, purchase proceeds only; new car assembled in the US, under 14,000 lb, mostly personal use; lender is a placeholder`);
    if (business) r.assume(`${A}: car loan business-use interest is deducted elsewhere, so it is subtracted from qualified interest`);
    const ref = `april:${b.replace("profile.primary.", "")}`;
    loans.push({
      vin, borrower_ssn: SYNTHETIC_SSN.T, loan_originated_date: date, vehicle_purchased_date: date,
      lender_name: "Unknown lender (April)", lender_interest_statement_reference: `${ref}:interest`,
      purchase_and_lien_reference: `${ref}:lien`, final_assembly_reference: `${ref}:assembly`,
      original_borrower: true, purchase_proceeds_only: true, first_lien_secured: true, original_vehicle_use: true,
      road_vehicle_with_two_or_more_wheels: true, vehicle_type: "car", gross_vehicle_weight_under_14000_pounds: true,
      final_assembly_in_us: true, expected_personal_use_over_half: true,
      qualified_interest_paid: net, interest_deducted_elsewhere: 0, no_other_interest_deduction_review_reference: `${ref}:review`,
    });
  }
  if (!loans.length) return [];
  const existing = ctx.forms.find((f) => f.node_type === "schedule1a");
  if (existing) {
    existing.data.vehicle_loans = [...((existing.data.vehicle_loans as unknown[]) ?? []), ...loans];
    return [];
  }
  return [{ node_type: "schedule1a", data: { vehicle_loans: loans } }];
}

// ─── ignore rules ───────────────────────────────────────────────────────────

const PERSON = "profile.{primary,spouse}";
export const IGNORE: IgnoreRule[] = [
  { pattern: `${PERSON}.deductions.localities.**`, reason: "state deductions / state standard-deduction election" },
  { pattern: `${PERSON}.educator_expense_deductions.localities.**`, reason: "state educator credits" },
  { pattern: `${PERSON}.student_loans.localities.**`, reason: "state student-loan adjustments" },
  { pattern: `${PERSON}.other_deductions_and_credits.localities.**`, reason: "state credits and adjustments" },
  { pattern: `${PERSON}.cdcc_child_dependent_care_credit.expenses_localities.**`, reason: "state child-care credits" },
  { pattern: `${PERSON}.cdcc_child_dependent_care_credit.caregivers[].localities.**`, reason: "state child-care provider data" },
  { pattern: `${FSD}.cdcc_child_dependent_care_credit[].expenses_localities.**`, reason: "state child-care credits" },
  { pattern: `${FSD}.educational_expenses[].localities.**`, reason: "state education credits" },
  { pattern: `${FSD}.educational_expenses[].f1098t_forms[].localities.**`, reason: "state education credits" },
  { pattern: `${PERSON}.health_medicare_savings_accounts.is_archer_msa_or_hsa`, reason: "UI gate; HSA amounts are mapped" },
  { pattern: `${PERSON}.health_medicare_savings_accounts.localities.**`, reason: "state HSA adjustments" },
  { pattern: `${PERSON}.ptc_premium_tax_credit.localities.**`, reason: "state premium subsidies" },
  { pattern: "profile.primary.other_deductions_and_credits.energy_credit.is_clean_energy_credit", reason: "UI gate; Part I amounts are mapped" },
  { pattern: "profile.primary.other_deductions_and_credits.energy_credit.is_energy_efficient_credit", reason: "UI gate; Part II amounts are mapped" },
];

export const deductionsCredits: AreaMapper = {
  name: "deductions_credits",
  ignore: IGNORE,
  map(ctx) {
    if (ctx.hasSpouse && ctx.general.filing_status !== "mfj") {
      for (const k of ["charity", "student_loans", "educator_expense_deductions", "health_medicare_savings_accounts"]) {
        const path = `profile.spouse.${k}`;
        if (ctx.r.peek(path) !== undefined && ctx.r.peek(path) !== null) {
          ctx.r.take(path);
          ctx.r.warnings.push(`${path}: spouse's own items are not on a separate (${ctx.general.filing_status}) return; not sent`);
        }
      }
    }
    return [
      ...mapScheduleA(ctx),
      ...mapEducator(ctx),
      ...mapStudentLoans(ctx),
      ...mapEducation(ctx),
      ...mapChildCare(ctx),
      ...mapHsa(ctx),
      ...mapPtc(ctx),
      ...mapEnergy(ctx),
      ...mapCarLoans(ctx),
    ];
  },
};
