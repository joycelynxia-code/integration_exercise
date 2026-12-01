// Rentals & pass-throughs: Schedule E properties (income, expenses,
// depreciation, vehicles, rental 1099s) and K-1s (partnership, S corp, trust).
//
// Docs: docs/assumptions/rental_k1.md
//
// April does not publish the option values for property type, depreciation
// life/method/convention, K-1 type or K-1 codes, so those are parsed leniently
// (case/punctuation-insensitive) and an unrecognized value fails the case.

import type { IgnoreRule } from "../ignore-list.ts";
import type { Json } from "../paths.ts";
import { type AreaMapper, compact, digits, type MapContext, type OpenTaxForm, type Owner, type Reader, SYNTHETIC_SSN } from "./core.ts";

const E = "profile.form_staging_data.schedule_e_items";
const K = "profile.form_staging_data.k1_related.k1_forms";
const YEAR = 2025;

// ─── lenient parsing helpers ────────────────────────────────────────────────

const norm = (v: Json | undefined) => String(v ?? "").toUpperCase().replace(/[^A-Z0-9.]+/g, "_").replace(/^_+|_+$/g, "");

/** Whole dollars; OpenTax wants integers for asset bases and K-1 code rows. */
function dollars(r: Reader, path: string, v: number): number {
  const n = Math.round(v);
  if (n !== v) r.warnings.push(`${path}: ${v} rounded to whole dollars ${n}`);
  return n;
}

const tin9 = (s: string | undefined) => {
  const d = s ? digits(s) : "";
  return d.length === 9 ? d : undefined;
};

/** A person choice (owner) stored as an _id, an {_id} object, or a role word. */
function personChoice(ctx: MapContext, path: string, label: string, allowJoint: boolean): Owner | "J" {
  const r = ctx.r;
  const v = r.take(path);
  const id = v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, Json>)._id : v;
  if (id === null || id === undefined || id === "") {
    if (ctx.hasSpouse) r.warnings.push(`${label}: owner not recorded; assumed primary`);
    return "T";
  }
  if (typeof id === "string" && id === ctx.ids.T) return "T";
  if (typeof id === "string" && ctx.ids.S && id === ctx.ids.S) return "S";
  const n = norm(id);
  if (["PRIMARY", "TAXPAYER", "SELF", "ME", "YOU"].includes(n)) return "T";
  if (["SPOUSE"].includes(n) && ctx.hasSpouse) return "S";
  if (["JOINT", "JOINTLY", "BOTH", "JOINT_OWNERSHIP", "TAXPAYER_AND_SPOUSE"].includes(n)) {
    if (allowJoint && ctx.hasSpouse) return "J";
    if (allowJoint) {
      r.warnings.push(`${label}: owner ${JSON.stringify(id)} on a return without a spouse; assumed primary`);
      return "T";
    }
  }
  r.errors.push(`${label}: owner ${JSON.stringify(id)} matches neither primary nor spouse${allowJoint ? " nor joint" : ""}`);
  return "T";
}

/** Schedule E line 1b property type (1-8). */
function propertyType(r: Reader, path: string, label: string): number | undefined {
  const raw = r.take(path);
  if (raw === null || raw === undefined || raw === "") {
    r.errors.push(`${label}: rental_type is empty; Schedule E needs a property type`);
    return undefined;
  }
  const n = norm(raw);
  if (/^[1-8]$/.test(n)) return Number(n);
  const rules: Array<[RegExp, number]> = [
    [/ROYALT/, 6],
    [/SELF_?RENT/, 7],
    [/MULTI|DUPLEX|TRIPLEX|FOURPLEX|APARTMENT/, 2],
    [/SINGLE|^SFR$|^HOUSE$|RESIDENTIAL|CONDO|TOWNHOUSE/, 1],
    [/VACATION|SHORT_?TERM/, 3],
    [/COMMERCIAL/, 4],
    [/LAND/, 5],
    [/^OTHER/, 8],
  ];
  for (const [re, t] of rules) if (re.test(n)) return t;
  r.errors.push(`${label}: unrecognized rental_type ${JSON.stringify(raw)}`);
  return undefined;
}

/** MACRS recovery period from April's depreciable life. "NONE" = land. */
function recoveryPeriod(raw: Json | undefined): string | "NONE" | undefined {
  const n = norm(raw);
  if (!n) return undefined;
  if (/^(NONE|LAND|NOT_?DEPRECIABLE|NON_?DEPRECIABLE|N.A)$/.test(n)) return "NONE";
  const words: Record<string, string> = {
    THREE: "3", FIVE: "5", SEVEN: "7", TEN: "10", FIFTEEN: "15", TWENTY: "20",
    TWENTY_SEVEN_AND_A_HALF: "27.5", TWENTY_SEVEN_POINT_FIVE: "27.5", TWENTY_SEVEN_HALF: "27.5", TWENTY_SEVEN_AND_HALF: "27.5",
    THIRTY_NINE: "39", RESIDENTIAL_RENTAL: "27.5", RESIDENTIAL: "27.5", NONRESIDENTIAL: "39", NON_RESIDENTIAL: "39", COMMERCIAL: "39",
  };
  const stripped = n.replace(/_?(YEARS?|YR|YRS|PROPERTY)$/, "").replace(/^(YEARS?|YR|YRS)_/, "");
  if (words[stripped]) return words[stripped];
  const num = stripped.replace(/^VALUE_/, "").replace(/_/g, ".");
  if (["3", "5", "7", "10", "15", "20", "27.5", "39"].includes(num)) return num;
  if (num === "275" || num === "27.50") return "27.5";
  return undefined;
}

function depMethod(raw: Json | undefined): "200 DB" | "150 DB" | "S/L" | undefined {
  const n = norm(raw).replace(/^MACRS_?/, "").replace(/^GDS_?/, "");
  if (/^(200|200_?DB|DB_?200|200.?DECLINING.*|DOUBLE_?DECLINING.*|DDB)$/.test(n)) return "200 DB";
  if (/^(150|150_?DB|DB_?150|150.?DECLINING.*)$/.test(n)) return "150 DB";
  if (/^(SL|S.L|STRAIGHT_?LINE)$/.test(n)) return "S/L";
  return undefined;
}

function depConvention(raw: Json | undefined): "HY" | "MQ" | "MM" | undefined {
  const n = norm(raw);
  if (/^(HY|HALF_?YEAR)$/.test(n)) return "HY";
  if (/^(MQ|MID_?QUARTER)$/.test(n)) return "MQ";
  if (/^(MM|MID_?MONTH)$/.test(n)) return "MM";
  return undefined;
}

/** K-1 code values: "CODE_A", "A", "code ad" → "A" / "AD"; undefined if not a code. */
function k1Code(raw: Json | undefined): string | undefined {
  const n = norm(raw).replace(/^CODE_?/, "").replace(/^BOX_?\d+_?(CODE_?)?/, "");
  return /^[A-Z]{1,2}$/.test(n) ? n : undefined;
}

// ─── Schedule E ─────────────────────────────────────────────────────────────

type Vehicle = { data: Record<string, unknown>; label: string };

function mapAssets(ctx: MapContext, b: string, label: string, ptype: number | undefined) {
  const r = ctx.r;
  const priorYear: Record<string, unknown>[] = [];
  const n = r.arr(`${b}.depreciation.assets`);
  for (let k = 0; k < n; k++) {
    const a = `${b}.depreciation.assets[${k}]`;
    const al = `${label}.assets[${k}]`;
    const desc = r.str(`${a}.description`) ?? `Rental asset ${k + 1}`;
    const pis = r.str(`${a}.date_placed_in_service`);
    const cost = r.num(`${a}.cost_of_asset_amt`);
    const accumulated = r.num(`${a}.accumulated_depreciation_amt`);
    const s179 = r.num(`${a}.elected_section_179_amt`);
    const useRaw = r.take(`${a}.business_use_percent`);
    const life = recoveryPeriod(r.take(`${a}.depreciable_life`));
    const methodRaw = r.take(`${a}.depreciation_method`);
    const convRaw = r.take(`${a}.convention`);
    const listed = r.bool(`${a}.is_listed_property`);
    const soldOn = r.str(`${a}.date_of_disposition`);
    const salePrice = r.num(`${a}.sales_price_amt`);
    const additions = r.num(`${a}.additions_to_basis_and_sales_expense_amt`);
    const lifeRaw = r.peek(`${a}.depreciable_life`);

    if (soldOn || salePrice) {
      r.notComparable(["schedule_e_line18", "form4797", "line7", "line8", "line11"],
        "Schedule E asset sold/disposed in 2025: Form 4797 gain/recapture and the disposition-year depreciation are not sent (OpenTax needs dated sale rows with 469(g) evidence)");
      continue;
    }
    if (life === "NONE") {
      r.warnings.push(`${al}: depreciable_life ${JSON.stringify(lifeRaw)} — not depreciable (land); not sent`);
      continue;
    }
    if (!pis || !/^\d{4}-\d{2}-\d{2}/.test(pis)) {
      r.errors.push(`${al}: date_placed_in_service ${JSON.stringify(pis)} is not a date`);
      continue;
    }
    if (life === undefined) {
      r.errors.push(`${al}: unrecognized depreciable_life ${JSON.stringify(lifeRaw)}`);
      continue;
    }
    if (Number(pis.slice(0, 4)) >= YEAR) {
      r.notComparable(["schedule_e_line18", "line8", "line11"],
        "Schedule E asset placed in service in 2025: OpenTax accepts current-year assets only for Schedule C (form4562 current_year_inventory) and rejects 27.5/39-year property; first-year rental depreciation not sent");
      continue;
    }
    const realProperty = life === "27.5" || life === "39";
    let method = depMethod(methodRaw);
    let convention = depConvention(convRaw);
    if (methodRaw === null || methodRaw === undefined || methodRaw === "") {
      method = realProperty ? "S/L" : (["15", "20"].includes(life) ? "150 DB" : "200 DB");
      r.assume("rental_k1: depreciation method not recorded — GDS default for the recovery period assumed (27.5/39-yr S/L, 3-10 yr 200DB, 15-20 yr 150DB)");
    } else if (!method) {
      r.errors.push(`${al}: unrecognized depreciation_method ${JSON.stringify(methodRaw)}`);
      continue;
    }
    if (convRaw === null || convRaw === undefined || convRaw === "") {
      convention = realProperty ? "MM" : "HY";
      r.assume("rental_k1: depreciation convention not recorded — mid-month for real property, half-year otherwise assumed");
    } else if (!convention) {
      r.errors.push(`${al}: unrecognized convention ${JSON.stringify(convRaw)}`);
      continue;
    }
    let pct = 100;
    if (useRaw === null || useRaw === undefined || useRaw === "") {
      r.assume("rental_k1: rental asset business-use percent not recorded — 100% assumed");
    } else {
      pct = Number(useRaw);
      if (!Number.isFinite(pct) || pct < 0 || pct > 100) {
        r.errors.push(`${al}: business_use_percent ${JSON.stringify(useRaw)} is not a percentage`);
        continue;
      }
    }
    if (pct <= 50) {
      r.notComparable(["schedule_e_line18", "line8", "line11"],
        "Schedule E asset with business use ≤ 50% (ADS / listed-property rules): OpenTax prior-year MACRS needs > 50%; depreciation not sent");
      continue;
    }
    if (listed) r.warnings.push(`${al}: listed property (>50% use) — depreciated with ordinary MACRS tables`);
    let basis = cost;
    if (additions) {
      basis += additions;
      r.assume("rental_k1: asset additions_to_basis_and_sales_expense_amt on an asset not sold is added to its cost basis");
    }
    if (basis <= 0) {
      r.warnings.push(`${al}: no cost basis; not sent`);
      continue;
    }
    // April's accumulated amount includes prior section 179; OpenTax wants
    // prior MACRS depreciation net of 179 (and of bonus, which April does not collect).
    const prior = Math.max(0, accumulated - s179);
    r.assume("rental_k1: prior-year rental assets — April's accumulated depreciation includes section 179; no prior special (bonus) depreciation assumed");
    priorYear.push({
      asset_description: desc.slice(0, 100),
      placed_in_service_date: pis.slice(0, 10),
      cost_or_other_basis: dollars(r, `${a}.cost_of_asset_amt`, basis),
      business_use_pct: pct,
      section179_deduction: dollars(r, `${a}.elected_section_179_amt`, s179),
      special_depreciation_allowance: 0,
      recovery_period: life,
      method,
      convention,
      prior_depreciation: dollars(r, `${a}.accumulated_depreciation_amt`, prior),
      not_disposed_in_tax_year_verified: true,
    });
  }
  if (priorYear.length && ptype === 6) r.warnings.push(`${label}: depreciable assets on a royalty property`);
  return priorYear;
}

function vehicleDescription(r: Reader, v: string, fallback: string): string {
  const year = r.str(`${v}.vehicle_info.year`)?.slice(0, 4); // DATE question; keep the year
  const parts = [year, r.str(`${v}.vehicle_info.make`), r.str(`${v}.vehicle_info.model`)].filter(Boolean);
  return parts.length ? parts.join(" ") : fallback;
}

function readBusinessUseFlags(r: Reader, base: string) {
  // Form 4562 Part V yes/no questions: no effect on 1040 amounts.
  for (const f of [
    "is_another_vehicle_available_for_personal_use",
    "is_business_vehicle_available_for_personal_use",
    "is_evidence_to_support_mileage_deduction_exists",
    "is_written_evidence_mileage_deduction",
    "is_five_percent_owner_or_related_person",
  ]) r.take(`${base}.business_use.${f}`);
}

function mapVehicles(ctx: MapContext, b: string, label: string, otherLines: Array<{ description: string; amount: number }>): Vehicle[] {
  const r = ctx.r;
  const out: Vehicle[] = [];
  let parking = 0;
  const sm = r.arr(`${b}.depreciation.vehicles_standard_mileage`);
  for (let k = 0; k < sm; k++) {
    const v = `${b}.depreciation.vehicles_standard_mileage[${k}]`;
    const biz = r.num(`${v}.business_use.mileage_allocation_business`);
    const commute = r.num(`${v}.business_use.mileage_allocation_commuting`);
    const other = r.num(`${v}.business_use.mileage_allocation_other`);
    parking += r.num(`${v}.business_use.parking_tolls_and_fees_amount`);
    readBusinessUseFlags(r, v);
    out.push({
      label: `${label}.vehicles_standard_mileage[${k}]`,
      data: compact({
        vehicle_description: vehicleDescription(r, v, `Rental vehicle ${k + 1}`),
        placed_in_service_date: r.str(`${v}.date_placed_in_service`) ?? "unknown",
        business_miles: Math.round(biz),
        total_miles: Math.round(biz + commute + other),
        method: "standard",
        purpose: "SCHEDULE_E",
      }),
    });
  }
  const am = r.arr(`${b}.depreciation.vehicles_actual_expenses`);
  for (let k = 0; k < am; k++) {
    const v = `${b}.depreciation.vehicles_actual_expenses[${k}]`;
    const vl = `${label}.vehicles_actual_expenses[${k}]`;
    const pctRaw = r.take(`${v}.business_use_percent`);
    const pct = Number(pctRaw ?? 0);
    if (!Number.isFinite(pct) || pct < 0 || pct > 100) {
      r.errors.push(`${vl}: business_use_percent ${JSON.stringify(pctRaw)} is not a percentage`);
      continue;
    }
    parking += r.num(`${v}.business_use.parking_tolls_and_fees_amount`);
    readBusinessUseFlags(r, v);
    const otherExp = r.num(`${v}.other_actual_expenses_amt`);
    const interest = r.num(`${v}.auto_loan_interest_paid_amt`);
    const ppTax = r.num(`${v}.personal_property_taxes_paid_amt`);
    const depFacts = [
      r.num(`${v}.cost_of_asset_amt`), r.num(`${v}.elected_section_179_amt`), r.num(`${v}.accumulated_depreciation_amt`),
    ];
    r.take(`${v}.depreciable_life`);
    r.take(`${v}.depreciation_method`);
    r.take(`${v}.convention`);
    if (depFacts.some((x) => x > 0)) {
      r.notComparable(["schedule_e_line6", "line8", "line11"],
        "Rental vehicle depreciation (actual method): OpenTax auto_expense takes a precomputed depreciation amount only (no vehicle MACRS / §280F limits); not sent");
    }
    const sold = r.str(`${v}.date_of_disposition`);
    const salePrice = r.num(`${v}.sales_price_amt`);
    const saleExp = r.num(`${v}.additions_to_basis_and_sales_expense_amt`);
    if (sold || salePrice || saleExp) {
      r.notComparable(["form4797", "line8", "line11"], "Rental vehicle sale: Form 4797 gain/recapture not modeled by auto_expense; not sent");
    }
    if (interest) r.assume("rental_k1: rental vehicle loan interest sent as auto_expense actual_expenses.other (prorated by business use)");
    if (ppTax) r.assume("rental_k1: rental vehicle personal property tax sent as auto_expense actual_expenses.registration (prorated by business use)");
    r.assume("rental_k1: actual-method rental vehicle — April's business-use % sent as business_miles / total_miles of 10,000");
    out.push({
      label: vl,
      data: compact({
        vehicle_description: vehicleDescription(r, v, `Rental vehicle ${sm + k + 1}`),
        placed_in_service_date: r.str(`${v}.date_placed_in_service`) ?? "unknown",
        business_miles: Math.round(pct * 100),
        total_miles: 10000,
        method: "actual",
        actual_expenses: compact({ other: otherExp + interest || undefined, registration: ppTax || undefined }),
        purpose: "SCHEDULE_E",
      }),
    });
  }
  if (parking) {
    // Business parking and tolls are deductible in full on top of either
    // vehicle method (Pub. 463); auto_expense has no field for them.
    otherLines.push({ description: "Vehicle parking and tolls", amount: parking });
    r.assume("rental_k1: rental vehicle parking/tolls rerouted to a Schedule E line 19 other-expense row (auto_expense has no field)");
  }
  return out;
}

function mapScheduleE(ctx: MapContext): OpenTaxForm[] {
  const r = ctx.r;
  const forms: OpenTaxForm[] = [];
  const vehicles: Array<Vehicle & { property: number }> = [];
  const n = r.arr(E);
  let rentalProperties = 0;
  for (let i = 0; i < n; i++) {
    const b = `${E}[${i}]`;
    const label = `schedule_e_items[${i}]`;
    const tsj = personChoice(ctx, `${b}.property_owner`, label, true);
    const ptype = propertyType(r, `${b}.rental_type`, label);
    if (ptype !== 6) rentalProperties++;
    const royalty = ptype === 6;

    // Activity type (Schedule E line 2 / Form 8582).
    const realtor = r.bool(`${b}.is_realtor_material_participant`);
    const partRaw = r.take(`${b}.participation_type`);
    const part = norm(partRaw);
    let activity: "A" | "B" | "C" | "D";
    if (royalty) {
      activity = "D";
      r.assume("rental_k1: royalty properties treated as nonpassive portfolio income (activity type D)");
    } else if (realtor) {
      activity = "C";
      r.assume("rental_k1: April's real-estate-professional answer trusted as qualifying (no hours records) → activity type C (nonpassive)");
    } else if (part === "ACTIVE" || part === "ACTIVE_PARTICIPATION") activity = "A";
    else if (part === "PASSIVE" || part === "PASSIVE_PARTICIPATION") activity = "B";
    else if (!part) {
      activity = "A";
      r.assume("rental_k1: rental participation not recorded — active participation assumed (activity type A, $25k special allowance)");
    } else {
      r.errors.push(`${label}: unrecognized participation_type ${JSON.stringify(partRaw)}`);
      activity = "B";
    }

    // Income and the property's 1099-MISC forms.
    const income = r.num(`${b}.income.income_amt`);
    r.take(`${b}.income.is_1099misc_withholding`);
    let miscRents = 0;
    let miscRoyalties = 0;
    const f1099 = r.arr(`${b}.f1099_forms`);
    for (let k = 0; k < f1099; k++) {
      const f = `${b}.f1099_forms[${k}]`;
      const rents = r.num(`${f}.rent_amt`);
      const roy = r.num(`${f}.royalties_amt`);
      miscRents += rents;
      miscRoyalties += roy;
      const withheld = r.num(`${f}.fit_withheld`);
      const tin = r.str(`${f}.input_form_addressing_info.issuer.tin_tax_identification_number`);
      const recipient: Owner = tsj === "J" ? "T" : tsj;
      if (tsj === "J") r.assume("rental_k1: 1099-MISC on a jointly owned rental issued to the primary (April records no 1099 recipient)");
      // Box 1 rents/box 2 royalties: the property row already carries the
      // income (OpenTax ignores passthrough rents when a property exists and
      // rejects unlinked passthrough royalties), so the 1099-MISC is sent for
      // its withholding and as the rents source document only.
      if (roy) r.assume("rental_k1: rental 1099-MISC box 2 royalties are carried by the Schedule E property row (income_amt), not re-sent on f1099m");
      if (rents || withheld) {
        forms.push({
          node_type: "f1099m",
          data: compact({
            payer_name: (r.str(`${f}.input_form_addressing_info.issuer.name`) ?? "Rental 1099-MISC payer").slice(0, 40),
            payer_tin: tin9(tin),
            recipient_tin: digits(SYNTHETIC_SSN[recipient]),
            source_document_reference: `april:${label}.f1099_forms[${k}]`,
            box1_rents: rents || undefined,
            box1_rents_routing: rents ? "schedule_e" : undefined,
            box4_federal_withheld: withheld || undefined,
          }),
        });
      } else {
        r.take(`${f}.input_form_addressing_info.issuer.name`);
      }
    }
    if (!royalty && miscRents > income + 0.5) {
      r.warnings.push(`${label}: 1099-MISC rents ${miscRents} exceed rental income ${income}; following April's income_amt`);
    }
    if (royalty && miscRoyalties > income + 0.5) {
      r.warnings.push(`${label}: 1099-MISC royalties ${miscRoyalties} exceed royalty income ${income}; following April's income_amt`);
    }
    if (miscRents || miscRoyalties) r.assume("rental_k1: rental income_amt is total rents/royalties received, including amounts on the property's 1099-MISCs (not added again)");

    // Expenses.
    const x = `${b}.expenses`;
    const otherLines: Array<{ description: string; amount: number }> = [];
    const oe = r.arr(`${x}.other_expenses`);
    for (let k = 0; k < oe; k++) {
      const amt = r.num(`${x}.other_expenses[${k}].amt`);
      const desc = r.str(`${x}.other_expenses[${k}].desc`) ?? "Other expense";
      if (amt) otherLines.push({ description: desc, amount: amt });
    }

    // Depreciation, vehicles.
    r.take(`${b}.is_business_depreciable_assets`);
    r.take(`${b}.is_rental_vehicles`);
    const priorAssets = mapAssets(ctx, b, label, ptype);
    for (const v of mapVehicles(ctx, b, label, otherLines)) vehicles.push({ ...v, property: i });
    for (const f of [
      "is_maintains_written_policy_all_vehicles",
      "is_maintains_written_policy_prohibits_personal_use",
      "is_meets_demonstration_requirements",
      "is_more_than_five_vehicles",
      "is_treats_all_use_by_employees_as_personal_use",
    ]) r.take(`${b}.depreciation.${f}`); // Form 4562 Part V Section C: no 1040 effect
    if (r.num(`${b}.depreciation_carryover_disallowed_deduction_prior_year`)) {
      r.notComparable(["schedule_e_line18", "line8", "line11"],
        "Section 179 carryover from a prior year (Form 4562 line 10/13): OpenTax requires no prior-year carryover; not sent");
    }
    if (otherLines.length > 6) {
      const extra = otherLines.splice(5);
      otherLines.push({ description: "Other expenses (combined)", amount: extra.reduce((s, l) => s + l.amount, 0) });
      r.assume("rental_k1: more than 6 Schedule E other-expense rows — rows 6+ combined into one (OpenTax max 6)");
    }

    // Passive loss carryover.
    const priorLoss = dollars(r, `${b}.prior_year_loss_carryover_amt`, r.num(`${b}.prior_year_loss_carryover_amt`));
    if (priorLoss && (activity === "A" || activity === "B")) {
      r.assume("rental_k1: prior-year rental passive loss carryover — April's amount is the filed 2024 Form 8582 Part VII column (c) for this property (prior_year_8582_source references the April field)");
    }
    if (priorLoss && activity === "A") {
      r.assume("rental_k1: prior unallowed rental losses were incurred while actively participating (Form 8582 Part IV)");
    }
    if (priorLoss && (activity === "C" || activity === "D")) {
      r.notComparable(["line8", "line11"], "Prior-year passive loss carryover on a nonpassive (real-estate professional / royalty) property: OpenTax has no route; not sent");
    }

    // Disposition.
    if (r.bool(`${b}.is_disposed_of_this_year`)) {
      r.notComparable(["form4797", "form8582", "line7", "line8", "line11"],
        "Rental disposed of in 2025: OpenTax needs dated passive_property_sales with 469(g) evidence; sale gain and release of suspended losses not sent");
    }

    // QBI.
    const qcat = norm(r.take(`${b}.qualified_business_income_deduction_info.qbi_category`));
    const qamtRaw = r.peek(`${b}.qualified_business_income_deduction_info.qbi_income_amount`);
    const qamt = r.num(`${b}.qualified_business_income_deduction_info.qbi_income_amount`);
    let qbi: Record<string, unknown> = {};
    if (qcat === "QBI") qbi = { qbi_trade_or_business: "Y" };
    else if (qcat === "SSTB") qbi = { qbi_trade_or_business: "Y", qbi_specified_service: true };
    else if (qcat === "NONE" || qcat === "NO") qbi = { qbi_trade_or_business: "N" };
    else if (qcat) r.errors.push(`${label}: unrecognized qbi_category ${qcat}`);
    if ((qcat === "QBI" || qcat === "SSTB") && qamtRaw !== null && qamtRaw !== undefined && qamtRaw !== "") qbi.qbi_override = qamt;

    const payments = r.take(`${b}.is_f1099_payments_made`);
    const filed = r.take(`${b}.is_f1099_filed`);
    if (typeof payments !== "boolean") r.assume("rental_k1: Schedule E line A (1099 payments required) not answered — No assumed");
    if (payments === true && typeof filed !== "boolean") r.assume("rental_k1: Schedule E line B not answered — Yes assumed");

    const addr = `${b}.address`;
    const street = [r.str(`${addr}.address_line_1`), r.str(`${addr}.apt_number`)].filter(Boolean).join(" ");
    const otherDesc = r.str(`${b}.other_property_desc`);
    const name = r.str(`${b}.rental_name`) ?? street ?? `Rental property ${i + 1}`;

    forms.push({
      node_type: "schedule_e",
      data: compact({
        tsj,
        activity_id: `april:${label}`,
        property_description: name || `Rental property ${i + 1}`,
        property_type: ptype ?? 8,
        property_type_other_desc: otherDesc ?? (ptype === 8 ? "Other" : undefined),
        activity_type: activity,
        fair_rental_days: Math.round(r.num(`${b}.num_days_rented`)),
        personal_use_days: Math.round(r.num(`${b}.num_days_personal`)),
        rent_income: royalty ? 0 : income,
        royalties_income: royalty ? income : undefined,
        form_1099_payments_made: payments === true,
        form_1099_filed: payments === true ? (typeof filed === "boolean" ? filed : true) : (typeof filed === "boolean" ? filed : undefined),
        street_address: street || undefined,
        city: r.str(`${addr}.city`),
        state: r.str(`${addr}.state`),
        zip: r.str(`${addr}.zip_code`),
        placed_in_service: r.bool(`${b}.is_acquired_this_year`) || undefined,
        prior_unallowed_passive_operating: priorLoss && (activity === "A" || activity === "B") ? priorLoss : undefined,
        prior_passive_losses_active_when_incurred: priorLoss && activity === "A" ? true : undefined,
        prior_year_8582_source: priorLoss && (activity === "A" || activity === "B")
          ? { tax_year: YEAR - 1, activity_id: `april:${label}`, filed_part_vii_column_c: priorLoss, source_document_reference: `april:${label}.prior_year_loss_carryover_amt` }
          : undefined,
        ...qbi,
        expense_advertising: r.num(`${x}.advertising_amt`),
        expense_cleaning: r.num(`${x}.cleaning_and_maintenance_amt`),
        expense_commissions: r.num(`${x}.commissions_amt`),
        expense_insurance: r.num(`${x}.insurance_amt`),
        expense_legal_professional: r.num(`${x}.legal_and_professional_service_amt`),
        expense_management: r.num(`${x}.management_fees_amt`),
        expense_mortgage_interest: r.num(`${x}.interest.mortgage_interest_paid_amt`),
        expense_other_interest: r.num(`${x}.interest.other_interest_expense_amt`),
        expense_repairs: r.num(`${x}.repairs_amt`),
        expense_supplies: r.num(`${x}.supplies_expense_amt`),
        expense_taxes: r.num(`${x}.taxes_amt`),
        expense_utilities: r.num(`${x}.utilities_amt`),
        prior_year_assets: priorAssets.length ? priorAssets : undefined,
        expense_other_lines: otherLines.length ? otherLines : undefined,
      }),
    });
  }

  // auto_expense posts its Schedule E total to the single rental property.
  const deductible = vehicles.filter((v) => (v.data.business_miles as number) > 0);
  if (deductible.length && rentalProperties !== 1) {
    r.notComparable(["schedule_e_line6", "line8", "line11"],
      "Rental vehicle expenses with more than one rental property: OpenTax's auto_expense needs exactly one Schedule E rental to post to; not sent");
  } else {
    for (const v of vehicles) {
      if (v.data.placed_in_service_date === "unknown") r.assume("rental_k1: rental vehicle placed-in-service date not recorded (informational in OpenTax)");
      forms.push({ node_type: "auto_expense", data: v.data });
    }
  }
  return forms;
}

// ─── K-1s ───────────────────────────────────────────────────────────────────

type K1Kind = "P" | "S" | "T";

function parseK1Kind(raw: Json | undefined): K1Kind | undefined {
  const n = norm(raw);
  if (/^(PARTNERSHIP|1065|K1_?1065|FORM_?1065|LLC)$/.test(n)) return "P";
  if (/^(S_?CORP|S_?CORPORATION|1120_?S|K1_?1120_?S|SCORP)$/.test(n)) return "S";
  if (/^(TRUST|ESTATE|ESTATE_OR_TRUST|TRUST_OR_ESTATE|1041|K1_?1041)$/.test(n)) return "T";
  return undefined;
}

function k1Kind(r: Reader, path: string, label: string): K1Kind | undefined {
  const raw = r.take(path);
  const kind = parseK1Kind(raw);
  if (!kind) r.errors.push(`${label}: unrecognized k1_type ${JSON.stringify(raw)}`);
  return kind;
}

/** Code rows (code + amt). Unknown (non-letter) codes fail the case. */
function codeRows(r: Reader, base: string, label: string): Array<{ code: string; amt: number; path: string }> {
  const rows: Array<{ code: string; amt: number; path: string }> = [];
  const n = r.arr(base);
  for (let k = 0; k < n; k++) {
    const p = `${base}[${k}]`;
    const raw = r.take(`${p}.code`);
    const amt = r.num(`${p}.amt`);
    if (!amt) continue;
    const code = k1Code(raw);
    if (!code) {
      r.errors.push(`${label}: unrecognized code ${JSON.stringify(raw)} at ${p}`);
      continue;
    }
    rows.push({ code, amt, path: p });
  }
  return rows;
}

/** Form 1041 K-1 boxes 6-8 need whole-dollar positive income with a
 * per-activity statement row; a loss has no OpenTax route. */
function trustActivityBoxes(r: Reader, b: string, name: string, ref: string, box6: number, box7: number, box8: number) {
  const fields: Record<string, unknown> = {};
  const rows: Array<Record<string, unknown>> = [];
  for (const [box, key, amount, path] of [
    ["6", "box6_ordinary_business", box6, "ordinary_income_amt"],
    ["7", "box7_rental_real_estate", box7, "net_rental_income_amt"],
    ["8", "box8_other_rental", box8, "other_rental_income_amt"],
  ] as const) {
    if (amount < 0) {
      r.notComparable(["schedule_e_line33", "line8", "line11"], "Trust/estate K-1 business or rental loss (boxes 6-8): OpenTax k1_trust needs a Schedule E limitation route it does not have; not sent");
      continue;
    }
    if (amount === 0) continue;
    const whole = dollars(r, `${b}.${path}`, amount);
    fields[key] = whole;
    rows.push({ box, activity_name: name, statement_reference: ref, income: whole });
    r.assume("rental_k1: trust K-1 box 6-8 income is one activity per box (statement row references the April K-1)");
  }
  if (rows.length) fields.box6_8_activity_statement = rows;
  return fields;
}

function mapK1s(ctx: MapContext): OpenTaxForm[] {
  const r = ctx.r;
  const partnerships: Record<string, unknown>[] = [];
  const sCorps: Record<string, unknown>[] = [];
  const trusts: Record<string, unknown>[] = [];
  const n = r.arr(K);
  // OpenTax's Form 7203 loss route takes exactly one S-corp K-1 with a box 1 loss.
  const sCorpLosses = Array.from({ length: n }, (_, j) => j).filter((j) =>
    parseK1Kind(r.peek(`${K}[${j}].k1_type`)) === "S" && Number(r.peek(`${K}[${j}].ordinary_income_amt`) ?? 0) < 0
  ).length;
  for (let i = 0; i < n; i++) {
    const b = `${K}[${i}]`;
    const label = `k1_forms[${i}]`;
    const kind = k1Kind(r, `${b}.k1_type`, label);
    const owner = personChoice(ctx, `${b}.owner`, label, false) as Owner;
    const tin = digits(SYNTHETIC_SSN[owner]);
    const ref = `april:${label}`;
    const name = r.str(`${b}.issuer_name`) ?? `K-1 issuer ${i + 1}`;
    const einRaw = r.str(`${b}.input_form_addressing_info.issuer.tin_tax_identification_number`);
    const ein = tin9(einRaw);
    if (einRaw && !ein) r.warnings.push(`${label}: issuer EIN ${JSON.stringify(einRaw)} is not 9 digits; not sent`);

    // Fiscal-year K-1s: OpenTax only takes calendar 2025 sources.
    const begin = r.str(`${b}.beginning_date`);
    const end = r.str(`${b}.end_date`);
    if (end && !end.startsWith(String(YEAR))) r.warnings.push(`${label}: K-1 tax year ends ${end} (not in ${YEAR}); sent as a ${YEAR} K-1 as entered`);
    if (begin || end) r.assume("rental_k1: fiscal-year K-1 dates are informational; the K-1 is sent as a TY2025 source");
    r.take(`${b}.is_amended`);

    // Common boxes.
    const box1 = r.num(`${b}.ordinary_income_amt`);
    const box2 = r.num(`${b}.net_rental_income_amt`);
    const box3 = r.num(`${b}.other_rental_income_amt`);
    const interest = r.num(`${b}.interest_income_amt`);
    const divs = r.num(`${b}.ordinary_dividends_amt`);
    const qdivs = r.num(`${b}.qualified_dividends_amt`);
    const st = r.num(`${b}.net_short_term_capital_gain_loss_amt`);
    const lt = r.num(`${b}.net_long_term_capital_gain_loss_amt`);
    const s179 = r.num(`${b}.section179_deduction_amt`);
    const amt = codeRows(r, `${b}.amt_adjustments`, label).reduce((s, row) => s + row.amt, 0);
    if (amt) {
      // OpenTax routes K-1 AMT items to Form 6251 other_adjustments, which it
      // refuses until line-specific AMT modeling exists.
      r.notComparable(["form6251", "line17", "line24"], "K-1 AMT adjustments: OpenTax Form 6251 rejects K-1 other_adjustments without line-specific modeling; not sent");
    }
    const credits = codeRows(r, `${b}.credits`, label);
    const deductions = codeRows(r, `${b}.other_deductions`, label);
    const otherIncome = codeRows(r, `${b}.other_income_loss`, label);
    const otherInfo = codeRows(r, `${b}.other_information`, label);
    const gp = `${b}.partnership`;
    const g4a = r.num(`${gp}.guaranteed_for_services_amt`);
    const g4b = r.num(`${gp}.guaranteed_for_capital_amt`);
    const se = r.num(`${gp}.self_employment_earnings_loss_amt`);
    const taxExempt = r.num(`${gp}.tax_exempt_inc_nondeduct_expenses_amt`);
    const partnerType = norm(r.take(`${gp}.partner_type`));
    const isFinal = r.bool(`${b}.is_final`);
    const material = r.bool(`${b}.is_material_participation`);
    const participation = norm(r.take(`${b}.participation_type`));
    if (participation && !["ACTIVE", "PASSIVE"].includes(participation)) r.errors.push(`${label}: unrecognized participation_type ${participation}`);
    const priorCarry = r.bool(`${b}.is_prior_year_passive_loss_carryover`);
    const hi = r.num(`${b}.health_insurance.health_insurance_premiums_paid_amt`);
    const qcat = norm(r.take(`${b}.qualified_business_income_deduction_info.qbi_category`));
    const qamtRaw = r.peek(`${b}.qualified_business_income_deduction_info.qbi_income_amount`);
    const qamt = r.num(`${b}.qualified_business_income_deduction_info.qbi_income_amount`);
    if (qcat && !["QBI", "SSTB", "NONE", "NO"].includes(qcat)) r.errors.push(`${label}: unrecognized qbi_category ${qcat}`);
    const sc = `${b}.scorp`;
    r.take(`${sc}.is_basis_required`);
    r.take(`${sc}.allocation_percentage`);
    const basisRows = codeRows(r, `${sc}.shareholder_basis`, label);

    if (kind === undefined) continue;
    if (partnerType && !["GENERAL", "LIMITED", "NONE"].includes(partnerType)) r.errors.push(`${label}: unrecognized partner_type ${partnerType}`);
    if (kind !== "P" && (g4a || g4b || se || taxExempt)) r.warnings.push(`${label}: partnership-only boxes on a ${kind === "S" ? "S corporation" : "trust"} K-1; not sent`);
    if (partnerType === "LIMITED" && material) r.warnings.push(`${label}: limited partner marked as materially participating; sent as entered (nonpassive box 1)`);

    if (hi) {
      r.notComparable(["schedule1_line17", "line10", "line11"],
        "K-1 self-employed health insurance (partner / >2% S-corp shareholder): OpenTax Form 7206 only takes Schedule C sources; deduction not sent");
    }
    if (priorCarry) {
      r.notComparable(["form8582", "line8", "line11"],
        "K-1 prior-year passive loss carryover: April records yes/no only (no amount or activity history); not sent");
    }
    if (isFinal && priorCarry) {
      r.notComparable(["form8582", "line8", "line11"], "Final K-1 with suspended passive losses: release on disposition not modeled on OpenTax K-1 nodes");
    }

    // Passive classification (Form 8582). Rental boxes 2-3 are passive unless
    // the owner is a real-estate professional, which April does not ask on K-1s.
    const box1Status = material ? "nonpassive" : "passive";
    if (!material || box2 || box3) r.assume("rental_k1: K-1 passive status — box 1 from April's material-participation answer, boxes 2-3 rental (passive, not a real-estate professional); partnership not publicly traded; review references point to the April K-1");
    if (box2 < 0 && participation === "ACTIVE") {
      r.notComparable(["form8582", "line8", "line11"],
        "K-1 box 2 rental loss with active participation: OpenTax treats K-1 rentals as other passive (no $25k special allowance)");
    }
    const review = compact({
      box1: box1 ? box1Status : undefined,
      box2: box2 ? "passive" : undefined,
      box3: box3 ? "passive" : undefined,
      recipient_tin: tin,
      partnership_not_publicly_traded_verified: kind === "P" ? true : undefined,
      activity_statement_reference: ref,
      participation_workpaper_reference: ref,
    });
    const hasPassiveBox = box1 || box2 || box3;

    // QBI amount: April's QBI answer, else a box 20 Z / 17 V code row.
    const qbiCode = kind === "P" ? "Z" : "V";
    const qbiFromCode = otherInfo.filter((row) => row.code === qbiCode).reduce((s, row) => s + row.amt, 0);
    let qbi: number | undefined;
    if (qcat === "QBI" || qcat === "SSTB") {
      qbi = qamtRaw !== null && qamtRaw !== undefined && qamtRaw !== "" ? qamt : (qbiFromCode || box1);
      if (qamtRaw === null || qamtRaw === undefined || qamtRaw === "") r.assume("rental_k1: K-1 QBI amount not entered — box 1 (or the Section 199A code row) used");
      if (qbiFromCode && qamt && Math.abs(qbiFromCode - qamt) > 1) r.warnings.push(`${label}: QBI answer ${qamt} ≠ code ${qbiCode} row ${qbiFromCode}; using the QBI answer`);
    }
    let w2Wages = 0;
    for (const row of otherInfo) {
      if (row.code === qbiCode) continue;
      if (row.code === "W" && kind === "P") w2Wages += row.amt; // not a 1065 code; tolerated
      else r.notComparable(["form8995", "line13", "line15"], `K-1 ${kind === "P" ? "box 20" : kind === "S" ? "box 17" : "box 14"} other information (code ${row.code}): no OpenTax field; not sent`);
    }

    // Credits.
    const creditFields: Record<string, unknown> = {};
    for (const row of credits) {
      if (kind !== "T" && row.code === "K") {
        creditFields[kind === "P" ? "box15_code_k_disabled_access_credit" : "box13_code_k_disabled_access_credit"] = row.amt;
        creditFields.disabled_access_credit_subject_to_passive_activity_limit = !material;
        r.assume("rental_k1: K-1 disabled-access credit is subject to the passive limit exactly when the owner did not materially participate");
      } else {
        r.notComparable(["schedule3", "line20", "line24"], `K-1 credit code ${row.code}: not modeled by OpenTax's K-1 node; not sent`);
      }
    }

    // Other deductions (1065 box 13 / 1120-S box 12).
    let investmentInterest = 0;
    for (const row of deductions) {
      if (kind !== "T" && row.code === "H") {
        investmentInterest += row.amt;
        // OpenTax routes code H to Form 4952, which refuses without explicit
        // AMT refigure facts April does not collect.
        r.notComparable(["form4952", "schedule_a_line9", "line12e", "line15"], "K-1 investment interest expense (code H): OpenTax Form 4952 needs AMT refigure facts; not sent");
      } else r.notComparable(["schedule_a", "line12e", "line15"], `K-1 other deduction code ${row.code}: OpenTax does not route K-1 deduction codes other than H; not sent`);
    }

    // Other income (1065 box 11 / 1120-S box 10 / 1041 box 5).
    const otherIncomeFields: Record<string, unknown> = {};
    for (const row of otherIncome) {
      const whole = dollars(r, `${row.path}.amt`, row.amt);
      if (kind === "P" && row.code === "E" && whole > 0) {
        otherIncomeFields.box11_code_e_cod = {
          reported_amount: whole, debt_reference: ref, statement_reference: ref, recipient_tin: tin,
          fully_taxable_reviewed: true, no_section108_exclusion_confirmed: true, not_reported_on_form1099c_confirmed: true,
          taxability_workpaper_reference: ref,
        };
        r.assume("rental_k1: K-1 box 11 code E cancellation of debt is fully taxable (no §108 exclusion) and not also on a 1099-C");
      } else if (kind === "P" && row.code === "J" && whole > 0) {
        otherIncomeFields.box11_code_j_recovery = {
          reported_amount: whole, taxable_amount: whole, prior_year_tax_benefit_reviewed: true,
          prior_year_tax_benefit_workpaper_reference: ref, statement_reference: ref, recipient_tin: tin,
        };
        r.assume("rental_k1: K-1 code J recovery fully taxable (prior deduction gave a full tax benefit)");
      } else if (kind === "S" && row.code === "J" && whole > 0) {
        Object.assign(otherIncomeFields, {
          box10_code_j_recovery: whole, box10_code_j_taxable_recovery: whole,
          box10_code_j_tax_benefit_workpaper_reference: ref, box10_code_j_prior_year_tax_benefit_reviewed: true,
        });
        r.assume("rental_k1: K-1 code J recovery fully taxable (prior deduction gave a full tax benefit)");
      } else if (kind === "P" && row.code === "K" && whole > 0) {
        otherIncomeFields.box11_code_k_gambling = {
          reported_winnings: whole, reported_losses: 0, nonbusiness_gambling_confirmed: true, no_overlap_with_w2g_confirmed: true,
          statement_reference: ref, recipient_tin: tin, gambling_review_reference: ref,
        };
        r.assume("rental_k1: K-1 box 11 code K gambling is nonbusiness and not also on a W-2G");
      } else {
        r.notComparable(["schedule1_line8z", "line8", "line11"], `K-1 other income code ${row.code}: OpenTax needs a typed, reviewed source for this code; not sent`);
      }
    }

    if (kind === "P") {
      partnerships.push(compact({
        partnership_name: name,
        partnership_ein: ein,
        source_document_reference: ref,
        recipient_tin: tin,
        box1_ordinary_business: box1,
        box2_rental_re: box2,
        box3_other_rental: box3,
        eic_passive_activity_review: hasPassiveBox ? review : undefined,
        box4a_guaranteed_services: g4a,
        box4b_guaranteed_capital: g4b,
        box5_interest: interest,
        box6a_ordinary_dividends: divs,
        box6b_qualified_dividends: qdivs,
        box8_net_st_cap_gain: st,
        box9a_net_lt_cap_gain: lt,
        box12_section_179: s179,
        box14a_se_earnings: se,
        box18_tax_exempt_income: taxExempt,
        box20z_qbi: qbi,
        box20_sstb: qcat === "SSTB" || undefined,
        box20_w2_wages: w2Wages || undefined,
        ...creditFields,
        ...otherIncomeFields,
      }));
    } else if (kind === "S") {
      const data: Record<string, unknown> = compact({
        corporation_name: name,
        corporation_ein: ein,
        source_document_reference: ref,
        recipient_tin: tin,
        box1_ordinary_business: box1,
        box2_rental_re: box2,
        box3_other_rental: box3,
        eic_passive_activity_review: hasPassiveBox ? review : undefined,
        box4_interest: interest,
        box5a_ordinary_dividends: divs,
        box5b_qualified_dividends: qdivs,
        box7_net_st_cap_gain: st,
        box8a_net_lt_cap_gain: lt,
        box11_section_179: s179,
        qbi_amount: qbi,
        sstb_indicator: qcat === "SSTB" || undefined,
        ...creditFields,
        ...otherIncomeFields,
      });
      // Shareholder basis matters only for a loss (Form 7203). April's codes:
      // A = beginning stock basis, B = beginning debt basis (assumed).
      const stock = basisRows.filter((row) => row.code === "A").reduce((s, row) => s + row.amt, 0);
      const debt = basisRows.filter((row) => row.code !== "A").reduce((s, row) => s + row.amt, 0);
      if (box1 < 0) {
        const others = [box2, box3, interest, divs, st, lt, s179, investmentInterest].some((v) => v !== 0) || Object.keys(otherIncomeFields).length > 0;
        const sCorpCount = Array.from({ length: n }, (_, j) => parseK1Kind(r.peek(`${K}[${j}].k1_type`))).filter((k) => k === "S").length;
        if (material && !priorCarry && stock > 0 && !debt && !others && sCorpLosses === 1 && sCorpCount === 1 && ein) {
          const shareholder = (ctx.names[owner] ?? "Shareholder").replace(/[^A-Za-z0-9' -]/g, "").trim().slice(0, 35) || "Shareholder";
          data.form7203_stock_loss_ledger = {
            shareholder_ssn: tin,
            shareholder_name_as_on_k1: shareholder,
            corporation_ein: ein,
            beginning_stock_basis: dollars(r, `${sc}.shareholder_basis`, stock),
            beginning_basis_workpaper_reference: `${ref}.scorp.shareholder_basis`,
            original_shareholder: true,
            all_shares_one_stock_block: true,
            no_current_year_stock_transactions: true,
            no_section_1367_1_g_election: true,
            no_other_current_year_stock_basis_changes: true,
            no_other_schedule_e_activity: true,
            materially_participated_in_s_corporation: true,
            material_participation_workpaper_reference: ref,
            no_shareholder_debt_or_repayments: true,
            no_prior_year_suspended_losses: true,
            no_at_risk_or_passive_limitation: true,
          };
          data.box1_ordinary_business = dollars(r, `${b}.ordinary_income_amt`, box1);
          r.assume("rental_k1: S-corp box 1 loss — April's shareholder basis code A is beginning stock basis; original shareholder, one stock block, no other basis changes, debt, prior suspended losses or at-risk limits (Form 7203 stock ledger)");
        } else {
          delete data.box1_ordinary_business;
          if (data.eic_passive_activity_review) delete (data.eic_passive_activity_review as Record<string, unknown>).box1;
          r.notComparable(["schedule_e_line28", "line8", "line11"],
            "S-corp box 1 loss: OpenTax's Form 7203 route needs a materially-participating single-loss K-1 with stock basis only; loss not sent");
        }
      } else if (stock || debt) {
        r.warnings.push(`${label}: shareholder basis (stock ${stock}, debt ${debt}) not sent — no loss, so basis does not limit the 1040`);
      }
      if (box2 < 0 || box3 < 0) r.assume("rental_k1: S-corp rental losses (boxes 2-3) assumed within stock basis (no Form 7203 limit applied)");
      sCorps.push(data);
    } else {
      // Form 1041 K-1: box 1 interest, 2a/2b dividends, 3 ST, 4a LT, 6 business, 7 rental RE, 8 other rental.
      r.assume("rental_k1: trust/estate K-1 sent as a trust (entity_type) with April's boxes mapped to their Form 1041 K-1 equivalents");
      if (s179 || qbi !== undefined) {
        r.notComparable(["line8", "line11", "line15"], "Trust K-1 section 179 / QBI: no OpenTax k1_trust field; not sent");
      }
      trusts.push(compact({
        estate_trust_name: name,
        entity_type: "trust",
        estate_trust_ein: ein,
        source_document_reference: ref,
        beneficiary_ssn: tin,
        box1_interest: interest,
        box2a_ordinary_dividends: divs,
        box2b_qualified_dividends: qdivs,
        box3_net_st_cap_gain: st,
        box4a_net_lt_cap_gain: lt,
        ...trustActivityBoxes(r, b, name, ref, box1, box2, box3),
      }));
    }
  }
  return [
    ...partnerships.map((data) => ({ node_type: "k1_partnership", data })),
    ...sCorps.map((data) => ({ node_type: "k1_s_corp", data })),
    ...trusts.map((data) => ({ node_type: "k1_trust", data })),
  ];
}

export const IGNORE: IgnoreRule[] = [
  { pattern: `${E.replace("schedule_e_items", "schedule_e_items[]")}.f1099_forms[].uploaded_document.**`, reason: "uploaded-document metadata for the rental 1099" },
];

export const rentalK1: AreaMapper = {
  name: "rental_k1",
  ignore: IGNORE,
  map(ctx): OpenTaxForm[] {
    return [...mapScheduleE(ctx), ...mapK1s(ctx)];
  },
};
