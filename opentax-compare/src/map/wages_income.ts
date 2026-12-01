// Wages & other income: W-2 (incl. box 12, Schedule 1-A tips/overtime,
// Form 4137 unreported tips), standalone 1099-MISC/1099-NEC, 1099-G, W-2G,
// alimony received/paid, other income (jury duty, hobby, prizes, gambling,
// ESPP, digital assets, Medicaid waiver), 1099-C, gambling losses.
//
// Docs: docs/assumptions/wages_income.md

import type { IgnoreRule } from "../ignore-list.ts";
import type { Json } from "../paths.ts";
import { type AreaMapper, compact, digits, type MapContext, type OpenTaxForm, type Owner, ownerOf, type Reader, stateBoxes, SYNTHETIC_SSN, type Who } from "./core.ts";

const A = "wages_income";
/** Placeholder payer TIN for synthetic forms (no real payer) and payers April did not record. */
const PLACEHOLDER_TIN = "000000000";
/** Treasury Tipped Occupation Code assumed for Schedule 1-A qualified tips (101-110: beverage & food service). */
const ASSUMED_TIP_OCCUPATION = "101";

const BOX12_CODES = new Set([
  "A", "AA", "B", "BB", "C", "D", "DD", "E", "EE", "F", "FF", "G", "GG", "H", "HH",
  "J", "K", "L", "M", "N", "P", "Q", "R", "S", "T", "V", "W", "Y", "Z",
]);

const ownerOfWho = (who: Who): Owner => (who === "primary" ? "T" : "S");
const round2 = (n: number) => Math.round(n * 100) / 100;

/** Payer TIN as 9 digits; a missing/invalid TIN gets the placeholder (assumed, warned). */
function payerTin(r: Reader, path: string, label: string): string {
  const raw = r.str(path);
  const d = raw ? digits(raw) : "";
  if (d.length === 9) return d;
  r.warnings.push(`${label}: payer TIN ${raw === undefined ? "missing" : JSON.stringify(raw)}; placeholder ${PLACEHOLDER_TIN} sent`);
  r.assume(`${A}: payer TIN missing or invalid on an April 1099/W-2G; placeholder 000000000 sent (OpenTax requires one for positive amounts)`);
  return PLACEHOLDER_TIN;
}

/** Whole dollars for OpenTax fields that require integers; warns when cents are dropped. */
function wholeDollars(r: Reader, amount: number, label: string): number {
  const w = Math.round(amount);
  if (w !== amount) r.warnings.push(`${label}: ${amount} rounded to ${w} (OpenTax requires whole dollars)`);
  return w;
}

// ─── W-2 ────────────────────────────────────────────────────────────────────

function box12Code(r: Reader, raw: Json | undefined, label: string): string | undefined {
  if (raw === null || raw === undefined || raw === "") {
    r.errors.push(`${label}: box 12 entry has no code`);
    return undefined;
  }
  const code = String(raw).toUpperCase().replace(/[^A-Z]/g, "").replace(/^(BOX12)?(CODE)?/, "");
  if (code === "TP" || code === "TT") {
    r.errors.push(`${label}: box 12 code ${code} first appears on the 2026 W-2; invalid on a 2025 W-2`);
    return undefined;
  }
  if (!BOX12_CODES.has(code)) {
    r.errors.push(`${label}: unrecognized box 12 code ${JSON.stringify(raw)}`);
    return undefined;
  }
  return code;
}

type TipJob = { owner: Owner; name: string; ein: string; unreported: number };

function mapW2s(ctx: MapContext, tipJobs: TipJob[], s1aNeeded: { value: boolean }): OpenTaxForm[] {
  const r = ctx.r;
  const forms: OpenTaxForm[] = [];
  const n = r.arr("profile.form_staging_data.jobs");
  for (let i = 0; i < n; i++) {
    const b = `profile.form_staging_data.jobs[${i}].w2_info`;
    const label = `jobs[${i}] W-2`;
    const owner = ownerOf(ctx, b, label);
    const iss = `${b}.input_form_addressing_info.issuer`;
    const ein = r.str(`${iss}.tin_tax_identification_number`);
    const einDigits = ein ? digits(ein) : undefined;
    const employerName = r.str(`${iss}.name`);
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
    }).filter((e) => e.amount) as Array<Record<string, unknown>>;

    const nq = r.num(`${b}.nonqualified_plans`);
    for (const e of box14_entries) {
      if (nq && e.amount === nq && e.is_state_sdi_pfml) {
        r.warnings.push(`${label}: box 11 nonqualified plans (${nq}) equals box 14 "${e.description}"; likely mis-keyed SDI. Sent as entered.`);
      }
    }

    const fit = r.take(`${b}.fit_withheld`);
    if (fit === null) r.warnings.push(`${label}: fit_withheld is null; sent as 0`);

    // Box 12.
    const nb12 = r.arr(`${b}.box12_info`);
    const box12_entries: Array<{ code: string; amount: number }> = [];
    for (let k = 0; k < nb12; k++) {
      const e = `${b}.box12_info[${k}]`;
      const code = box12Code(r, r.take(`${e}.code`), `${label} box12_info[${k}]`);
      const amount = r.num(`${e}.amount`);
      if (code && amount) box12_entries.push({ code, amount });
    }
    if (box12_entries.length > 4) r.warnings.push(`${label}: ${box12_entries.length} box 12 entries (a W-2 prints at most 4); all sent`);

    // Schedule 1-A qualified tips (part of boxes 7/8, included in box 1).
    let qualified_tips_box14_review: Record<string, unknown> | undefined;
    const qTipsRaw = r.num(`${b}.qualified_tips_amt`);
    if (qTipsRaw > 0) {
      const qTips = wholeDollars(r, qTipsRaw, `${label} qualified_tips_amt`);
      if (statutory || !einDigits || !employerName || qTips <= 0) {
        r.notComparable(["schedule1a_tips", "line13b_schedule1a", "line15_taxable_income"],
          `${A}: W-2 qualified tips on a statutory-employee W-2 or a W-2 without employer EIN/name cannot be claimed in OpenTax`);
      } else {
        const description = "Qualified tips (April)";
        box14_entries.push({ description, amount: qTips, is_state_sdi_pfml: false });
        qualified_tips_box14_review = {
          box14_description: description,
          occupation_code: ASSUMED_TIP_OCCUPATION,
          occupation_review_reference: `april:${b}.qualified_tips_amt`,
          tips_included_in_box1: true,
          source_reference: `april:${label}`,
        };
        r.assume(`${A}: W-2 qualified tips — Treasury tipped occupation code ${ASSUMED_TIP_OCCUPATION} assumed and the amount sent as a box 14 "Qualified tips" entry (April collects only the amount)`);
        s1aNeeded.value = true;
      }
    }

    // Schedule 1-A qualified overtime (2025: employer statement route).
    let flsa_overtime_review: Record<string, unknown> | undefined;
    const otRaw = r.num(`${b}.qualified_overtime_amt`);
    if (otRaw > 0) {
      const ot = wholeDollars(r, otRaw, `${label} qualified_overtime_amt`);
      if (statutory || !einDigits || einDigits.length !== 9 || ot <= 0 || ctx.general.filing_status === "mfs") {
        r.notComparable(["schedule1a_overtime", "line13b_schedule1a", "line15_taxable_income"],
          `${A}: W-2 qualified overtime not claimable in OpenTax (MFS, statutory employee, or no employer EIN)`);
      } else {
        flsa_overtime_review = {
          covered_nonexempt_employee: true,
          premium_included_in_box1: true,
          source_reference: `april:${b}.qualified_overtime_amt`,
          employer_statement: {
            tax_year: 2025,
            employee_ssn: SYNTHETIC_SSN[owner],
            employer_ein: einDigits,
            qualified_overtime_premium: ot,
            statement_reference: `april:${label}`,
            furnished_to_employee: true,
          },
        };
        r.assume(`${A}: W-2 qualified overtime — April's amount is the FLSA premium (the "half" of time-and-a-half), the employee is FLSA non-exempt, and the employer furnished a 2025 statement`);
        s1aNeeded.value = true;
      }
    }

    // Form 4137: tips not reported to this employer.
    const unreported = r.num(`${b}.unreported_tips_amt`);
    if (employerName && einDigits?.length === 9) {
      tipJobs.push({ owner, name: employerName, ein: einDigits, unreported });
    } else if (unreported > 0) {
      r.notComparable(["line1c_unreported_tips", "schedule2_line5"], `${A}: unreported tips at a W-2 job without employer name/EIN cannot go on Form 4137 in OpenTax`);
    }

    const st = stateBoxes(r, b, label);
    const loc = r.arr(`${b}.locality_info`);
    if (loc > 1) r.errors.push(`${label}: ${loc} localities; only one is supported`);

    const schedule_c_business_reference = statutory ? ctx.linkStatutory(owner, wages, label) : undefined;

    forms.push({
      node_type: "w2",
      data: compact({
        employer_name: employerName,
        employer_ein: einDigits,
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
        box12_entries: box12_entries.length ? box12_entries : undefined,
        // Age at year end sets the catch-up deferral limit for box 12 codes.
        taxpayer_age: box12_entries.length ? ctx.ages[owner] : undefined,
        box13_statutory_employee: statutory,
        box13_retirement_plan: r.bool(`${b}.is_retirement_plan`),
        box13_third_party_sick: r.bool(`${b}.is_third_party_sick_pay`),
        box14_entries: box14_entries.length ? box14_entries : undefined,
        qualified_tips_box14_review,
        flsa_overtime_review,
        box15_state: st.state,
        box16_state_wages: st.amount,
        box17_state_withheld: st.withheld,
        schedule_c_business_reference,
      }),
    });
  }
  return forms;
}

/** Form 4137: per-job unreported tips plus each filer's yearly total of
 * under-$20-a-month tips, spread over months of < $20 at the filer's tip jobs. */
function mapForm4137(ctx: MapContext, tipJobs: TipJob[]): OpenTaxForm[] {
  const r = ctx.r;
  const out: Array<Record<string, unknown>> = [];
  for (const [who, owner] of ctx.people) {
    const below20 = r.num(`profile.${who}.jobs.non_fica_tips_amt`);
    const jobs = tipJobs.filter((j) => j.owner === owner);
    // One employer row per W-2 employer (OpenTax needs one row per employer).
    const employers: Array<{ name: string; ein: string; received: number }> = [];
    for (const j of jobs) {
      const e = employers.find((x) => x.name === j.name && x.ein === j.ein);
      if (e) e.received += j.unreported;
      else employers.push({ name: j.name, ein: j.ein, received: j.unreported });
    }
    const months: Array<Record<string, unknown>> = [];
    if (below20 > 0) {
      // Split into cents chunks of at most $19.99 across up to 12 months per employer.
      let cents = Math.round(below20 * 100);
      const capacity = employers.length * 12 * 1999;
      if (employers.length === 0 || cents > capacity) {
        r.notComparable(["line1c_unreported_tips", "line9_total_income", "line11_agi"],
          `${A}: ${who} under-$20/month tips (${below20}) cannot be placed on Form 4137 (no W-2 employer, or more than $19.99 × 12 months per employer)`);
        cents = 0;
      } else {
        r.assume(`${A}: under-$20/month tips — April's yearly total is spread evenly over months (< $20 each) at the filer's W-2 employers, filling the first employer first`);
      }
      let ei = 0;
      while (cents > 0) {
        const chunkMonths = Math.min(12, Math.ceil(cents / 1999));
        const employerCents = Math.min(cents, chunkMonths * 1999);
        const base = Math.floor(employerCents / chunkMonths);
        let extra = employerCents - base * chunkMonths;
        for (let m = 1; m <= chunkMonths; m++) {
          const c = base + (extra-- > 0 ? 1 : 0);
          months.push({ employer_index: ei + 1, month: m, tips_received: c / 100, tips_reported: 0 });
        }
        employers[ei].received = round2(employers[ei].received + employerCents / 100);
        cents -= employerCents;
        ei++;
      }
    }
    const used = employers.filter((e, idx) => e.received > 0 || months.some((m) => m.employer_index === idx + 1));
    if (used.length === 0) continue;
    // Keep employer indexes stable: below-$20 months reference the full list, so send it whole
    // when any month exists; otherwise only employers with tips.
    const rows = months.length ? employers : used;
    out.push({
      recipient: owner === "T" ? "taxpayer" : "spouse",
      employers: rows.map((e) => ({ name: e.name, ein: e.ein, tips_received: e.received, tips_reported: 0 })),
      below_20_tip_months: months.length ? months : undefined,
    });
  }
  if (!out.length) return [];
  r.assume(`${A}: Form 4137 — tips April records as unreported were reported to the employer as $0`);
  return [{
    node_type: "form4137",
    data: compact({
      taxpayer_ssn: SYNTHETIC_SSN.T,
      spouse_ssn: ctx.hasSpouse ? SYNTHETIC_SSN.S : undefined,
      forms: out.map((f) => compact(f)),
    }),
  }];
}

// ─── standalone 1099-MISC / 1099-NEC ───────────────────────────────────────

function mapF1099Misc(ctx: MapContext): OpenTaxForm[] {
  const r = ctx.r;
  const items: Array<Record<string, unknown>> = [];
  const base = "profile.form_staging_data.f1099misc_forms";
  for (let i = 0; i < r.arr(base); i++) {
    const b = `${base}[${i}]`;
    const label = `f1099misc_forms[${i}]`;
    const owner = ownerOf(ctx, b, label);
    const iss = `${b}.input_form_addressing_info.issuer`;
    const box3 = r.num(`${b}.manual_entry.amount`);
    const box8raw = r.num(`${b}.substitute_payments_in_lieu_of_div_int_amt`);
    const box15 = r.num(`${b}.nonqualified_deferred_comp_amt`);
    let box15Fields: Record<string, unknown> = {};
    if (box15 > 0) {
      if (box3 >= box15 && Number.isSafeInteger(box15)) {
        box15Fields = {
          box15_nqdc: box15,
          box15_409a_review: { included_in_box3: true, interest_amount: 0, interest_workpaper_reference: `april:${b}.nonqualified_deferred_comp_amt` },
        };
        r.assume(`${A}: 1099-MISC box 15 §409A income is already included in box 3 and the §409A premium interest is $0`);
      } else {
        r.notComparable(["schedule2_line17h", "line23_other_taxes", "line24_total_tax"],
          `${A}: 1099-MISC box 15 nonqualified deferred comp not included in box 3 (or not whole dollars); OpenTax cannot compute the §409A tax`);
      }
    }
    if (box3 > 0) r.assume(`${A}: 1099-MISC box 3 is nonbusiness other income (Schedule 1 line 8z); description "Other income (April 1099-MISC box 3)"`);
    const name = r.str(`${iss}.name`) ?? "";
    if (!name.trim()) r.errors.push(`${label}: payer name missing (OpenTax requires it)`);
    items.push(compact({
      payer_name: name.slice(0, 40),
      payer_tin: payerTin(r, `${iss}.tin_tax_identification_number`, label),
      recipient_tin: digits(SYNTHETIC_SSN[owner]),
      source_document_reference: `april:${label}`,
      box3_other_income: box3 || undefined,
      box3_other_income_routing: box3 > 0 ? "other_income" : undefined,
      box3_other_income_description: box3 > 0 ? "Other income (April 1099-MISC box 3)" : undefined,
      box4_federal_withheld: r.num(`${b}.fit_withheld`),
      box8_substitute_payments: box8raw ? wholeDollars(r, box8raw, `${label} box 8`) : undefined,
      box12_section_409a_deferrals: r.num(`${b}.section_409a_deferral_amt`),
      ...box15Fields,
    }));
  }
  return items.map((data) => ({ node_type: "f1099m", data }));
}

function mapF1099Nec(ctx: MapContext): OpenTaxForm[] {
  const r = ctx.r;
  const forms: OpenTaxForm[] = [];
  const base = "profile.form_staging_data.f1099nec_forms";
  for (let i = 0; i < r.arr(base); i++) {
    const b = `${base}[${i}]`;
    const label = `f1099nec_forms[${i}]`;
    const owner = ownerOf(ctx, b, label);
    const iss = `${b}.input_form_addressing_info.issuer`;
    const box1 = r.num(`${b}.nonemployee_compensation_amt`);
    const box3 = r.num(`${b}.excess_golden_parachute_pmt_amt`);
    if (box3 > box1) r.errors.push(`${label}: box 3 golden parachute (${box3}) exceeds box 1 (${box1})`);
    if (box1 > 0) {
      r.assume(`${A}: standalone 1099-NEC (not under an April Schedule C) is nonbusiness income on Schedule 1 line 8j, no SE tax — April files it under "other income", not a business`);
    }
    forms.push({
      node_type: "f1099nec",
      data: compact({
        payer_name: r.str(`${iss}.name`) ?? "",
        payer_tin: payerTin(r, `${iss}.tin_tax_identification_number`, label),
        recipient_ssn: SYNTHETIC_SSN[owner],
        source_document_reference: `april:${label}`,
        box1_nec: box1,
        box3_golden_parachute: box3,
        box4_federal_withheld: r.num(`${b}.fit_withheld`),
        for_routing: box1 > 0 ? "schedule_1_line_8j" : undefined,
        nonbusiness_activity_description: box1 > 0 ? "Nonemployee compensation (April 1099-NEC)" : undefined,
      }),
    });
  }
  return forms;
}

// ─── W-2G and gambling ─────────────────────────────────────────────────────

function mapW2Gs(ctx: MapContext): { forms: OpenTaxForm[]; winnings: number } {
  const r = ctx.r;
  const forms: OpenTaxForm[] = [];
  let winnings = 0;
  const base = "profile.form_staging_data.gambling_income.w2g_forms";
  for (let i = 0; i < r.arr(base); i++) {
    const b = `${base}[${i}]`;
    const label = `w2g_forms[${i}]`;
    const owner = ownerOf(ctx, b, label);
    const iss = `${b}.input_form_addressing_info.issuer`;
    const ad = `${iss}.address`;
    const addr = {
      line1: r.str(`${ad}.address_line_1`),
      city: r.str(`${ad}.city`),
      state: r.str(`${ad}.state`)?.toUpperCase(),
      zip: r.str(`${ad}.zip_code`),
    };
    const addrOk = addr.line1 && addr.city && addr.state?.length === 2 && addr.zip && /^\d{5}(?:-\d{4})?$/.test(addr.zip);
    if (!addrOk && Object.values(addr).some(Boolean)) r.warnings.push(`${label}: payer address incomplete or invalid; not sent (no tax effect)`);
    const box1 = r.num(`${b}.reportable_winnings`);
    winnings += box1;
    const tin = payerTin(r, `${iss}.tin_tax_identification_number`, label);
    const name = r.str(`${iss}.name`);
    if (!name && box1 > 0) r.errors.push(`${label}: payer name missing (OpenTax requires it for positive winnings)`);
    forms.push({
      node_type: "w2g",
      data: compact({
        calendar_year: ctx.year,
        payer_name: name,
        payer_ein: `${tin.slice(0, 2)}-${tin.slice(2)}`,
        payer_us_address: addrOk ? addr : undefined,
        box1_winnings: box1,
        box4_federal_withheld: r.num(`${b}.fit_withheld`),
        box9_winner_tin: SYNTHETIC_SSN[owner],
        source_document_reference: `april:${label}`,
      }),
    });
  }
  return { forms, winnings };
}

// ─── other income (per person) ─────────────────────────────────────────────

function syntheticMisc(owner: Owner, ref: string, payer: string, amount: number, routing: "other_income" | "prizes_awards", description?: string): OpenTaxForm {
  return {
    node_type: "f1099m",
    data: compact({
      payer_name: payer.slice(0, 40),
      payer_tin: PLACEHOLDER_TIN,
      recipient_tin: digits(SYNTHETIC_SSN[owner]),
      source_document_reference: ref,
      box3_other_income: amount,
      box3_other_income_routing: routing,
      box3_other_income_description: description,
    }),
  };
}

function mapOtherIncome(ctx: MapContext): { forms: OpenTaxForm[]; gamblingNoW2g: number } {
  const r = ctx.r;
  const forms: OpenTaxForm[] = [];
  let gamblingNoW2g = 0;
  for (const [who, owner] of ctx.people) {
    const oi = `profile.${who}.other_income`;

    const jury = r.num(`${oi}.jury_duty_pay.income`);
    if (jury > 0) {
      forms.push(syntheticMisc(owner, `april:${oi}.jury_duty_pay`, "Jury duty pay (April)", jury, "other_income", "Jury duty pay"));
      r.assume(`${A}: jury duty pay rerouted as a synthetic 1099-MISC box 3 other income (Schedule 1 line 8z instead of 8h; same total income)`);
    }

    const prize = r.num(`${oi}.prize_income.income`);
    if (prize > 0) {
      forms.push(syntheticMisc(owner, `april:${oi}.prize_income`, "Prizes and awards (April)", prize, "prizes_awards"));
      r.assume(`${A}: prizes & awards rerouted as a synthetic 1099-MISC box 3 prizes_awards (Schedule 1 line 8i)`);
    }

    const hobby = r.num(`${oi}.hobby_income.income`);
    if (hobby > 0) {
      forms.push({
        node_type: "f1099nec",
        data: {
          payer_name: "Hobby income (April)",
          payer_tin: PLACEHOLDER_TIN,
          recipient_ssn: SYNTHETIC_SSN[owner],
          source_document_reference: `april:${oi}.hobby_income`,
          box1_nec: hobby,
          for_routing: "schedule_1_line_8j",
          nonbusiness_activity_description: "Hobby income",
        },
      });
      r.assume(`${A}: hobby income rerouted as a synthetic 1099-NEC routed to Schedule 1 line 8j (nonbusiness activity, no SE tax)`);
    }

    const gambling = r.num(`${oi}.gambling_income.income`);
    if (gambling > 0) {
      gamblingNoW2g += gambling;
      forms.push({
        node_type: "w2g",
        data: {
          calendar_year: ctx.year,
          payer_name: "Gambling winnings without W-2G (April)",
          payer_ein: "00-0000000",
          box1_winnings: gambling,
          box9_winner_tin: SYNTHETIC_SSN[owner],
          source_document_reference: `april:${oi}.gambling_income`,
        },
      });
      r.assume(`${A}: gambling winnings without a W-2G rerouted as a synthetic W-2G (Schedule 1 line 8b)`);
    }

    for (const [field, what, line] of [
      ["espp_income_amt", "Stock option / ESPP income", "8z"],
      ["digital_assets_ordinary_income_amt", "Digital asset ordinary income", "8v"],
    ] as const) {
      const amt = r.num(`${oi}.${field}`);
      if (amt > 0) {
        forms.push(syntheticMisc(owner, `april:${oi}.${field}`, `${what} (April)`, amt, "other_income", what));
        r.assume(`${A}: ${what.toLowerCase()} rerouted as a synthetic 1099-MISC box 3 other income (Schedule 1 line 8z${line === "8z" ? "" : ` instead of ${line}`}; same total income)`);
      } else if (amt < 0) {
        r.notComparable(["schedule1_line8z", "line8_other_income", "line9_total_income", "line11_agi"],
          `${A}: negative ${what.toLowerCase()} (a loss) has no OpenTax input`);
      }
    }

    const medicaid = r.num(`${oi}.nontaxable_medical_caregiver_amt`);
    if (medicaid > 0) {
      r.notComparable(["line1d_medicaid_waiver", "line1z_total_wages", "schedule1_line8s", "line27_eitc", "line28_actc"],
        `${A}: nontaxable Medicaid waiver payments (line 1d / Schedule 1 line 8s and the EIC/ACTC earned-income election) have no OpenTax input`);
    }
  }
  return { forms, gamblingNoW2g };
}

// ─── 1099-G (per person) + prior-year state refund ─────────────────────────

function mapF1099G(ctx: MapContext): OpenTaxForm[] {
  const r = ctx.r;
  const forms: OpenTaxForm[] = [];
  for (const [who, owner] of ctx.people) {
    const base = `profile.${who}.government_payments.f1099g_forms`;
    for (let i = 0; i < r.arr(base); i++) {
      const b = `${base}[${i}]`;
      const label = `${who} f1099g_forms[${i}]`;
      const iss = `${b}.input_form_addressing_info.issuer`;
      const grantsRaw = r.num(`${b}.taxable_grants`);
      const grants = grantsRaw ? wholeDollars(r, grantsRaw, `${label} box 6`) : 0;
      if (grants > 0) r.assume(`${A}: 1099-G box 6 taxable grants are nonbusiness (Schedule 1 line 8z)`);
      forms.push({
        node_type: "f1099g",
        data: compact({
          payer_name: r.str(`${iss}.name`),
          payer_tin: payerTin(r, `${iss}.tin_tax_identification_number`, label),
          recipient_tin: digits(SYNTHETIC_SSN[owner]),
          source_document_reference: `april:${label}`,
          box_1_unemployment: r.num(`${b}.unemployment_compensation`),
          box_4_federal_withheld: r.num(`${b}.fit_withheld`),
          box_6_taxable_grants: grants || undefined,
          box_6_schedule1_nonbusiness_reviewed: grants > 0 ? true : undefined,
        }),
      });
    }
  }
  const refund = r.num("profile.primary.government_payments.prior_year_taxable_refund_amt");
  if (refund > 0) {
    r.assume(`${A}: prior-year state refund — April's taxable amount is sent as both the 1099-G box 2 refund and the verified taxable recovery (prior year itemized)`);
    forms.push({
      node_type: "f1099g",
      data: {
        payer_name: "State income tax refund (April)",
        recipient_tin: digits(SYNTHETIC_SSN.T),
        source_document_reference: "april:profile.primary.government_payments.prior_year_taxable_refund_amt",
        box_2_state_refund: refund,
        box_2_prior_year_itemized: true,
        box_2_taxable_recovery_verified_amount: refund,
        box_2_recovery_workpaper_reference: "april:prior_year_taxable_refund_amt",
      },
    });
  }
  return forms;
}

// ─── 1099-C (canceled debt, per person) ────────────────────────────────────

const DISCHARGE: Record<string, "bankruptcy" | "insolvency"> = {
  CHAPTER11: "bankruptcy", CHAPTER_11: "bankruptcy", BANKRUPTCY: "bankruptcy", TITLE11: "bankruptcy",
  INSOLVENT: "insolvency", INSOLVENCY: "insolvency",
};

function mapF1099C(ctx: MapContext): OpenTaxForm[] {
  const r = ctx.r;
  const items: Array<Record<string, unknown>> = [];
  let excludedTotal = 0;
  let excludedType: "bankruptcy" | "insolvency" | undefined;
  for (const [who] of ctx.people) {
    const b = `profile.${who}.other_income.cancellation_of_debt`;
    const amount = r.num(`${b}.income`);
    const raw = r.take(`${b}.discharge_type`);
    const list = (Array.isArray(raw) ? raw : raw === null || raw === undefined || raw === "" ? [] : [raw]) as Json[];
    const types = list.map((v) => {
      const t = DISCHARGE[String(v).toUpperCase().replace(/[^A-Z0-9_]/g, "")];
      if (!t) r.errors.push(`${b}.discharge_type: unrecognized value ${JSON.stringify(v)}`);
      return t;
    }).filter(Boolean);
    if (amount <= 0) continue;
    r.assume(`${A}: canceled debt has no 1099-C detail in April; creditor "April: canceled debt", no interest, property not transferred`);
    if (types.length === 0) {
      items.push({ creditor_name: `April: ${who} canceled debt`, box2_cod_amount: amount, routing: "taxable" });
    } else {
      excludedTotal += amount;
      // Bankruptcy is applied before insolvency (IRC §108(a)(2)(A)).
      if (types.includes("bankruptcy") || excludedType === "bankruptcy") excludedType = "bankruptcy";
      else excludedType = "insolvency";
    }
  }
  if (excludedTotal > 0) {
    if (excludedType === "insolvency") {
      r.assume(`${A}: insolvency exclusion — insolvent by at least the canceled debt (April does not collect the insolvency amount), so the whole debt is excluded`);
    }
    items.push(compact({
      creditor_name: "April: excluded canceled debt",
      box2_cod_amount: excludedTotal,
      routing: "excluded",
      exclusion_type: excludedType,
      insolvency_amount: excludedType === "insolvency" ? excludedTotal : undefined,
    }));
  }
  return items.map((data) => ({ node_type: "f1099c", data }));
}

// ─── alimony ───────────────────────────────────────────────────────────────

function alimonyOwner(ctx: MapContext, who: Who, raw: Json | undefined): Owner | null {
  const r = ctx.r;
  const path = `profile.${who}.alimony_income.is_alimony_income`;
  if (raw === undefined || raw === null || raw === true) return ownerOfWho(who);
  if (raw === false) return null;
  const s = String(raw);
  if (s === ctx.ids.T) return "T";
  if (s === ctx.ids.S) return "S";
  const k = s.toUpperCase();
  if (["PRIMARY", "TAXPAYER", "ME", "YOU", "SELF"].includes(k)) return "T";
  if (k === "SPOUSE") return "S";
  if (["YES", "TRUE"].includes(k)) return ownerOfWho(who);
  if (["NO", "FALSE"].includes(k)) return null;
  r.errors.push(`${path}: unrecognized value ${JSON.stringify(raw)}`);
  return ownerOfWho(who);
}

function mapAlimony(ctx: MapContext): OpenTaxForm[] {
  const r = ctx.r;
  const forms: OpenTaxForm[] = [];
  for (const [who] of ctx.people) {
    const ai = `profile.${who}.alimony_income`;
    const owner = alimonyOwner(ctx, who, r.take(`${ai}.is_alimony_income`));
    for (let k = 0; k < r.arr(`${ai}.alimony_income_items`); k++) {
      const b = `${ai}.alimony_income_items[${k}]`;
      const amount = r.num(`${b}.alimony_received`);
      let date = r.str(`${b}.divorce_date`)?.slice(0, 10);
      if (amount <= 0) continue;
      if (owner === null) {
        r.warnings.push(`${b}: alimony amount ${amount} but is_alimony_income is No; sent for ${who}`);
      }
      if (!date) {
        date = "2018-12-31";
        r.assume(`${A}: alimony received without an agreement date — April calls it taxable, so a pre-2019 agreement (2018-12-31) is assumed`);
      } else if (date >= "2019-01-01") {
        r.warnings.push(`${b}: April reports taxable alimony ${amount} but the agreement is dated ${date} (post-2018 alimony is not taxable); OpenTax will not tax it`);
      }
      r.assume(`${A}: alimony received — no later modification adopted the post-2018 (TCJA) treatment`);
      forms.push({
        node_type: "alimony_received",
        data: {
          agreement_reference: `april:${b}`,
          recipient_ssn: SYNTHETIC_SSN[owner ?? ownerOfWho(who)],
          amount,
          divorce_agreement_date: date,
          post_2018_modification_excludes_alimony: false,
        },
      });
    }

    // Alimony paid: no OpenTax input (Schedule 1 line 19a).
    const ap = `profile.${who}.alimony_payments`;
    r.take(`${ap}.payor._id`);
    for (let k = 0; k < r.arr(`${ap}.alimony_payment_items`); k++) {
      const b = `${ap}.alimony_payment_items[${k}]`;
      const paid = r.num(`${b}.alimony_paid`);
      const date = r.str(`${b}.divorce_date`)?.slice(0, 10);
      if (paid <= 0) continue;
      if (date && date >= "2019-01-01") {
        r.warnings.push(`${b}: alimony paid ${paid} under a post-2018 agreement (${date}) is not deductible; nothing to compare`);
        continue;
      }
      r.notComparable(["schedule1_line19a", "line10_adjustments", "line11_agi", "line15_taxable_income", "line24_total_tax"],
        `${A}: alimony paid (Schedule 1 line 19a) has no OpenTax input`);
    }
  }
  return forms;
}

// ─── gambling losses (Schedule A line 16) ──────────────────────────────────

function mapGamblingLosses(ctx: MapContext, winnings: number): OpenTaxForm[] {
  const r = ctx.r;
  const losses = r.num("profile.primary.deductions.gambling_losses_amt");
  if (losses <= 0) return [];
  const allowed = Math.min(losses, winnings);
  if (allowed < losses) {
    r.warnings.push(`gambling losses ${losses} exceed gambling winnings ${winnings}; limited to ${allowed} (IRC §165(d))`);
  }
  r.assume(`${A}: gambling losses sent as Schedule A line 16 other itemized deductions, limited to gambling winnings (OpenTax has no gambling-loss field or cap)`);
  if (allowed <= 0) return [];
  const existing = ctx.forms.find((f) => f.node_type === "schedule_a");
  if (existing) {
    existing.data.line_16_other_deductions = round2(Number(existing.data.line_16_other_deductions ?? 0) + allowed);
    return [];
  }
  return [{ node_type: "schedule_a", data: { line_16_other_deductions: allowed } }];
}

/** Schedule 1-A tips/overtime need OpenTax's Part I exclusion review. schedule1a is a
 * singleton: merge into one already emitted, else emit it (later areas must merge). */
function schedule1aReview(ctx: MapContext): OpenTaxForm[] {
  ctx.r.assume(`${A}: Schedule 1-A — no Puerto Rico §933 income, no Form 2555, no Form 4563 (zero Part I exclusions)`);
  const review = {
    no_section933_puerto_rico_excluded_income: true,
    section933_review_source_reference: "april:assumed-no-section933-income",
    no_form2555_filed: true,
    form2555_review_source_reference: "april:assumed-no-form2555",
    no_form4563_filed: true,
    form4563_review_source_reference: "april:assumed-no-form4563",
  };
  const existing = ctx.forms.find((f) => f.node_type === "schedule1a");
  if (existing) {
    if (!existing.data.senior_zero_exclusions_review && !existing.data.form2555_exclusion_review) {
      existing.data.senior_zero_exclusions_review = review;
    }
    return [];
  }
  return [{ node_type: "schedule1a", data: { senior_zero_exclusions_review: review } }];
}

const PERSON = "profile.{primary,spouse}";
const FSD = "profile.form_staging_data";

export const IGNORE: IgnoreRule[] = [
  { pattern: `${FSD}.{jobs,f1099misc_forms,f1099nec_forms}[].uploaded_document.**`, reason: "upload / OCR metadata" },
  { pattern: `${FSD}.{jobs,f1099misc_forms,f1099nec_forms}[].uploaded_document`, reason: "upload / OCR metadata" },
  { pattern: `${FSD}.gambling_income.w2g_forms[].uploaded_document.**`, reason: "upload / OCR metadata" },
  { pattern: `${FSD}.{f1099misc_forms,f1099nec_forms}[].state_input_form_info[].**`, reason: "state boxes only (no federal effect)" },
  { pattern: `${FSD}.gambling_income.w2g_forms[].state_input_form_info[].**`, reason: "W-2G boxes 13-15: state only" },
  { pattern: `${FSD}.gambling_income.w2g_forms[].localities.**`, reason: "state only (MA ticket cost)" },
  { pattern: `${FSD}.jobs[].w2_info.localities.**`, reason: "state only (military pay)" },
  { pattern: `${PERSON}.government_payments.f1099g_forms[].input_form_addressing_info.issuer.address.**`, reason: "payer address; no tax effect" },
  { pattern: `${PERSON}.government_payments.f1099g_forms[].state_input_form_info[].**`, reason: "state boxes only" },
  { pattern: `${PERSON}.government_payments.f1099g_forms[].localities.**`, reason: "state only (MA PFML)" },
  { pattern: `${PERSON}.government_payments.localities.**`, reason: "state only (NY inflation refund)" },
  { pattern: `${PERSON}.government_payments.f1099g_forms[].input_form_addressing_info.recipients[]._id`, reason: "owner comes from the profile (primary/spouse) the 1099-G is stored under" },
  { pattern: `${PERSON}.government_payments.is_f1099g`, reason: "UI gate" },
  { pattern: `${PERSON}.debt_cancellation_income.is_f1099c`, reason: "UI gate" },
  { pattern: `${PERSON}.debt_cancellation_income.localities.**`, reason: "state only (NY student loan)" },
  { pattern: `${PERSON}.gambling_income.is_w2g`, reason: "UI gate" },
  { pattern: `${PERSON}.gambling_income.winnings_localities.**`, reason: "state only (state lottery)" },
  { pattern: `${PERSON}.other_income.is_1099misc_nec`, reason: "UI gate" },
  { pattern: `${PERSON}.other_income.is_medicaid_waiver_payments`, reason: "UI gate; amount is nontaxable_medical_caregiver_amt" },
  { pattern: `${PERSON}.other_income.*.is_existing`, reason: "UI gate" },
  { pattern: `${PERSON}.alimony_payments.alimony_payment_items[].recipient.**`, reason: "alimony-paid recipient name/SSN/state: no OpenTax input (alimony paid is not comparable); never sent" },
];

export const wagesIncome: AreaMapper = {
  name: "wages_income",
  ignore: IGNORE,
  map(ctx): OpenTaxForm[] {
    const tipJobs: TipJob[] = [];
    const s1a = { value: false };
    const forms = mapW2s(ctx, tipJobs, s1a);
    forms.push(...mapForm4137(ctx, tipJobs));
    forms.push(...mapF1099Misc(ctx));
    forms.push(...mapF1099Nec(ctx));
    const w2g = mapW2Gs(ctx);
    forms.push(...w2g.forms);
    const other = mapOtherIncome(ctx);
    forms.push(...other.forms);
    forms.push(...mapF1099G(ctx));
    forms.push(...mapF1099C(ctx));
    forms.push(...mapAlimony(ctx));
    forms.push(...mapGamblingLosses(ctx, w2g.winnings + other.gamblingNoW2g));
    if (s1a.value) forms.push(...schedule1aReview(ctx));
    return forms;
  },
};
