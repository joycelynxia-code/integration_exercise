// Investments & retirement: 1099-INT/DIV/OID, 1099-B/8949/Schedule D,
// capital loss carryover, Form 4952, 1099-R (rollovers, Roth conversions,
// QCDs, Form 8606 basis), SSA-1099, IRA/Roth contributions, Form 5329
// excess contributions, SEP/SIMPLE, Schedule B Part III.
//
// The IRA deduction needs MAGI, so this module sets ctx.ira and the runner
// adds ira_deduction_worksheet on a second pass (see run.ts).
//
// Form 6781 / Section 1256 questions in April's DIY interview do not write to
// the profile payload, so there is nothing to map for them.
//
// Docs: docs/assumptions/investments_retirement.md

import type { IgnoreRule } from "../ignore-list.ts";
import type { Json } from "../paths.ts";
import { isTy2025IrsCountryCode } from "../../vendor/opentax/forms/f1040/nodes/irs_country_code.ts";
import { type AreaMapper, compact, digits, type IraPlan, type MapContext, type OpenTaxForm, type Owner, ownerOf, type Reader, stateBoxes, SYNTHETIC_SSN, type Who } from "./core.ts";

const AREA = "investments_retirement";
const FSD = "profile.form_staging_data";
const tin = (owner: Owner) => digits(SYNTHETIC_SSN[owner]);
const round2 = (n: number) => Math.round(n * 100) / 100;

/** 2025 IRA contribution limit (IRC §219(b)(5)); age 50+ adds the $1,000 catch-up. */
const IRA_LIMIT = 7000;
const IRA_LIMIT_50 = 8000;
/** Foreign tax credit without Form 1116 (2025 Form 1116 instructions). */
const FTC_ELECTION_LIMIT = { mfj: 600, other: 300 };

// ─── 1099-R ────────────────────────────────────────────────────────────────

const DISTRIBUTION_CODE: Record<string, string> = {
  ONE: "1", TWO: "2", THREE: "3", FOUR: "4", FIVE: "5", SIX: "6", SEVEN: "7", EIGHT: "8",
};
const VALID_CODES = new Set("1 2 3 4 5 6 7 8 A B C D E F G H J K L M N P Q R S T U V W Y".split(" "));
const ROTH_CODES = new Set(["J", "Q", "T"]);
const EARLY_CODES = new Set(["1", "J", "S"]);

function distributionCode(r: Reader, path: string, raw: Json): string | undefined {
  const s = String(raw).trim().toUpperCase().replace(/^CODE[_\s-]*/, "");
  const code = DISTRIBUTION_CODE[s] ?? s;
  if (!VALID_CODES.has(code)) {
    r.errors.push(`${path}: unrecognized distribution code ${JSON.stringify(raw)}`);
    return undefined;
  }
  return code;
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

/** A 1099-R as sent to OpenTax, plus facts later steps need. */
type RItem = { form: OpenTaxForm; owner: Owner; label: string; ira: boolean; roth: boolean; conversion: boolean };

function iraRolloverEvidence(ctx: MapContext, owner: Owner, ref: string, account: string, toPlan: boolean) {
  ctx.r.assume(`${AREA}: IRA rollover evidence (traditional IRA source, completed within 60 days in ${ctx.year}, not inherited, not an RMD, account registration) assumed; April asks only whether it was rolled over`);
  return {
    source_ira_type: "traditional",
    destination: toPlan ? "qualified_plan" : "ira",
    ...(toPlan
      ? { destination_name: "Employer plan (april assumed)", qualified_plan_acceptance_reference: `${ref}:plan-acceptance` }
      : { destination_ira_type: "traditional" }),
    distributed_on: `${ctx.year}-01-15`,
    completed_on: `${ctx.year}-02-15`,
    last_ira_to_ira_rollover_on: null,
    not_inherited_ira_confirmed: true,
    account_registration_source_reference: `${ref}:account-registration`,
    registered_account_number: account,
    registered_owner_ssn: SYNTHETIC_SSN[owner],
    not_required_minimum_distribution_confirmed: true,
    rollover_eligibility_review_reference: `${ref}:rollover-review`,
  };
}

function mapF1099Rs(ctx: MapContext): RItem[] {
  const r = ctx.r;
  const items: RItem[] = [];
  const base = `${FSD}.retirement.f1099r_forms`;
  const n = r.arr(base);
  for (let i = 0; i < n; i++) {
    const b = `${base}[${i}]`;
    const label = `f1099r_forms[${i}]`;
    const ref = `april:${label}`;
    const owner = ownerOf(ctx, b, label);
    const iss = `${b}.input_form_addressing_info.issuer`;
    const ein = r.str(`${iss}.tin_tax_identification_number`);

    const ownerName = r.str(`${b}.form_owner_first_name`);
    const name = ctx.names[owner];
    if (ownerName && name && ownerName.toLowerCase() !== name.toLowerCase()) {
      r.warnings.push(`${label}: form_owner_first_name "${ownerName}" but recipient _id is ${owner === "T" ? "primary" : "spouse"} (${name}); using recipient _id`);
    }

    const codes = (r.take(`${b}.distribution_codes`) as Json[] | null) ?? [];
    for (let k = 0; k < codes.length; k++) r.take(`${b}.distribution_codes[${k}]`);
    const mapped = codes.map((c, k) => distributionCode(r, `${b}.distribution_codes[${k}]`, c)).filter((c): c is string => !!c);
    if (codes.length === 0) r.errors.push(`${label}: no distribution code`);
    if (mapped.length > 2) r.errors.push(`${label}: ${mapped.length} distribution codes; max 2`);

    const notDetermined = r.bool(`${b}.is_taxable_amount_not_determined`);
    const gross = r.num(`${b}.gross_distribution`);
    const taxable = r.num(`${b}.taxable_amount`);
    if (notDetermined && taxable === gross && gross > 0) {
      r.warnings.push(`${label}: box 2b "not determined" is checked but taxable_amount equals gross (${gross}); sent as entered`);
    }
    const ira = r.bool(`${b}.is_ira_sep_simple`);
    const roth = ROTH_CODES.has(mapped[0] ?? "");
    const withheld = r.num(`${b}.fit_withheld`);
    const st = stateBoxes(r, b, label);
    const qcd = r.num(`${b}.qcd_amt`);

    const common = compact({
      payer_name: r.str(`${iss}.name`),
      payer_ein: ein ? digits(ein) : undefined,
      payer_address_line1: r.str(`${iss}.address.address_line_1`),
      payer_address_city: r.str(`${iss}.address.city`),
      payer_address_state: r.str(`${iss}.address.state`),
      payer_address_zip: r.str(`${iss}.address.zip_code`),
      recipient_ssn: SYNTHETIC_SSN[owner],
      ts: owner,
      box2b_not_determined: notDetermined,
      box2b_total_dist: r.bool(`${b}.is_total_distribution`),
      box5_employee_contributions: r.num(`${b}.employee_contributions_amt`),
      box7_distribution_code: mapped[0],
      box7_code2: mapped[1],
      box7_ira_simple_indicator: ira,
      box9a_pct_total: r.num(`${b}.percentage_of_total_distribution`),
      box11_first_year_roth: firstRothYear(r, `${b}.first_year_of_designated_roth_contribution`),
      box15_payer_state: st.state,
    });
    const capGain = r.num(`${b}.capital_gain`);

    // Roth conversion (backdoor Roth): the converted part becomes its own
    // item so a rollover of the rest applies only to the rest. OpenTax's
    // rollover_code C does not change line 4b (it adds box 2a, like a plain
    // distribution) and its Form 8606 output fails without a same-owner
    // nondeductible contribution, so the converted part is sent as a plain
    // IRA distribution with April's taxable amount.
    const converts = r.bool(`${b}.is_backdoor_roth_rollover`);
    let convAmt = r.num(`${b}.backdoor_roth_amt`);
    if (converts && (convAmt <= 0 || convAmt > gross)) {
      if (convAmt > gross) r.warnings.push(`${label}: backdoor_roth_amt ${convAmt} exceeds gross ${gross}; treated as fully converted`);
      convAmt = gross;
    }
    if (!converts && convAmt > 0) r.warnings.push(`${label}: backdoor_roth_amt ${convAmt} but is_backdoor_roth_rollover is not set; not treated as a conversion`);
    const conv = converts ? convAmt : 0;
    const rest = round2(gross - conv);
    const convTaxable = gross > 0 ? round2(taxable * conv / gross) : 0;
    const restTaxable = round2(taxable - convTaxable);

    const rolls = r.bool(`${b}.is_rolled_over`);
    const rollAmt = r.num(`${b}.non_backdoor_rollover_amt`);
    if (!rolls && rollAmt > 0) r.warnings.push(`${label}: non_backdoor_rollover_amt ${rollAmt} but is_rolled_over is not set; not treated as a rollover`);

    const push = (data: Record<string, unknown>, suffix: string, conversion: boolean) =>
      items.push({ form: { node_type: "f1099r", data: compact({ ...common, ...data, source_document_reference: `${ref}${suffix}` }) }, owner, label, ira, roth, conversion });

    const split = conv > 0 && rest > 0;
    if (split) r.assume(`${AREA}: a partly converted 1099-R is split into a converted item and the rest; box 2a is prorated by amount, withholding and capital gain stay on the unconverted item`);
    if (conv > 0) {
      r.assume(`${AREA}: Roth conversion sent as a taxable IRA distribution of April's box 2a (OpenTax's rollover_code C gives the same line 4b)`);
      push({
        box1_gross_distribution: conv,
        box2a_taxable_amount: convTaxable,
        box4_federal_withheld: split ? 0 : withheld,
        box3_capital_gain: split ? 0 : capGain,
        box14_state_tax: split ? 0 : st.withheld,
        box16_state_distribution: split ? 0 : st.amount,
      }, split ? "#converted" : "", true);
      if (qcd && !split) r.warnings.push(`${label}: QCD ${qcd} on a fully converted distribution; ignored`);
    }
    if (rest > 0 || conv === 0) {
      const data: Record<string, unknown> = {
        box1_gross_distribution: rest,
        box2a_taxable_amount: restTaxable,
        box3_capital_gain: capGain,
        box4_federal_withheld: withheld,
        box14_state_tax: st.withheld,
        box16_state_distribution: st.amount,
      };
      if (rolls && rest > 0) {
        const partial = rollAmt > 0 && rollAmt < rest;
        data.rollover_code = partial ? "X" : "G";
        if (partial) data.partial_rollover_amount = rollAmt;
        if (rollAmt > rest) r.warnings.push(`${label}: non_backdoor_rollover_amt ${rollAmt} exceeds the unconverted distribution ${rest}; treated as a full rollover`);
        if (ira) {
          const account = `april-${label}`;
          data.account_number = account;
          data.ira_rollover = iraRolloverEvidence(ctx, owner, `${ref}${split ? "#distributed" : ""}`, account, mapped[0] === "G");
          // OpenTax: a partial pretax IRA rollover needs box 2a = gross or undetermined.
          if (partial && restTaxable !== rest) {
            r.warnings.push(`${label}: partial IRA rollover with box 2a ${restTaxable} ≠ gross ${rest}; box 2a sent as undetermined`);
            delete data.box2a_taxable_amount;
          }
        } else {
          if (rollAmt === 0) r.assume(`${AREA}: non-IRA plan rollover: the whole distribution was rolled over when April gives no amount`);
          if (EARLY_CODES.has(mapped[0] ?? "")) {
            // OpenTax's Form 5329 line 1 takes box 2a of a non-IRA item even
            // when a rollover_code removes the rolled part from line 5b.
            // Reducing box 2a by the rolled amount gives the same line 5b and
            // the correct early-distribution base.
            delete data.rollover_code;
            delete data.partial_rollover_amount;
            data.box2a_taxable_amount = round2(Math.max(0, restTaxable - (partial ? rollAmt : rest)));
            r.assume(`${AREA}: early (code 1/J/S) non-IRA rollover sent as box 2a less the rolled amount, without rollover_code (same line 5b; OpenTax's Form 5329 would otherwise tax the rolled part)`);
          }
        }
      }
      if (qcd > 0) {
        if (!ira) {
          r.warnings.push(`${label}: QCD ${qcd} on a non-IRA distribution; OpenTax only excludes QCDs from IRAs`);
          r.notComparable(["line4b", "line5b", "line11"], `${label}: QCD from a non-IRA distribution`);
        } else if (data.rollover_code) {
          r.notComparable(["line4b", "line11"], `${label}: QCD and rollover on the same IRA distribution; OpenTax cannot combine them, QCD not sent`);
        } else if (qcd >= rest) data.qcd_full = true;
        else data.qcd_partial_amount = qcd;
      }
      push(data, split ? "#distributed" : "", false);
    }
  }
  return items;
}

// ─── Form 8606: basis with traditional IRA distributions, Roth basis ──────

/** Form 8606 Part I for a traditional IRA distribution when the owner has
 * prior-year basis. OpenTax's Form 8606 node takes one owner's activity, and
 * it needs `nondeductible_contributions` from exactly one source: this 1099-R
 * (0, when the owner made no contribution) or the IRA worksheet (its
 * nondeductible part, known only in the runner's second pass). So basis is
 * applied only when the owner made no traditional contribution and no other
 * contribution on the return can be nondeductible. */
function attachIraBasis(ctx: MapContext, items: RItem[], who: Who, owner: Owner, basis: number, yearEnd: number, contribs: Contributions[]) {
  const r = ctx.r;
  const basisInt = Math.round(basis);
  const eligible = items.filter((it) => it.owner === owner && it.ira && !it.roth && it.form.data.rollover_code === undefined);
  const own = contribs.find((c) => c.owner === owner)?.traditional ?? 0;
  if (eligible.some((it) => it.conversion) && (basisInt > 0 || own > 0)) {
    r.notComparable(["line4b", "line11"], `${who}: Roth conversion with IRA basis or a ${ctx.year} traditional contribution; the nontaxable part (Form 8606 lines 11/17) is not computed, box 2a is taxed as reported`);
  }
  if (basisInt <= 0) return;
  if (eligible.length === 0) {
    r.warnings.push(`${who}: Form 8606 basis ${basis} (year-end value ${yearEnd}) not sent; no traditional IRA distributions or conversions for this person, so it does not change the 1040`);
    return;
  }
  const covered = coveredByPlan(ctx);
  const otherNondeductible = contribs.some((c) => c.owner !== owner && c.traditional > 0 && (covered.T || covered.S));
  let why: string | undefined;
  if (eligible.length > 1) why = `${eligible.length} traditional IRA distributions (OpenTax takes basis on one 1099-R per owner)`;
  else if (own > 0) why = `a ${ctx.year} traditional IRA contribution whose nondeductible part is only known in the second pass`;
  else if (otherNondeductible) why = "the other spouse's IRA contribution may be nondeductible (OpenTax's Form 8606 holds one owner's activity)";
  else if (items.some((it) => it !== eligible[0] && (it.ira || it.roth) && !["T", "Q"].includes(String(it.form.data.box7_distribution_code)) && it.form.data.rollover_code !== "G")) {
    why = "another taxable IRA distribution on the return (OpenTax's 1099-R and Form 8606 both send line 4b and collide)";
  } else if (eligible[0].form.data.qcd_full || eligible[0].form.data.qcd_partial_amount) why = "a QCD on the same distribution (OpenTax's Part I route excludes QCDs)";
  else if (items.some((it) => it.owner !== owner && it.form.data.prior_ira_basis !== undefined)) {
    why = "the other spouse's basis is already on Form 8606 (OpenTax's Form 8606 holds one owner's activity)";
  }
  if (why) {
    r.notComparable(["line4b", "line11"], `${who}: IRA basis ${basis} not applied: ${why}; box 2a is taxed as reported`);
    return;
  }
  const d = eligible[0].form.data;
  d.prior_ira_basis = basisInt;
  d.year_end_ira_value = Math.round(yearEnd);
  d.form8606_distribution_evidence = {
    prior_form8606: { tax_year: ctx.year - 1, source_document_reference: `april:${who}.retirement.form_8606`, owner_ssn: tin(owner), filed_line14_basis: basisInt },
    year_end_statement: {
      as_of: `${ctx.year}-12-31`,
      source_document_reference: `april:${who}.retirement.plan_contributions.year_end_trad_ira_amt`,
      owner_ssn: tin(owner),
      all_traditional_ira_balances_included_confirmed: true,
      total_fair_market_value: Math.round(yearEnd),
    },
    form1099r_source_document_reference: String(d.source_document_reference),
    no_current_nondeductible_contribution_confirmed: true,
    no_other_traditional_ira_distribution_or_conversion_confirmed: true,
    no_rollover_repayment_qcd_hsa_or_disaster_amount_confirmed: true,
  };
  r.assume(`${AREA}: Form 8606 Part I evidence (filed prior-year Form 8606 showing April's basis, a ${ctx.year} year-end statement for April's year-end value, no other IRA distribution) assumed`);
}

function attachRothBasis(ctx: MapContext, items: RItem[], who: Who, owner: Owner, amounts: { contributions: number; conversions: number; homebuyer: number }) {
  const r = ctx.r;
  const total = amounts.contributions + amounts.conversions + amounts.homebuyer;
  if (total <= 0) return;
  const codeJ = items.filter((it) => it.owner === owner && it.form.data.box7_distribution_code === "J" && it.form.data.box7_code2 === undefined);
  if (codeJ.length === 0) return; // basis only matters with a nonqualified Roth distribution
  if (codeJ.length > 1) {
    r.notComparable(["line4b", "line11"], `${who}: Roth basis with ${codeJ.length} code J distributions; OpenTax takes basis on one item, not applied`);
    return;
  }
  codeJ[0].form.data.roth_prior_contribution_basis = round2(total);
  if (amounts.conversions + amounts.homebuyer > 0) {
    r.assume(`${AREA}: Roth conversion basis and first-time-homebuyer amount added to roth_prior_contribution_basis (same taxable amount as Form 8606 lines 20 and 24)`);
  }
}

// ─── SSA-1099 ──────────────────────────────────────────────────────────────

function mapSsa(ctx: MapContext, who: Who, owner: Owner): OpenTaxForm[] {
  const r = ctx.r;
  const base = `profile.${who}.retirement.fssa1099_forms`;
  return Array.from({ length: r.arr(base) }, (_, i) => {
    const b = `${base}[${i}]`;
    return {
      node_type: "ssa1099",
      data: compact({
        payer_name: "Social Security Administration",
        recipient_tin: tin(owner),
        box3_gross_benefits: r.num(`${b}.ssa_benefits_paid`),
        box4_repaid: r.num(`${b}.benefits_repaid_to_ssa`),
        box5_net_benefits: r.num(`${b}.ssa_net_benefits`),
        box6_federal_withheld: r.num(`${b}.fit_withheld`),
      }),
    };
  });
}

// ─── 1099-INT / 1099-DIV / 1099-OID ───────────────────────────────────────

/** Foreign tax reported on a 1099, collected for the no-Form-1116 election. */
type ForeignTax = { owner: Owner; amount: number; payer: string; ref: string };

function mapF1099Ints(ctx: MapContext, foreign: ForeignTax[]): OpenTaxForm[] {
  const r = ctx.r;
  const base = `${FSD}.interest_income.f1099int_forms`;
  return Array.from({ length: r.arr(base) }, (_, i) => {
    const b = `${base}[${i}]`;
    const owner = ownerOf(ctx, b, `f1099int_forms[${i}]`);
    const iss = `${b}.input_form_addressing_info.issuer`;
    const payerTin = r.str(`${iss}.tin_tax_identification_number`);
    const payer = r.str(`${iss}.name`);
    const ref = `april:f1099int_forms[${i}]`;
    const box6 = r.num(`${b}.foreign_tax_paid_amount`);
    if (box6 > 0) foreign.push({ owner, amount: box6, payer: payer ?? "Interest payer", ref });
    const box11 = r.num(`${b}.bond_premium_amt`);
    if (box11 > 0) r.assume(`${AREA}: 1099-INT box 11 bond premium: §171 amortization election assumed (elect_bond_premium_amortization)`);
    if (r.num(`${b}.market_discount_amt`) > 0) r.assume(`${AREA}: 1099-INT box 10 market discount is included in interest as reported (§1278(b) current-inclusion election)`);
    return {
      node_type: "f1099int",
      data: compact({
        payer_name: payer,
        payer_tin: payerTin ? digits(payerTin) : undefined,
        recipient_tin: tin(owner),
        source_document_reference: ref,
        box1: r.num(`${b}.interest_income_amount`),
        box2: r.num(`${b}.early_withdrawal_penalty_amount`),
        box3: r.num(`${b}.interest_us_savings_bond_treasury_obligations_amount`),
        box4: r.num(`${b}.fit_withheld`),
        box5: r.num(`${b}.investment_expenses_amount`),
        // box 6 foreign tax is routed through the no-Form-1116 election (see foreignTaxForms)
        box7: r.str(`${b}.foreign_country_or_us_possession`),
        box8: r.num(`${b}.tax_exempt_interest_amount`),
        box9: r.num(`${b}.specified_private_activity_bond_interest_amount`),
        box10: r.num(`${b}.market_discount_amt`),
        box11,
        elect_bond_premium_amortization: box11 > 0 ? true : undefined,
        box12: r.num(`${b}.bond_premium_treasury_amt`),
        box13: r.num(`${b}.bond_premium_tax_exempt_amt`),
        box14: r.str(`${b}.tax_exempt_cusip`),
      }),
    };
  });
}

function mapF1099Divs(ctx: MapContext, foreign: ForeignTax[]): OpenTaxForm[] {
  const r = ctx.r;
  const base = `${FSD}.dividend_income.f1099div_forms`;
  return Array.from({ length: r.arr(base) }, (_, i) => {
    const b = `${base}[${i}]`;
    const owner = ownerOf(ctx, b, `f1099div_forms[${i}]`);
    const iss = `${b}.input_form_addressing_info.issuer`;
    const payerTin = r.str(`${iss}.tin_tax_identification_number`);
    const payer = r.str(`${iss}.name`);
    const ref = `april:f1099div_forms[${i}]`;
    const box7 = r.num(`${b}.foreign_tax_paid_amount`);
    if (box7 > 0) foreign.push({ owner, amount: box7, payer: payer ?? "Dividend payer", ref });
    const box1a = r.num(`${b}.ordinary_dividends_amount`);
    const box1b = r.num(`${b}.qualified_dividends_amount`);
    if (box1b > box1a) r.warnings.push(`f1099div_forms[${i}]: qualified dividends ${box1b} exceed ordinary dividends ${box1a}; sent as entered`);
    return {
      node_type: "f1099div",
      data: compact({
        payerName: payer,
        payerTin: payerTin ? digits(payerTin) : undefined,
        recipient_tin: tin(owner),
        source_document_reference: ref,
        isNominee: false,
        box11: false,
        box1a,
        box1b,
        box2a: r.num(`${b}.capital_gain_distributions_amount`),
        box3: r.num(`${b}.nondividend_distributions_amount`),
        box4: r.num(`${b}.fit_withheld`),
        box5: r.num(`${b}.section_199a_dividends_amount`),
        box6: r.num(`${b}.investment_expenses_amount`),
        // box 7 foreign tax is added by foreignTaxForms
        box8: r.str(`${b}.foreign_country_or_us_possession`),
        box9: r.num(`${b}.cash_liquidation_distributions_amount`),
        box10: r.num(`${b}.noncash_liquidation_distributions_amount`),
        box12: r.num(`${b}.exempt_interest_dividends_amount`),
        box13: r.num(`${b}.private_activity_bond_int_amt`),
      }),
    };
  });
}

function mapF1099Oids(ctx: MapContext): OpenTaxForm[] {
  const r = ctx.r;
  const base = `${FSD}.interest_income.f1099oid_forms`;
  return Array.from({ length: r.arr(base) }, (_, i) => {
    const b = `${base}[${i}]`;
    const owner = ownerOf(ctx, b, `f1099oid_forms[${i}]`);
    const iss = `${b}.input_form_addressing_info.issuer`;
    const payerTin = r.str(`${iss}.tin_tax_identification_number`);
    const box1 = r.num(`${b}.oid_amount`);
    const box6 = r.num(`${b}.acquisition_premium_amt`);
    const box11 = r.num(`${b}.tax_exempt_oid_amt`);
    let box6AppliesTo: string | undefined;
    if (box6 > 0) {
      box6AppliesTo = box1 <= 0 && box11 > 0 ? "tax_exempt_oid" : "taxable_oid";
      r.assume(`${AREA}: 1099-OID box 6 acquisition premium applies to taxable OID (tax-exempt OID only when box 1 is empty)`);
    }
    if (box11 > 0) r.assume(`${AREA}: 1099-OID box 11 tax-exempt OID has no private-activity-bond share (box11_pab_oid = 0)`);
    return {
      node_type: "f1099oid",
      data: compact({
        payer_name: r.str(`${iss}.name`),
        payer_tin: payerTin ? digits(payerTin) : undefined,
        recipient_tin: tin(owner),
        source_document_reference: `april:f1099oid_forms[${i}]`,
        box1_oid: box1,
        box2_other_interest: r.num(`${b}.other_periodic_interest`),
        box3_early_withdrawal_penalty: r.num(`${b}.early_withdrawal_penalty`),
        box4_federal_withheld: r.num(`${b}.fit_withheld`),
        box6_acquisition_premium: box6,
        box6_applies_to: box6AppliesTo,
        box7_description: r.str(`${b}.description`),
        box11_tax_exempt_oid: box11,
        box11_pab_oid: box11 > 0 ? 0 : undefined,
      }),
    };
  });
}

/** Foreign tax from 1099-INT box 6 and 1099-DIV box 7. Within the $300/$600
 * limit it is claimed without Form 1116 (OpenTax's 1099-DIV election). A
 * 1099-INT foreign tax rides on a synthetic zero-dividend 1099-DIV, which has
 * the same Schedule 3 line 1 effect. Over the limit, Form 1116 is needed and
 * April does not collect its facts. */
function foreignTaxForms(ctx: MapContext, foreign: ForeignTax[], divs: OpenTaxForm[]): OpenTaxForm[] {
  const r = ctx.r;
  if (foreign.length === 0) return [];
  const total = foreign.reduce((s, f) => s + f.amount, 0);
  const limit = ctx.general.filing_status === "mfj" ? FTC_ELECTION_LIMIT.mfj : FTC_ELECTION_LIMIT.other;
  if (total > limit) {
    r.notComparable(["schedule3_line1", "line20", "line22", "line24"], `foreign tax ${total} exceeds the $${limit} no-Form-1116 limit; Form 1116 facts (foreign-source income, country, holding period) are not collected, so the foreign tax is not sent`);
    return [];
  }
  r.assume(`${AREA}: foreign tax on 1099s claimed without Form 1116 (all passive, payee-statement income; holding period 61 days, enough for the 16-day foreign-tax and 45-day §199A tests)`);
  const extra: OpenTaxForm[] = [];
  for (const f of foreign) {
    const div = divs.find((d) => d.data.source_document_reference === f.ref);
    const election = { box7: f.amount, holdingPeriodDays: 61, foreign_tax_without_form1116: true };
    if (div) Object.assign(div.data, election);
    else {
      r.assume(`${AREA}: 1099-INT foreign tax rerouted through a zero-dividend 1099-DIV for the no-Form-1116 election (same Schedule 3 line 1)`);
      extra.push({ node_type: "f1099div", data: { payerName: f.payer, recipient_tin: tin(f.owner), source_document_reference: `${f.ref}:foreign-tax`, isNominee: false, box11: false, box1a: 0, ...election } });
    }
  }
  return extra;
}

// ─── 1099-B / 8949 / Schedule D ───────────────────────────────────────────

const ADJ_CODES = new Set("B C D E H L M N O P Q R S T W X Y Z".split(" "));

/** Form 8949 checkbox. April's catalog does not publish the option values, so
 * accept a bare letter, BOX_x, or a short/long + reported/not-reported/no-1099 phrase. */
function form8949Part(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const s = raw.toUpperCase().replace(/[^A-Z0-9]/g, "");
  const letter = s.match(/^(?:BOX|PART|CHECKBOX|FORM8949)?([A-L])$/);
  if (letter) return letter[1];
  const term = /SHORT|ST(?=[A-Z])/.test(s) && !/LONG/.test(s) ? "S" : /LONG/.test(s) ? "L" : undefined;
  if (!term) return undefined;
  const kind = /NO1099|NOT?RECEIVED|NOFORM|WITHOUT1099|NOTREPORTEDON1099|NO1099B/.test(s)
    ? "none"
    : /NOTREPORTED|NONCOVERED|UNREPORTED|BASISNOT/.test(s)
    ? "not_reported"
    : /REPORTED|COVERED/.test(s)
    ? "reported"
    : undefined;
  if (!kind) return undefined;
  const table = { S: { reported: "A", not_reported: "B", none: "C" }, L: { reported: "D", not_reported: "E", none: "F" } } as const;
  return table[term][kind];
}

function mapCapitalGains(ctx: MapContext): OpenTaxForm[] {
  const r = ctx.r;
  const forms: OpenTaxForm[] = [];
  const base = `${FSD}.capital_gain_loss.capital_gain_loss_items.investment_gain_loss`;
  const n = r.arr(base);
  for (let i = 0; i < n; i++) {
    const b = `${base}[${i}].f1099b_info`;
    const label = `investment_gain_loss[${i}]`;
    const owner = ownerOf(ctx, b, label);
    const rawPart = r.str(`${b}.applicable_checkbox_on_form_8949`);
    const part = form8949Part(rawPart);
    if (!part) r.errors.push(`${b}.applicable_checkbox_on_form_8949: unrecognized Form 8949 checkbox ${JSON.stringify(rawPart)}`);
    const various = r.str(`${b}.purchase_date_or_various`);
    if (various && !["VARIOUS", "PURCHASE_DATE"].includes(various.toUpperCase())) {
      r.errors.push(`${b}.purchase_date_or_various: unrecognized value ${JSON.stringify(various)}`);
    }
    const dateAcquired = various?.toUpperCase() === "VARIOUS" ? "VARIOUS" : r.str(`${b}.date_acquired`) ?? "VARIOUS";
    if (various?.toUpperCase() === "VARIOUS") r.take(`${b}.date_acquired`);
    if (r.bool(`${b}.is_rsu_espp`)) {
      r.warnings.push(`${label}: employee stock (RSU/ESPP) sale; sent with the basis April holds (any ordinary-income basis adjustment must already be in adjustments)`);
    }
    const proceeds = r.num(`${b}.proceeds`);
    const basis = r.num(`${b}.cost_or_other_basis`);
    const wash = r.num(`${b}.wash_sale_loss_disallowed`);

    // Adjustments: codes concatenated, amounts summed (Form 8949 columns f/g).
    let codes = "";
    let amount = 0;
    const na = r.arr(`${b}.adjustments`);
    for (let k = 0; k < na; k++) {
      const a = `${b}.adjustments[${k}]`;
      const rawCode = r.str(`${a}.code`);
      const amt = r.num(`${a}.amt`);
      const code = rawCode?.toUpperCase().replace(/^(CODE|ADJUSTMENT)[_\s-]*/, "").trim();
      if (!code || !ADJ_CODES.has(code)) {
        r.errors.push(`${a}.code: unrecognized Form 8949 adjustment code ${JSON.stringify(rawCode)}`);
        continue;
      }
      if (!codes.includes(code)) codes += code;
      amount += amt;
    }
    const adjusted = r.take(`${b}.adjusted_cost_basis`);
    if (typeof adjusted === "number" && adjusted !== basis) {
      if (codes.includes("B")) {
        r.warnings.push(`${label}: adjusted_cost_basis ${adjusted} and a code B adjustment both present; the adjustment entries are used`);
      } else {
        // Basis shown on the 1099-B is incorrect: code B, column (g) = reported − correct basis.
        codes += "B";
        amount += round2(basis - adjusted);
      }
    }
    const hasW = codes.includes("W");
    if (hasW && wash > 0 && Math.abs(wash) !== Math.abs(amount)) {
      r.warnings.push(`${label}: wash sale ${wash} and a code W adjustment both present; adjustments entries are used`);
    }
    const codesSorted = codes.split("").sort().join("");
    const common = {
      recipient_ssn: tin(owner),
      source_document_reference: `april:${label}`,
      description: r.str(`${b}.description_of_property`) ?? "Investment sale",
      date_acquired: dateAcquired,
      date_sold: r.str(`${b}.date_sold_or_disposed`) ?? "",
      proceeds,
      cost_basis: basis,
    };
    if (part && ["A", "B", "D", "E"].includes(part)) {
      forms.push({
        node_type: "f1099b",
        data: compact({
          ...common,
          part,
          adjustment_codes: codesSorted || undefined,
          adjustment_amount: codesSorted ? round2(amount) : undefined,
          box1g_wash_sale_loss_disallowed: hasW ? undefined : wash,
        }),
      });
    } else if (part) {
      const allCodes = !hasW && wash > 0 ? (codesSorted + "W").split("").sort().join("") : codesSorted;
      const allAmount = !hasW && wash > 0 ? amount + wash : amount;
      forms.push({
        node_type: "f8949",
        data: compact({
          ...common,
          part,
          adjustment_codes: allCodes || undefined,
          adjustment_amount: allCodes ? round2(allAmount) : undefined,
        }),
      });
    }
  }
  return forms;
}

/** 2025 Schedule D instructions, Capital Loss Carryover Worksheet, from
 * April's prior-year inputs (signed: losses negative). */
export function capitalLossCarryover(py: { taxableIncome: number; allowableLoss: number; st: number; lt: number }) {
  const l1 = py.taxableIncome;
  const l2 = Math.abs(py.allowableLoss);
  const l3 = Math.max(0, l1 + l2);
  const l4 = Math.min(l2, l3);
  let st = 0;
  let lt = 0;
  const l5 = py.st < 0 ? -py.st : 0;
  if (l5 > 0) {
    const l6 = py.lt > 0 ? py.lt : 0;
    const l7 = l4 + l6;
    st = Math.max(0, l5 - l7);
  }
  const l9 = py.lt < 0 ? -py.lt : 0;
  if (l9 > 0) {
    const l10 = py.st > 0 ? py.st : 0;
    const l11 = Math.max(0, l4 - l5);
    const l12 = l10 + l11;
    lt = Math.max(0, l9 - l12);
  }
  return { st: round2(st), lt: round2(lt) };
}

function mapCarryover(ctx: MapContext): OpenTaxForm[] {
  const r = ctx.r;
  const p = "profile.primary.capital_gain_loss.carryover.prior_year";
  const py = {
    taxableIncome: r.num(`${p}.taxable_income`),
    allowableLoss: r.num(`${p}.allowable_capital_loss`),
    st: r.num(`${p}.short_term_capital_gain_loss`),
    lt: r.num(`${p}.long_term_capital_gain_loss`),
  };
  if (py.st >= 0 && py.lt >= 0) return [];
  const { st, lt } = capitalLossCarryover(py);
  if (st <= 0 && lt <= 0) return [];
  return [{ node_type: "schedule_d", data: compact({ line_6_carryover: st || undefined, line_14_carryover: lt || undefined }) }];
}

// ─── Form 4952 investment interest ────────────────────────────────────────

function mapForm4952(ctx: MapContext): OpenTaxForm[] {
  const r = ctx.r;
  for (const [who] of ctx.people) r.take(`profile.${who}.capital_gain_loss.investment_exp.is_investment_interest_expenses`);
  const p = "profile.primary.capital_gain_loss.investment_exp";
  const interest = r.num(`${p}.investment_interest_expense_amt`);
  const prior = r.num(`${p}.disallowed_prior_year_interest_expense_amt`);
  const gross = r.num(`${p}.gross_income_prop_held_for_investment_amt`);
  const qd = r.num(`${p}.qual_dividends_in_gross_income_amt`);
  const netGain = r.num(`${p}.net_gain_from_disposition_amt`);
  const netCapGain = r.num(`${p}.net_capital_gain_from_disposition_amt`);
  const election = r.num(`${p}.net_gains_to_include_in_income_amt`);
  const expenses = r.num(`${p}.other_investment_expenses_amt`);
  if (interest + prior <= 0) {
    if (gross || qd || netGain || netCapGain || election || expenses) {
      r.warnings.push("Form 4952 income/expense entries without investment interest expense; nothing to deduct, not sent");
    }
    return [];
  }
  if (qd > gross) r.errors.push(`${p}: qualified dividends ${qd} exceed gross investment income ${gross} (Form 4952 line 4b > 4a)`);
  if (prior > 0) {
    r.assume(`${AREA}: Form 4952 prior-year disallowed interest added to line 1 instead of line 2 (line 3 is the same; OpenTax requires the filed 2024 Form 4952 and acceptance files for line 2)`);
  }
  r.assume(`${AREA}: Form 4952: April's line 4/5 totals sent as manual amounts (1099s are not also flagged as investment property), K-1 amounts excluded, AMT figures equal regular`);
  return [{
    node_type: "form4952",
    data: compact({
      investment_interest_expense: round2(interest + prior),
      investment_interest_expense_excludes_sourced_k1: true,
      other_investment_property_gross_income: gross,
      other_investment_property_qualified_dividends: qd,
      other_investment_property_net_disposition_gain: netGain,
      other_investment_property_net_capital_gain: netCapGain,
      investment_income_election: election,
      investment_expenses: expenses,
      investment_expenses_exclude_sourced_k1: expenses > 0 ? true : undefined,
      amt_refigure: {
        prior_year_disallowed_interest: 0,
        interest_on_private_activity_bonds: 0,
        other_gross_income_adjustment: 0,
        qualified_dividends_adjustment: 0,
        net_disposition_gain_adjustment: 0,
        net_capital_gain_adjustment: 0,
        investment_expenses_adjustment: 0,
      },
    }),
  }];
}

// ─── Schedule B Part III ──────────────────────────────────────────────────

/** Country names → TY2025 IRS (MeF) country codes. Not ISO: Germany is GM. */
const IRS_COUNTRY: Record<string, string> = {
  AUSTRALIA: "AS", AUSTRIA: "AU", BAHAMAS: "BF", BELGIUM: "BE", BERMUDA: "BD", BRAZIL: "BR", CANADA: "CA",
  CAYMANISLANDS: "CJ", CHILE: "CI", CHINA: "CH", COLOMBIA: "CO", DENMARK: "DA", DOMINICANREPUBLIC: "DR",
  FRANCE: "FR", GERMANY: "GM", GREECE: "GR", HONGKONG: "HK", INDIA: "IN", INDONESIA: "ID", IRELAND: "EI",
  ISRAEL: "IS", ITALY: "IT", JAPAN: "JA", KOREA: "KS", SOUTHKOREA: "KS", LUXEMBOURG: "LU", MEXICO: "MX",
  NETHERLANDS: "NL", NEWZEALAND: "NZ", NIGERIA: "NI", NORWAY: "NO", PAKISTAN: "PK", PHILIPPINES: "RP",
  POLAND: "PL", PORTUGAL: "PO", SINGAPORE: "SN", SOUTHAFRICA: "SF", SPAIN: "SP", SWEDEN: "SW",
  SWITZERLAND: "SZ", TAIWAN: "TW", THAILAND: "TH", TURKEY: "TU", TURKIYE: "TU", UKRAINE: "UP",
  UNITEDARABEMIRATES: "AE", UNITEDKINGDOM: "UK", UK: "UK", GREATBRITAIN: "UK", VIETNAM: "VM", ARGENTINA: "AR",
  PERU: "PE", PANAMA: "PM", COSTARICA: "CS", EGYPT: "EG", FINLAND: "FI", CZECHREPUBLIC: "EZ", HUNGARY: "HU",
};

function countryCode(raw: string): string | undefined {
  const key = raw.toUpperCase().replace(/[^A-Z]/g, "").replace(/^THE/, "");
  return IRS_COUNTRY[key] ?? (isTy2025IrsCountryCode(raw.toUpperCase()) ? raw.toUpperCase() : undefined);
}

function mapScheduleBPartIII(ctx: MapContext): OpenTaxForm[] {
  const r = ctx.r;
  const answers = ctx.people.map(([who]) => r.take(`profile.${who}.capital_gain_loss.schedule_b.is_foreign_accounts`));
  if (!answers.some((a) => typeof a === "boolean")) return [];
  const foreign = answers.some((a) => a === true);
  r.assume("Schedule B: no foreign trust (April does not ask)");
  const p = "profile.primary.capital_gain_loss.schedule_b";
  const fincen = r.bool(`${p}.is_fin_cen_filing_required`);
  const countries = Array.from({ length: r.arr(`${p}.countries`) }, (_, k) => {
    const path = `${p}.countries[${k}].name`;
    const name = r.str(path);
    if (!name) return undefined;
    const irs_code = countryCode(name);
    if (!irs_code) {
      r.errors.push(`${path}: no IRS country code for ${JSON.stringify(name)}`);
      return undefined;
    }
    return { name: name.slice(0, 90), irs_code };
  }).filter((c): c is { name: string; irs_code: string } => !!c);
  if (countries.length && !fincen) r.warnings.push("Schedule B: foreign countries listed but FBAR answer is No; countries not sent (OpenTax lists them only with an FBAR)");
  if (fincen && !foreign) r.warnings.push("Schedule B: FBAR required but foreign-accounts answer is No; sent as entered");
  if (foreign && fincen && countries.length === 0) {
    r.errors.push("Schedule B: FBAR required but no foreign country listed");
  }
  return [{
    node_type: "schedule_b_part_iii",
    data: compact({
      foreign_accounts_question: foreign,
      fincen_form114_required: foreign || fincen ? fincen : undefined,
      foreign_countries: fincen && countries.length ? countries : undefined,
      foreign_trust_question: false,
    }),
  }];
}

// ─── IRA / Roth contributions, Form 5329, SEP ─────────────────────────────

type Contributions = { who: Who; owner: Owner; traditional: number; roth: number };

function coveredByPlan(ctx: MapContext): Record<Owner, boolean> {
  const covered: Record<Owner, boolean> = { T: false, S: false };
  for (const w of ctx.forms.filter((f) => f.node_type === "w2")) {
    if (w.data.box13_retirement_plan === true) covered[w.data.employee_ssn === SYNTHETIC_SSN.S ? "S" : "T"] = true;
  }
  return covered;
}

function planIra(ctx: MapContext, items: RItem[], contribs: Contributions[]): IraPlan | null {
  const r = ctx.r;
  const covered = coveredByPlan(ctx);
  const iraDistOwners = new Set<Owner>(items.filter((it) => it.ira && !it.roth).map((it) => it.owner));
  const contributors = contribs.filter((c) => c.traditional > 0);
  if (contributors.length === 0) return null;
  if (contributors.length > 1) {
    const s = contributors[1];
    r.notComparable(
      ["schedule1_line20", "line10", "line11", "line15", "schedule3_line4"],
      `both spouses contributed to a traditional IRA; OpenTax's IRA worksheet is one per return, so only the primary's ${contributors[0].traditional} is sent and the spouse's ${s.traditional} is not deducted`,
    );
  }
  const { owner, traditional: amount } = contributors[0];
  const other: Owner = owner === "T" ? "S" : "T";
  if (owner === "S") r.assume("Spouse IRA contribution routed via form8606_filing_details (asserts prior Form 8606 documents basis)");
  return {
    owner,
    contribution: amount,
    age_50_or_older: (ctx.ages[owner] ?? 0) >= 50,
    active_participant: covered[owner],
    spouse_active_participant: covered[other],
    filing_status: String(ctx.general.filing_status ?? ""),
    no_ira_distributions: !iraDistOwners.has(owner),
  };
}

/** Form 5329 Parts III and IV (lines 16 and 24) from April's prior-year
 * excess, withdrawals, and this year's contributions. */
function form5329Entry(ctx: MapContext, items: RItem[], c: Contributions) {
  const r = ctx.r;
  const pc = `profile.${c.who}.retirement.plan_contributions`;
  r.take(`${pc}.is_trad_py_excess_contributions`);
  r.take(`${pc}.is_roth_py_excess_contributions`);
  const tradPy = r.num(`${pc}.trad_py_excess_contributions_amt`);
  const tradOut = r.num(`${pc}.trad_excess_withdrawn_amt`);
  const rothPy = r.num(`${pc}.roth_py_excess_contributions_amt`);
  const rothOut = r.num(`${pc}.roth_excess_withdrawn_amt`);
  const tradValue = r.num(`${pc}.year_end_trad_ira_amt`);
  const rothValue = r.num(`${pc}.year_end_roth_ira_amt`);
  const limit = (ctx.ages[c.owner] ?? 0) >= 50 ? IRA_LIMIT_50 : IRA_LIMIT;

  // Part III, traditional IRAs.
  const room = Math.max(0, limit - c.traditional - c.roth);
  const taxableIraDist = items
    .filter((it) => it.owner === c.owner && it.ira && !it.roth && it.form.data.rollover_code === undefined)
    .reduce((s, it) => s + Number(it.form.data.box2a_taxable_amount ?? 0), 0);
  const l14 = Math.max(0, tradPy - (room + taxableIraDist + tradOut));
  const l15 = Math.max(0, c.traditional - limit);
  const excessTrad = round2(l14 + l15);
  // Part IV, Roth IRAs (contribution limit not reduced for MAGI: assumed eligible).
  const rothRoom = Math.max(0, limit - c.traditional - c.roth);
  const l22 = Math.max(0, rothPy - (rothRoom + rothOut));
  const l23 = Math.max(0, c.roth - Math.max(0, limit - c.traditional));
  const excessRoth = round2(l22 + l23);
  if (excessTrad <= 0 && excessRoth <= 0) return undefined;
  r.assume(`${AREA}: Form 5329 lines 16/24 derived from April's prior-year excess, withdrawals and ${ctx.year} contributions (compensation ≥ limit, Roth contribution not limited by MAGI, withdrawals count on lines 12/20)`);
  return compact({
    owner: c.owner,
    excess_traditional_ira: excessTrad || undefined,
    traditional_ira_value: excessTrad ? tradValue : undefined,
    excess_roth_ira: excessRoth || undefined,
    roth_ira_value: excessRoth ? rothValue : undefined,
  });
}

function mapSep(ctx: MapContext, who: Who): OpenTaxForm[] {
  const amount = ctx.r.num(`profile.${who}.retirement.sep_simple_qualified_plan_deductible_amount`);
  if (amount <= 0) return [];
  ctx.r.assume(`${AREA}: SEP/SIMPLE deductible amount sent as a SEP-IRA contribution (April collects one deductible amount, no plan type)`);
  return [{ node_type: "sep_retirement", data: { plan_type: "SEP", sep_contribution: amount } }];
}

// ─── ignore rules ──────────────────────────────────────────────────────────

const MY_1099S = `${FSD}.{dividend_income.f1099div_forms[],interest_income.f1099int_forms[],interest_income.f1099oid_forms[],retirement.f1099r_forms[]}`;
export const IGNORE: IgnoreRule[] = [
  { pattern: `${MY_1099S}.uploaded_document`, reason: "uploaded-document metadata" },
  { pattern: `${MY_1099S}.uploaded_document.**`, reason: "uploaded-document metadata" },
  { pattern: `${MY_1099S}.localities.state_*.**`, reason: "state-only adjustments" },
  { pattern: `${FSD}.retirement.f1099r_forms[].localities.all_states.pension_type`, reason: "state pension type" },
  { pattern: "profile.primary.capital_gain_loss.capital_gain_loss_items.pdf_1099b_attachments[].**", reason: "uploaded 1099-B PDFs" },
  { pattern: "profile.primary.capital_gain_loss.capital_gain_loss_items.localities.**", reason: "state carryover" },
  { pattern: "profile.primary.capital_gain_loss.localities.**", reason: "state carryover" },
  { pattern: "profile.{primary,spouse}.interest_income.localities.**", reason: "state interest adjustments" },
  { pattern: "profile.{primary,spouse}.retirement.localities.**", reason: "state retirement adjustments" },
  { pattern: "profile.{primary,spouse}.retirement.fssa1099_forms[].localities.**", reason: "state SSA type" },
];

// ─── area mapper ───────────────────────────────────────────────────────────

export const investmentsRetirement: AreaMapper = {
  name: AREA,
  ignore: IGNORE,
  map(ctx): OpenTaxForm[] {
    const r = ctx.r;
    const items = mapF1099Rs(ctx);

    // Contributions and per-person 8606 facts.
    const contribs: Contributions[] = [];
    const bases: Array<{ who: Who; owner: Owner; basis: number; yearEnd: number }> = [];
    for (const [who, owner] of ctx.people) {
      const pc = `profile.${who}.retirement.plan_contributions`;
      const f = `profile.${who}.retirement.form_8606`;
      const traditional = r.num(`${pc}.traditional_ira_amount`);
      const roth = r.num(`${pc}.roth_ira_amount`);
      contribs.push({ who, owner, traditional, roth });
      if (roth > 0) {
        r.notComparable(["schedule3_line4", "line20"], `${who}: Roth IRA contribution ${roth} has no OpenTax input (Form 8880 saver's credit counts it)`);
      }
      r.take(`${f}.is_prior_nondeductible_contribution`);
      const basis = r.num(`${f}.traditional_iras_basis_amt`);
      const yearEnd = r.peek(`${pc}.year_end_trad_ira_amt`);
      const nextYear = r.num(`${f}.ctyplus1_contribution_amt`);
      if (nextYear) {
        r.warnings.push(`${who}: ctyplus1_contribution_amt ${nextYear} (contribution made in the next year for this tax year) — assumed already included in traditional_ira_amount ${traditional}`);
      }
      bases.push({ who, owner, basis, yearEnd: Number(yearEnd ?? 0) });
      attachRothBasis(ctx, items, who, owner, {
        contributions: r.num(`${f}.basis_roth_ira_contributions_amt`),
        conversions: r.num(`${f}.basis_conversions_rollovers_amt`) + r.num(`${pc}.py_conversions_nontaxable_amt`),
        homebuyer: r.num(`${f}.fthb_expenses_amt`),
      });
    }
    for (const b of bases) attachIraBasis(ctx, items, b.who, b.owner, b.basis, b.yearEnd, contribs);

    const foreign: ForeignTax[] = [];
    const divs = mapF1099Divs(ctx, foreign);
    const ints = mapF1099Ints(ctx, foreign);
    const forms: OpenTaxForm[] = [
      ...items.map((it) => it.form),
      ...ctx.people.flatMap(([who, owner]) => mapSsa(ctx, who, owner)),
      ...ints,
      ...divs,
      ...foreignTaxForms(ctx, foreign, divs),
      ...mapF1099Oids(ctx),
      ...mapCapitalGains(ctx),
      ...mapCarryover(ctx),
      ...mapForm4952(ctx),
      ...mapScheduleBPartIII(ctx),
      ...ctx.people.flatMap(([who]) => mapSep(ctx, who)),
    ];
    const owner_entries = contribs.map((c) => form5329Entry(ctx, items, c)).filter((e) => e !== undefined);
    if (owner_entries.length) forms.push({ node_type: "form5329", data: { owner_entries } });

    ctx.ira = planIra(ctx, items, contribs);
    return forms;
  },
};
