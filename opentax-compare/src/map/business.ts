// Schedule C businesses: income, expenses, nested 1099-NEC/MISC, depreciation,
// vehicles, home office, SE health insurance, SEP, COGS.
//
// Business refs and owners are created by the orchestrator (ctx.businesses)
// so statutory-employee W-2s (wages_income) can link to them first.
//
// Docs: docs/assumptions/business.md

import type { IgnoreRule } from "../ignore-list.ts";
import { calculateCurrentYearInventory } from "../../vendor/opentax/forms/f1040/nodes/intermediate/forms/deductions/business/form4562/current-year.ts";
import { type AreaMapper, compact, digits, type MapContext, type OpenTaxForm, type Owner, type Reader, SYNTHETIC_SSN } from "./core.ts";

const BIZ = "profile.form_staging_data.schedule_c_businesses";
/** 1040 lines driven by Schedule C net profit (income, AGI, SE tax). */
const SC_LINES = ["schedule1_line3", "line8", "line11", "line23"];
const F4797_LINES = ["schedule1_line4", "line8", "line11"];
const STANDARD_MILEAGE_RATE_2025 = 0.70;

// ─── lenient enum parsing ───────────────────────────────────────────────────

const norm = (v: string) => v.toLowerCase().replace(/[^a-z0-9.]/g, "");

function parseEnum<T>(r: Reader, path: string, table: Array<[RegExp, T]>): T | undefined {
  const raw = r.str(path);
  if (raw === undefined) return undefined;
  const n = norm(raw);
  for (const [re, v] of table) if (re.test(n)) return v;
  r.errors.push(`${path}: unrecognized value ${JSON.stringify(raw)}`);
  return undefined;
}

type Method = "200 DB" | "150 DB" | "S/L";
const METHOD: Array<[RegExp, Method]> = [
  [/200/, "200 DB"],
  [/150/, "150 DB"],
  [/^(sl|s\/l|straightline.*|.*straightline.*|macrssl|adssl)$/, "S/L"],
  [/^doubledeclining.*/, "200 DB"],
];
type Convention = "HY" | "MQ" | "MM";
const CONVENTION: Array<[RegExp, Convention]> = [
  [/^(hy|halfyear.*)$/, "HY"],
  [/^(mq|midquarter.*|quarter.*)$/, "MQ"],
  [/^(mm|midmonth.*|month.*)$/, "MM"],
];
const LIFE_WORDS: Record<string, string> = { three: "3", five: "5", seven: "7", ten: "10", fifteen: "15", twenty: "20", thirtynine: "39" };
const LIVES = new Set(["3", "5", "7", "10", "15", "20", "27.5", "39"]);

function parseLife(r: Reader, path: string): string | undefined {
  const raw = r.str(path);
  if (raw === undefined) return undefined;
  const n = norm(raw);
  const word = Object.keys(LIFE_WORDS).find((w) => n.startsWith(w));
  const num = word ? LIFE_WORDS[word] : n.match(/^(\d+(?:\.5)?)/)?.[1];
  if (num && LIVES.has(num)) return num;
  r.errors.push(`${path}: unrecognized depreciable life ${JSON.stringify(raw)}`);
  return undefined;
}

/** YES_WRITTEN / YES_NO_EVIDENCE / NO → Schedule C lines 47a / 47b. */
function parseEvidence(r: Reader, base: string): { a?: boolean; b?: boolean } {
  const paths = [`${base}.is_evidence_to_support_mileage_deduction_exists`, `${base}.is_written_evidence_mileage_deduction`];
  let val: "written" | "unwritten" | "no" | undefined;
  for (const p of paths) {
    const v = parseEnum(r, p, [
      [/^(yeswritten|true)$/, "written" as const],
      [/^yesnoevidence$/, "unwritten" as const],
      [/^(no|false)$/, "no" as const],
    ]);
    val ??= v;
  }
  if (val === undefined) return {};
  return val === "no" ? { a: false } : { a: true, b: val === "written" };
}

const DEFAULT_METHOD = (period: number): Method => (period < 15 ? "200 DB" : "150 DB");

// ─── one business ───────────────────────────────────────────────────────────

type CurrentAsset = Record<string, unknown> & { business_reference: string; proprietor_ssn: string; macrs_recovery_period_years: number; method: Method };

type Pending = {
  forms: OpenTaxForm[];
  schedC: OpenTaxForm;
  currentAssets: CurrentAsset[];
  sehi?: number;
};

function mapBusiness(ctx: MapContext, biz: MapContext["businesses"][number], autoItems: Array<Record<string, unknown>>): Pending {
  const r = ctx.r;
  const owner = biz.owner as Owner;
  const b = `${BIZ}[${biz.index}]`;
  const label = `schedule_c_businesses[${biz.index}]`;
  const inc = `${b}.income_statement.income`;
  const exp = `${b}.income_statement.expenses`;
  const forms: OpenTaxForm[] = [];
  const gross = r.num(`${inc}.total_gross_receipts_amount`);
  const line1 = Math.round((gross + biz.statutory) * 100) / 100;

  // ── header facts ──
  let method = parseEnum(r, `${b}.accounting_method`, [
    [/^cash.*/, "cash" as const],
    [/^accrual.*/, "accrual" as const],
    [/^other.*/, "other" as const],
  ]);
  if (method === undefined) {
    method = "cash";
    r.assume("business: accounting method not answered → cash");
  }
  const mpRaw = r.take(`${b}.is_material_participation`);
  let material = mpRaw === true;
  if (mpRaw === undefined || mpRaw === null) {
    material = true;
    r.assume("business: material participation not answered → yes");
  }
  const newBizRaw = r.take(`${b}.is_schedule_c_filed_last_year`); // label: "Did you start this work in the tax year?"
  const line_i = r.take(`${b}.f1099_issuance_info.is_f1099_required`);
  const line_j = r.take(`${b}.f1099_issuance_info.is_f1099_filed`);

  const sameRaw = r.take(`${b}.is_work_and_home_same_address`);
  const sameAddress = sameRaw === true || (typeof sameRaw === "string" && norm(sameRaw) === "true");
  const a = `${b}.address`;
  const addr = {
    line1: r.str(`${a}.address_line_1`),
    line2: r.str(`${a}.apt_number`),
    city: r.str(`${a}.city`),
    state: r.str(`${a}.state`),
    zip: r.str(`${a}.zip_code`),
  };
  let line_e_business_address: Record<string, unknown> | undefined;
  if (!sameAddress && addr.line1) {
    if (addr.city && addr.state?.length === 2 && addr.zip && /^\d{5}(?:-\d{4})?$/.test(addr.zip)) {
      line_e_business_address = compact({ ...addr, state: addr.state.toUpperCase() });
    } else r.warnings.push(`${label}: business address incomplete or invalid; line E not sent`);
  }
  const einRaw = r.str(`${b}.identification.ein_employer_identification_number`);
  const ein = einRaw ? digits(einRaw) : undefined;
  if (einRaw && ein!.length !== 9) r.warnings.push(`${label}: EIN ${JSON.stringify(einRaw)} is not 9 digits; line D not sent`);
  const name = r.str(`${b}.name`);
  const activity = r.str(`${b}.business_description.business_activity`);

  // ── QBI ──
  const qbiCat = parseEnum(r, `${b}.qualified_business_income_deduction_info.qbi_category`, [
    [/^specifiedservice.*|^sstb$/, "sstb" as const],
    [/^qualifiedtrade.*|^none$|^qtb$/, "qtb" as const],
    [/^notqbi$/, "not_qbi" as const],
  ]);
  if (qbiCat === "not_qbi") {
    r.notComparable(["line13a"], `${label}: April marks the business not QBI; OpenTax treats every Schedule C profit as QBI`);
  }
  const qbiAmt = r.num(`${b}.qualified_business_income_deduction_info.qbi_income_amount`);
  if (qbiAmt) r.notComparable(["line13a"], `${label}: April QBI amount override (${qbiAmt}); OpenTax derives QBI from net profit`);

  // ── tips / overtime / §179 carryover: no OpenTax route ──
  if (r.num(`${b}.qualified_tips_amt`)) r.notComparable(["line13b", "line15"], `${label}: Schedule C qualified tips need occupation/tip-record review OpenTax requires; not sent`);
  if (r.num(`${b}.qualified_overtime_amt`)) r.notComparable(["line13b", "line15"], `${label}: Schedule C qualified overtime (OpenTax takes overtime from W-2 only); not sent`);
  if (r.num(`${b}.depreciation_carryover_disallowed_deduction_prior_year`)) {
    r.notComparable(SC_LINES, `${label}: prior-year §179 carryover; OpenTax has no §179 carryover input`);
  }

  // ── expenses ──
  const other: Array<{ description: string; amount: number }> = [];
  const nOther = r.arr(`${exp}.other_expenses`);
  for (let k = 0; k < nOther; k++) {
    const e = `${exp}.other_expenses[${k}]`;
    const amount = r.num(`${e}.amount`);
    let description = r.str(`${e}.description`);
    if (!amount) continue;
    if (amount < 0) { r.errors.push(`${e}.amount: negative other expense ${amount}`); continue; }
    if (!description) { description = "Other expense"; r.warnings.push(`${e}: no description; sent as "Other expense"`); }
    other.push({ description, amount });
  }
  r.take(`${b}.is_other_business_expenses`);
  r.take(`${b}.is_business_cogs`);
  r.take(`${b}.is_business_returns_allowances`);

  // ── COGS ──
  const inv = `${b}.balance_sheet.asset_info.inventory`;
  const invMethod = parseEnum(r, `${inv}.inventory_valuation_method`, [
    [/^cost$/, "cost" as const],
    [/^(lowercostmarket|lowerofcostormarket|lcm)$/, "lcm" as const],
    [/^other.*/, "other" as const],
  ]);

  // ── home office (simplified method: only square footage is collected) ──
  const home: Record<string, unknown> = {};
  const isHome = r.bool(`${b}.home_business.is_home_business`);
  const bizSq = Math.round(r.num(`${b}.home_business.square_footage_used_for_business`));
  const totSq = Math.round(r.num(`${b}.home_business.square_footage_of_home`));
  if (isHome) {
    if (bizSq > 0) {
      home.home_office_method = "simplified";
      home.home_office_sq_ft = bizSq;
      home.home_total_sq_ft = totSq >= bizSq ? totSq : bizSq;
      r.assume("business: home office uses the simplified method ($5/sq ft, max 300 sq ft); April collects no Form 8829 expenses");
      if (totSq < bizSq) r.warnings.push(`${label}: home total sq ft ${totSq} < office sq ft ${bizSq}; total sent as ${bizSq}`);
    } else {
      r.notComparable(SC_LINES, `${label}: home office without business square footage; not sent`);
    }
  }

  // ── nested 1099-NEC / 1099-MISC ──
  // April's line 1 is authoritative. The forms are sent only when they carry
  // withholding or an excise item; their receipts are routed to this
  // business as "already included" sources (OpenTax does not add them again).
  const necs = r.arr(`${b}.f1099nec_forms`);
  const miscs = r.arr(`${b}.f1099misc_forms`);
  type NecRow = { k: number; box1: number; box3: number; box4: number; payer?: string; tin: string };
  const necRows: NecRow[] = [];
  let necTotal = 0;
  for (let k = 0; k < necs; k++) {
    const f = `${b}.f1099nec_forms[${k}]`;
    const box1 = r.num(`${f}.nonemployee_compensation_amt`);
    necTotal += box1;
    necRows.push({
      k,
      box1,
      box3: r.num(`${f}.excess_golden_parachute_pmt_amt`),
      box4: r.num(`${f}.fit_withheld`),
      payer: r.str(`${f}.input_form_addressing_info.issuer.name`),
      tin: digits(r.str(`${f}.input_form_addressing_info.issuer.tin_tax_identification_number`) ?? ""),
    });
  }
  type MiscRow = { k: number; payer?: string; tin: string; box1: number; box2: number; box3: number; box4: number; box5: number; box6: number; box10: number; box15: number };
  const miscRows: MiscRow[] = [];
  let miscTotal = 0;
  for (let k = 0; k < miscs; k++) {
    const f = `${b}.f1099misc_forms[${k}]`;
    const row: MiscRow = {
      k,
      payer: r.str(`${f}.input_form_addressing_info.issuer.name`),
      tin: digits(r.str(`${f}.input_form_addressing_info.issuer.tin_tax_identification_number`) ?? ""),
      box1: r.num(`${f}.rent_amt`),
      box2: r.num(`${f}.royalties_amt`),
      box3: r.num(`${f}.manual_entry.amount`),
      box4: r.num(`${f}.fit_withheld`),
      box5: r.num(`${f}.fishing_boat_amt`),
      box6: r.num(`${f}.medical_and_health_payments_amt`),
      box10: r.num(`${f}.paid_to_attorney_amt`),
      box15: r.num(`${f}.nonqualified_deferred_comp_amt`),
    };
    miscTotal += row.box1 + row.box2 + row.box3 + row.box5 + row.box6 + row.box10;
    if (row.box15) r.notComparable(["line8", "line23"], `${label} 1099-MISC box 15 NQDC needs a §409A review OpenTax requires; not sent`);
    miscRows.push(row);
  }
  r.take(`${inc}.is_1099miscnec_withholding`);
  const statutoryAmt = r.num(`${inc}.total_statutory_wages_amt`);
  if (necs && Math.abs(necTotal - gross) > 1) {
    r.warnings.push(
      `${label}: 1099-NEC total ${necTotal.toFixed(2)} ≠ Schedule C gross receipts ${gross.toFixed(2)}` +
        (statutoryAmt ? ` (statutory W-2 wages ${statutoryAmt.toFixed(2)} also on this business — likely the same income)` : "") +
        ". Following April's gross receipts.",
    );
  }
  if (statutoryAmt && Math.abs(statutoryAmt - biz.statutory) > 1) {
    r.warnings.push(`${label}: total_statutory_wages_amt ${statutoryAmt} ≠ linked statutory W-2 box 1 total ${biz.statutory.toFixed(2)}`);
  }
  // Receipts can ride as "included" sources only on a cash-basis business whose line 1 covers them.
  const routeReceipts = method === "cash" && line1 + 0.005 >= necTotal + miscTotal;
  const ssn = SYNTHETIC_SSN[owner];
  for (const n of necRows) {
    if (!n.box4 && !n.box3) continue;
    const ref = `april:${label}.f1099nec_forms[${n.k}]`;
    if (n.tin.length !== 9 || !n.payer) {
      if (n.box4) r.notComparable(["line25b"], `${label} 1099-NEC[${n.k}]: withholding with no 9-digit payer TIN/name; not sent`);
      if (n.box3) r.notComparable(["line23"], `${label} 1099-NEC[${n.k}]: golden parachute excise with no payer TIN; not sent`);
      continue;
    }
    const withIncome = routeReceipts && n.box1 > 0;
    if (!withIncome && n.box1 > 0) r.warnings.push(`${label} 1099-NEC[${n.k}]: receipts not covered by April line 1 (or accrual method); sent for withholding only`);
    if (n.box3 && !withIncome) r.notComparable(["line23"], `${label} 1099-NEC[${n.k}]: golden parachute excise needs box 1 routed to the business; not sent`);
    forms.push({
      node_type: "f1099nec",
      data: compact({
        payer_name: n.payer,
        payer_tin: n.tin,
        recipient_ssn: ssn,
        source_document_reference: ref,
        box1_nec: withIncome ? n.box1 : undefined,
        for_routing: withIncome ? "schedule_c" : undefined,
        schedule_c_business_reference: withIncome ? biz.ref : undefined,
        box3_golden_parachute: withIncome && n.box3 ? n.box3 : undefined,
        box4_federal_withheld: n.box4 || undefined,
      }),
    });
  }
  for (const m of miscRows) {
    if (!m.box4) continue;
    const ref = `april:${label}.f1099misc_forms[${m.k}]`;
    if (m.tin.length !== 9 || !m.payer) {
      r.notComparable(["line25b"], `${label} 1099-MISC[${m.k}]: withholding with no 9-digit payer TIN/name; not sent`);
      continue;
    }
    if (!routeReceipts) r.warnings.push(`${label} 1099-MISC[${m.k}]: receipts not covered by April line 1 (or accrual method); sent for withholding only`);
    const rt = routeReceipts;
    if (rt && m.box10) r.assume("business: 1099-MISC box 10 attorney proceeds are all the business's fees (no client funds)");
    forms.push({
      node_type: "f1099m",
      data: compact({
        payer_name: m.payer.slice(0, 40),
        payer_tin: m.tin,
        recipient_tin: digits(ssn),
        source_document_reference: ref,
        box1_rents: rt && m.box1 ? m.box1 : undefined,
        box1_rents_routing: rt && m.box1 ? "schedule_c" : undefined,
        box2_royalties: rt && m.box2 ? m.box2 : undefined,
        box2_royalties_routing: rt && m.box2 ? "schedule_c" : undefined,
        box3_other_income: rt && m.box3 ? m.box3 : undefined,
        box3_other_income_routing: rt && m.box3 ? "schedule_c" : undefined,
        box4_federal_withheld: m.box4,
        box5_fishing_boat: rt && m.box5 ? m.box5 : undefined,
        box6_medical_payments: rt && m.box6 ? m.box6 : undefined,
        box10_attorney_proceeds: rt && m.box10 ? m.box10 : undefined,
        box10_attorney_fee_receipts: rt && m.box10 ? m.box10 : undefined,
        box10_attorney_client_funds: rt && m.box10 ? 0 : undefined,
        box10_attorney_business_reference: rt && m.box10 ? biz.ref : undefined,
        box10_allocation_review_reference: rt && m.box10 ? "april:assumed-all-fees" : undefined,
        schedule_c_business_reference: rt ? biz.ref : undefined,
      }),
    });
  }

  // ── vehicles ──
  const dep = `${b}.depreciation`;
  let line9Direct = 0;
  let vehicleCount = 0;
  const partIV: Record<string, unknown> = {};
  const vehDesc = (v: string) => {
    const year = r.str(`${v}.vehicle_info.year`)?.slice(0, 4);
    const desc = [year, r.str(`${v}.vehicle_info.make`), r.str(`${v}.vehicle_info.model`)].filter(Boolean).join(" ");
    return desc || "Vehicle";
  };
  const pis = (v: string) => {
    const d = r.str(`${v}.date_placed_in_service`);
    if (!d) r.assume("business: vehicle placed-in-service date missing → Jan 1 of the tax year");
    return d ?? `${ctx.year}-01-01`;
  };
  const nStd = r.arr(`${dep}.vehicles_standard_mileage`);
  for (let k = 0; k < nStd; k++) {
    const v = `${dep}.vehicles_standard_mileage[${k}]`;
    const u = `${v}.business_use`;
    const busMi = Math.round(r.num(`${u}.mileage_allocation_business`));
    const comMi = Math.round(r.num(`${u}.mileage_allocation_commuting`));
    const othMi = Math.round(r.num(`${u}.mileage_allocation_other`));
    line9Direct += r.num(`${u}.parking_tolls_and_fees_amount`);
    const ev = parseEvidence(r, u);
    const date = pis(v);
    Object.assign(partIV, {
      line_43_date_in_service: date,
      line_44a_total_miles: busMi + comMi + othMi,
      line_44b_business_miles: busMi,
      line_44c_commuting_miles: comMi,
      line_44d_other_miles: othMi,
      line_45_personal_use: r.take(`${u}.is_business_vehicle_available_for_personal_use`) === true,
      line_46_another_vehicle: r.take(`${u}.is_another_vehicle_available_for_personal_use`) === true,
      line_47a_evidence: ev.a,
      line_47b_written_evidence: ev.a ? ev.b : undefined,
    });
    vehicleCount++;
    autoItems.push({
      vehicle_description: vehDesc(v),
      placed_in_service_date: date,
      business_miles: busMi,
      total_miles: busMi + comMi + othMi,
      method: "standard",
      purpose: "SCHEDULE_C",
      _deduction: busMi * STANDARD_MILEAGE_RATE_2025,
      _biz: biz.ref,
    });
  }
  const nAct = r.arr(`${dep}.vehicles_actual_expenses`);
  for (let k = 0; k < nAct; k++) {
    const v = `${dep}.vehicles_actual_expenses[${k}]`;
    const u = `${v}.business_use`;
    const pct = r.num(`${v}.business_use_percent`);
    line9Direct += r.num(`${u}.parking_tolls_and_fees_amount`);
    const ev = parseEvidence(r, u);
    const date = pis(v);
    Object.assign(partIV, compact({
      line_43_date_in_service: date,
      line_45_personal_use: r.take(`${u}.is_business_vehicle_available_for_personal_use`) === true,
      line_46_another_vehicle: r.take(`${u}.is_another_vehicle_available_for_personal_use`) === true,
      line_47a_evidence: ev.a,
      line_47b_written_evidence: ev.a ? ev.b : undefined,
    }));
    vehicleCount++;
    const otherExp = r.num(`${v}.other_actual_expenses_amt`) + r.num(`${v}.auto_loan_interest_paid_amt`);
    const registration = r.num(`${v}.personal_property_taxes_paid_amt`);
    // Depreciation history: OpenTax takes only a pre-computed vehicle depreciation.
    const cost = r.num(`${v}.cost_of_asset_amt`);
    r.take(`${v}.depreciation_method`);
    r.take(`${v}.depreciable_life`);
    r.take(`${v}.convention`);
    r.num(`${v}.accumulated_depreciation_amt`);
    const v179 = r.num(`${v}.elected_section_179_amt`);
    if (cost > 0 || v179 > 0) {
      r.notComparable(SC_LINES, `${label}: vehicle depreciation/§179 (listed property, §280F caps) — OpenTax has no vehicle depreciation engine; not sent`);
    }
    const disp = r.str(`${v}.date_of_disposition`);
    const sale = r.num(`${v}.sales_price_amt`);
    r.num(`${v}.additions_to_basis_and_sales_expense_amt`);
    if (disp || sale) r.notComparable(F4797_LINES, `${label}: vehicle sale (Form 4797) not supported by OpenTax`);
    if (!pct) {
      if (otherExp || registration) r.warnings.push(`${label} vehicle[${k}]: actual expenses with 0% business use; nothing deducted`);
      continue;
    }
    r.assume("business: actual-expense vehicle miles = business-use % of an assumed 10,000 total miles (April collects only the %)");
    const busMi = Math.round(pct * 100);
    autoItems.push({
      vehicle_description: vehDesc(v),
      placed_in_service_date: date,
      business_miles: busMi,
      total_miles: 10000,
      method: "actual",
      actual_expenses: compact({ other: otherExp || undefined, registration: registration || undefined }),
      purpose: "SCHEDULE_C",
      _deduction: Math.round((otherExp + registration) * busMi / 10000 * 100) / 100,
      _biz: biz.ref,
    });
  }
  const vehFlag = r.bool(`${b}.is_business_vehicles`);
  if (vehFlag && vehicleCount === 0) r.warnings.push(`${label}: is_business_vehicles=true but no vehicle data in payload; nothing sent`);
  if (vehicleCount > 1) {
    // Part IV holds one vehicle; it is informational only.
    for (const k of Object.keys(partIV)) delete partIV[k];
  }
  // Form 4562 Part V Section C (employer vehicle policy questions): no tax effect.
  for (const q of ["is_maintains_written_policy_all_vehicles", "is_maintains_written_policy_prohibits_personal_use", "is_meets_demonstration_requirements", "is_more_than_five_vehicles", "is_treats_all_use_by_employees_as_personal_use"]) {
    r.take(`${dep}.${q}`);
  }

  // ── depreciable assets ──
  const priorAssets: Array<Record<string, unknown>> = [];
  const currentAssets: CurrentAsset[] = [];
  const nAssets = r.arr(`${dep}.assets`);
  for (let k = 0; k < nAssets; k++) {
    const s = `${dep}.assets[${k}]`;
    const desc = (r.str(`${s}.description`) ?? `Asset ${k + 1}`).slice(0, 100);
    const date = r.str(`${s}.date_placed_in_service`);
    const cost = Math.round(r.num(`${s}.cost_of_asset_amt`));
    const life = parseLife(r, `${s}.depreciable_life`);
    const meth = parseEnum(r, `${s}.depreciation_method`, METHOD);
    const conv = parseEnum(r, `${s}.convention`, CONVENTION);
    const pctRaw = r.take(`${s}.business_use_percent`);
    let pct = pctRaw === undefined || pctRaw === null || pctRaw === "" ? 100 : Number(pctRaw);
    if (!Number.isFinite(pct)) { r.errors.push(`${s}.business_use_percent: not a number`); pct = 100; }
    if (pctRaw === undefined || pctRaw === null || pctRaw === "") r.assume("business: asset business-use % missing → 100%");
    const s179 = Math.round(r.num(`${s}.elected_section_179_amt`));
    const accum = Math.round(r.num(`${s}.accumulated_depreciation_amt`));
    const listed = r.bool(`${s}.is_listed_property`);
    const disp = r.str(`${s}.date_of_disposition`);
    const sale = r.num(`${s}.sales_price_amt`);
    r.num(`${s}.additions_to_basis_and_sales_expense_amt`);
    const why = (reason: string) => r.notComparable(SC_LINES, `${label} asset[${k}] (${desc}): ${reason}; not sent`);
    if (disp || sale) {
      r.notComparable(F4797_LINES, `${label}: business asset sale/disposition (Form 4797, disposition-year depreciation) not supported by OpenTax`);
      why("disposed in the tax year");
      continue;
    }
    if (!cost) continue;
    if (!date || !life || !meth || !conv) {
      if (!date) why("no placed-in-service date");
      continue;
    }
    const year = Number(date.slice(0, 4));
    if (year < ctx.year) {
      if (pct <= 50) { why("business use ≤ 50% requires ADS, which OpenTax's prior-year tables do not cover"); continue; }
      const period = Number(life);
      if (period < 27.5 && meth !== DEFAULT_METHOD(period)) { why(`prior-year ${life}-year ${meth} is not a GDS table method OpenTax supports`); continue; }
      if (period >= 27.5 && (meth !== "S/L" || conv !== "MM")) { why("real property must be S/L mid-month"); continue; }
      if (period < 27.5 && conv === "MM") { why("personal property cannot use mid-month"); continue; }
      const businessBasis = Math.round(cost * Math.min(pct, 100) / 100);
      const basis = businessBasis - s179;
      if (basis < 0) { why("§179 exceeds business basis"); continue; }
      r.assume("business: prior-year asset special (bonus) allowance = 0; April's accumulated depreciation less §179 is treated as prior MACRS (capped at basis)");
      priorAssets.push({
        asset_description: desc,
        placed_in_service_date: date,
        cost_or_other_basis: cost,
        business_use_pct: Math.min(pct, 100),
        section179_deduction: s179,
        special_depreciation_allowance: 0,
        recovery_period: life,
        method: meth,
        convention: conv,
        prior_depreciation: Math.min(Math.max(0, accum - s179), basis),
        not_disposed_in_tax_year_verified: true,
      });
    } else if (year === ctx.year) {
      const period = Number(life);
      if (listed) { why("listed property (§280F) is not supported by OpenTax's current-year inventory"); continue; }
      if (pct !== 100) { why("current-year property must be 100% business use in OpenTax"); continue; }
      if (period > 20) { why(`current-year ${life}-year real property is not supported by OpenTax's current-year inventory`); continue; }
      r.assume("business: 2025 assets — acquired on the placed-in-service date, new (original use), not ADS/self-constructed, bonus not elected out; review attestations assumed");
      currentAssets.push({
        business_reference: biz.ref,
        activity_description: (name ?? activity ?? "Schedule C business").slice(0, 40),
        asset_description: desc,
        source_document_ref: `april:${label}.depreciation.assets[${k}]`,
        proprietor_ssn: digits(ssn),
        acquired_date: date,
        placed_in_service_date: date,
        cost,
        macrs_recovery_period_years: period,
        qualification_review_reference: "april:assumed",
        original_use_began_with_taxpayer: true,
        business_use_pct: 100,
        is_listed_property: false,
        required_to_use_ads: false,
        excluded_from_bonus_under_section168k: false,
        bonus_elected_out: false,
        reduced_bonus_election: false,
        section179_deduction: s179,
        credit_basis_reduction: 0,
        asset_reference: `april:${label}.depreciation.assets[${k}]`,
        acquisition_review_reference: "april:assumed",
        tax_acquisition_date_includes_binding_contract_review_confirmed: true,
        not_self_constructed: true,
        not_long_production_period_property: true,
        not_certain_aircraft: true,
        no_depreciation_method_election: meth === DEFAULT_METHOD(period) || (meth === "200 DB" && period >= 15),
        no_disposition_or_other_basis_adjustment: true,
        method: meth,
      });
      if (meth === "200 DB" && period >= 15) r.warnings.push(`${label} asset[${k}]: 200 DB is not allowed for ${period}-year property; OpenTax uses 150 DB`);
    } else {
      why(`placed in service after the tax year (${date})`);
    }
  }
  if (r.bool(`${b}.is_business_depreciable_assets`) && nAssets === 0) {
    r.warnings.push(`${label}: is_business_depreciable_assets=true but no asset data in payload; nothing sent`);
  }

  // ── SE health insurance / SEP ──
  const sehi = r.num(`${b}.health_insurance.health_insurance_premiums_paid_amt`);
  const sep = r.num(`${b}.health_insurance.sep_simple_contributions_amt`);
  if (sep > 0) {
    r.assume("business: retirement contributions treated as a SEP plan (plan type not collected); OpenTax caps at the annual SEP max only");
    forms.push({ node_type: "sep_retirement", data: { plan_type: "SEP", sep_contribution: sep } });
  }

  r.take(`${b}.business_setup`);
  r.take(`${exp}.expense_types`);

  const schedC: OpenTaxForm = {
    node_type: "schedule_c",
    data: compact({
      business_reference: biz.ref,
      proprietor_recipient: owner,
      line_a_principal_business: activity,
      line_b_business_code: r.str(`${b}.business_code_number`),
      line_c_business_name: name,
      line_d_ein: ein?.length === 9 ? ein : undefined,
      line_e_business_address,
      line_f_accounting_method: method,
      line_g_material_participation: material,
      line_h_new_business: typeof newBizRaw === "boolean" ? newBizRaw : undefined,
      line_i_made_1099_payments: typeof line_i === "boolean" ? line_i : undefined,
      line_j_filed_1099s: line_i === true && typeof line_j === "boolean" ? line_j : undefined,
      statutory_employee: biz.statutory > 0,
      qbi_specified_service: qbiCat === "sstb" ? true : undefined,
      // Line 1 includes statutory-employee W-2 box 1; OpenTax requires an exact match.
      line_1_gross_receipts: line1,
      line_2_returns_allowances: r.num(`${inc}.returns_and_allowances_amount`) || undefined,
      line_6_other_income: r.num(`${inc}.other_income_info.amount`),
      line_8_advertising: r.num(`${exp}.advertising_amount`) || undefined,
      line_9_car_truck_expenses: line9Direct || undefined,
      line_10_commissions_fees: r.num(`${exp}.commissions_and_fees_amount`) || undefined,
      line_11_contract_labor: r.num(`${exp}.contract_labor_amount`) || undefined,
      line_14_employee_benefits: r.num(`${exp}.employee_benefit_program_amount`) || undefined,
      line_15_insurance: r.num(`${exp}.insurance_amount`),
      line_16a_interest_mortgage: r.num(`${exp}.interest.mortgage_interest_paid_banks_amount`) || undefined,
      line_16b_interest_other: r.num(`${exp}.interest.other_interest_expense_amount`) || undefined,
      line_17_professional_services: r.num(`${exp}.legal_and_professional_service_amount`) || undefined,
      line_18_office_expense: r.num(`${exp}.office_expenses_amount`) || undefined,
      line_20a_rent_vehicles: r.num(`${exp}.rental.machinery_and_equipment_rent_amount`),
      line_20b_rent_other: r.num(`${exp}.rental.other_business_property_rent_amount`),
      line_21_repairs: r.num(`${exp}.repairs_and_maintenance_amount`),
      line_22_supplies: r.num(`${exp}.supplies_expense_amount`),
      line_23_taxes_licenses: r.num(`${exp}.taxes_licenses_amount`),
      line_24a_travel: r.num(`${exp}.travel_amount`),
      line_24b_meals: r.num(`${exp}.meals.other_meals_expense_amount`),
      line_25_utilities: r.num(`${exp}.utilities_amount`),
      line_26_wages: r.num(`${exp}.wages_amount`) || undefined,
      ...home,
      line_33_inventory_method: invMethod,
      line_35_cogs_beginning_inventory: r.num(`${inv}.balance.balance_at_start`) || undefined,
      line_36_purchases: r.num(`${inv}.inventory_purchased_during_year`) || undefined,
      line_37_cost_of_labor: r.num(`${inv}.cost_of_labor_amount`) || undefined,
      line_38_materials_supplies_cogs: r.num(`${inv}.cost_of_materials_supplies_amount`) || undefined,
      line_39_other_cogs: r.num(`${inv}.other_cost_amount`) || undefined,
      line_41_cogs_ending_inventory: r.num(`${inv}.balance.balance_at_end`) || undefined,
      ...compact(partIV),
      prior_year_assets: priorAssets.length ? priorAssets : undefined,
      // Part V lines carry line 27b; sending 27b as well would double count.
      part_v_other_expenses: other.length ? other : undefined,
    }),
  };
  return { forms, schedC, currentAssets, sehi: sehi || undefined };
}

/** Approximate line 31 from the sent lines (meals at 50%; vehicles, home office ignored). */
function roughProfit(d: Record<string, unknown>): number {
  const n = (k: string) => (typeof d[k] === "number" ? (d[k] as number) : 0);
  const income = n("line_1_gross_receipts") - n("line_2_returns_allowances") + n("line_6_other_income") -
    (n("line_35_cogs_beginning_inventory") + n("line_36_purchases") + n("line_37_cost_of_labor") + n("line_38_materials_supplies_cogs") +
      n("line_39_other_cogs") - n("line_41_cogs_ending_inventory"));
  let expenses = 0;
  for (const [k, v] of Object.entries(d)) {
    if (typeof v === "number" && /^line_(8|9|1[0-9]|2[0-6])/.test(k) && k !== "line_24b_meals") expenses += v;
  }
  expenses += n("line_24b_meals") * 0.5;
  for (const e of (d.part_v_other_expenses as Array<{ amount: number }> | undefined) ?? []) expenses += e.amount;
  return income - expenses;
}

// ─── all businesses ─────────────────────────────────────────────────────────

function mapScheduleC(ctx: MapContext): OpenTaxForm[] {
  const r = ctx.r;
  const out: OpenTaxForm[] = [];
  const autoItems: Array<Record<string, unknown>> = [];
  const pending = ctx.businesses.map((biz) => mapBusiness(ctx, biz, autoItems));

  // Vehicles: OpenTax's auto_expense folds into line 9 only with exactly one
  // Schedule C. With several businesses the same per-vehicle result
  // (business miles × $0.70, or actual costs × business share) goes straight
  // to that business's line 9.
  const deductible = autoItems.filter((i) => (i._deduction as number) > 0);
  if (ctx.businesses.length === 1) {
    for (const { _deduction, _biz, ...item } of autoItems) {
      void _deduction; void _biz;
      out.push({ node_type: "auto_expense", data: item });
    }
  } else if (deductible.length) {
    r.assume("business: vehicle expenses with several Schedule Cs computed per vehicle (standard $0.70/mi or actual × business %) onto each business's line 9");
    for (const i of deductible) {
      const p = pending.find((x) => x.schedC.data.business_reference === i._biz)!;
      const d = p.schedC.data;
      d.line_9_car_truck_expenses = Math.round(((d.line_9_car_truck_expenses as number | undefined ?? 0) + (i._deduction as number)) * 100) / 100;
    }
  }

  // 2025 assets: one Form 4562 inventory for the return; its line 22 per
  // business is that business's line 13 (prior-year assets add their own).
  const assets = pending.flatMap((p) => p.currentAssets);
  if (assets.length) {
    const elections: Array<{ recovery_period: number; method: Method }> = [];
    for (const a of assets) {
      if (!a.no_depreciation_method_election && !elections.some((c) => c.recovery_period === a.macrs_recovery_period_years)) {
        elections.push({ recovery_period: a.macrs_recovery_period_years, method: a.method });
      }
    }
    const conflicting = assets.some((a) => !a.no_depreciation_method_election && elections.find((c) => c.recovery_period === a.macrs_recovery_period_years)!.method !== a.method);
    const owners = new Set(assets.map((a) => a.proprietor_ssn));
    const s179 = assets.reduce((s, a) => s + (a.section179_deduction as number), 0);
    const review = { taxpayer_authorized_confirmed: true, reviewed_by: "april:assumed", reviewed_on: `${ctx.year + 1}-01-01` };
    const inventory = {
      assets: assets.map(({ method: _m, ...a }) => ({ ...a, ...(s179 > 0 ? { section179_eligibility: { eligible: true, eligibility_review_reference: "april:assumed" } } : {}) })),
      no_other_depreciation_assets_on_return: true,
      return_asset_inventory_source_ref: "april:depreciation.assets",
      full_calendar_tax_year: true,
      ...(elections.length && {
        method_election: {
          proprietor_ssn: [...owners][0],
          classes: elections,
          timely_original_return_confirmed: true,
          filing_timeliness_review_reference: "april:assumed",
          election_review_reference: "april:assumed",
          ...review,
        },
      }),
      ...(s179 > 0 && {
        section179_election: {
          proprietor_ssn: [...owners][0],
          filing_status: ctx.general.filing_status,
          taxpayer_active_business_income: s179,
          active_business_income_review_reference: "april:assumed",
          original_return_election_confirmed: true,
          election_review_reference: "april:assumed",
          no_prior_year_carryover: true,
          prior_year_carryover_review_reference: "april:assumed",
          no_pass_through_section179: true,
          no_special_dollar_limit_property: true,
          ...review,
        },
      }),
    };
    if (s179 > 0) r.assume("business: §179 business-income limit assumed not to bind");
    if (elections.length) r.assume("business: non-default MACRS method on a 2025 asset treated as a class-wide method election");
    let filed: ReturnType<typeof calculateCurrentYearInventory> | undefined;
    let reason: string | undefined;
    if (conflicting) reason = "different methods within one recovery class";
    else if ((elections.length || s179 > 0) && owners.size > 1) reason = "method/§179 elections for assets of both spouses";
    else {
      try {
        filed = calculateCurrentYearInventory(inventory);
      } catch (e) {
        reason = e instanceof Error ? e.message : String(e);
      }
    }
    if (filed) {
      out.push({ node_type: "form4562", data: { current_year_inventory: inventory } });
      for (const act of filed.current_year_activities) {
        const d = pending.find((p) => p.schedC.data.business_reference === act.business_reference)!.schedC.data;
        d.line_13_depreciation = act.line22_total_depreciation;
      }
    } else {
      r.notComparable(SC_LINES, `business: 2025 depreciable assets rejected by OpenTax's current-year inventory (${reason}); not sent`);
    }
  }

  for (const p of pending) out.push(p.schedC, ...p.forms);

  const sehi = pending.filter((p) => p.sehi).map((p) => ({ premiums_paid: p.sehi! }));
  if (sehi.length) {
    // OpenTax's premium-only Form 7206 needs exactly one profitable Schedule C;
    // other mixes need a reviewed per-owner Form 7206 plan April cannot supply.
    const profits = pending.map((p) => roughProfit(p.schedC.data));
    if (pending.length === 1 && profits[0] > 0) {
      r.assume("business: SE health insurance — no employer-plan-eligible months and no Marketplace PTC overlap");
      out.push({ node_type: "self_employed_health_insurance", data: { items: sehi, marketplace_ptc_premium_overlap: false } });
    } else if (pending.length === 1) {
      r.warnings.push("business: SE health insurance not sent — Schedule C shows no profit, so the deduction is $0");
    } else {
      r.notComparable(["schedule1_line17", "line10", "line11"], "business: SE health insurance with several Schedule Cs needs a per-owner Form 7206 plan OpenTax requires; not sent");
    }
  }
  return out;
}

export const IGNORE: IgnoreRule[] = [
  { pattern: "profile.business_returns[].**", reason: "entity return, not a 1040 input" },
  { pattern: "profile.business_returns", reason: "entity return, not a 1040 input" },
  { pattern: `${BIZ}[].depreciation.vehicles_actual_expenses[].business_use.is_five_percent_owner_or_related_person`, reason: "Form 4562 Part V Sec. A/B question; no tax effect" },
];

export const business: AreaMapper = {
  name: "business",
  ignore: IGNORE,
  map: mapScheduleC,
};
