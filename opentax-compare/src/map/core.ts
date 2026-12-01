// Shared building blocks for the April → OpenTax area mappers.
//
// Policy (agreed with the tax team):
// - Faithful: map what April stored, do not correct it. Inconsistencies are
//   warnings so diffs can be attributed to data, not engines.
// - Strict coverage: every non-empty payload field must be read by a mapper
//   (Reader.take/num/str/bool) or match an ignore rule, else the case fails.
// - No OpenTax input for a field: reroute through an input with the same tax
//   effect; if none exists, read it, and call r.notComparable(lines, why).
// - OpenTax needs a fact April doesn't collect: assume the common case and
//   call r.assume(why). Each assumption is also listed in docs/assumptions/.
// - Ownership comes from input_form_addressing_info.recipients[]._id.
// - Real SSNs/PINs are never sent; filers and dependents get synthetic SSNs.

import type { IgnoreRule } from "../ignore-list.ts";
import type { Json } from "../paths.ts";

export type Owner = "T" | "S";
export type Who = "primary" | "spouse";
export type OpenTaxForm = { node_type: string; data: Record<string, unknown> };

export const SYNTHETIC_SSN: Record<Owner, string> = { T: "401-23-4561", S: "401-23-4562" };
export const digits = (s: string) => s.replace(/\D/g, "");

// ─── payload access with consumption tracking ───────────────────────────────

export class Reader {
  readonly consumed = new Set<string>();
  readonly warnings: string[] = [];
  readonly errors: string[] = [];
  /** Facts OpenTax required that April does not collect, filled with an assumption. */
  readonly assumptions: string[] = [];
  /** April data OpenTax cannot take; the named 1040 lines are not comparable. */
  readonly notComparableItems: Array<{ lines: string[]; reason: string }> = [];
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

  /** Record an assumption (deduplicated). */
  assume(reason: string): void {
    if (!this.assumptions.includes(reason)) this.assumptions.push(reason);
  }

  /** Record April data with no OpenTax input. `lines` are 1040 line names
   * (e.g. "line8", "line10", "schedule1_line19a") whose values will differ. */
  notComparable(lines: string[], reason: string): void {
    if (!this.notComparableItems.some((n) => n.reason === reason)) this.notComparableItems.push({ lines, reason });
  }
}

// ─── helpers ────────────────────────────────────────────────────────────────

/** Fields OpenTax rejects when 0 (a year, percentage or other positive-only
 * value). Area modules add their own with registerOptionalZero(). */
const OPTIONAL_ZERO = new Set(["box11_first_year_roth", "box9a_pct_total"]);
export function registerOptionalZero(...keys: string[]): void {
  for (const k of keys) OPTIONAL_ZERO.add(k);
}

/** Drop absent values. Zeros and false are kept (OpenTax requires some of
 * them) except for keys registered as optional-zero. */
export function compact(obj: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(obj).filter(([k, v]) =>
      v !== undefined && v !== null && v !== "" && !(v === 0 && OPTIONAL_ZERO.has(k))
    ),
  );
}

export function ageAtYearEnd(dob: string | undefined, year: number): number | undefined {
  if (!dob) return undefined;
  const [y, m, d] = dob.split("-").map(Number);
  // IRS: you attain an age the day before your birthday.
  return year - y + (m === 1 && d === 1 ? 1 : 0);
}

/** Owner of a form from input_form_addressing_info.recipients[0]._id. */
export function ownerOf(ctx: MapContext, base: string, label: string): Owner {
  const r = ctx.r;
  const n = r.arr(`${base}.input_form_addressing_info.recipients`);
  if (n !== 1) {
    if (n > 1) r.errors.push(`${label}: ${n} recipients; expected exactly one`);
    return "T";
  }
  return ctx.ownerById(r.str(`${base}.input_form_addressing_info.recipients[0]._id`), label);
}

/** First state_input_form_info entry; more than one fails the case. */
export function stateBoxes(r: Reader, base: string, label: string) {
  const n = r.arr(`${base}.state_input_form_info`);
  if (n > 1) r.errors.push(`${label}: ${n} state entries; only one is supported`);
  if (n === 0) return {} as { state?: string; amount?: number; withheld?: number };
  const s = `${base}.state_input_form_info[0]`;
  return {
    state: r.str(`${s}.state`),
    amount: r.num(`${s}.state_amount`),
    withheld: r.num(`${s}.state_tax_withheld`),
  };
}

// ─── shared context passed to every area mapper ────────────────────────────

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

export type Business = { ref: string; owner: Owner | undefined; statutory: number; index: number };

export type MapContext = {
  r: Reader;
  year: number;
  hasSpouse: boolean;
  /** [who, owner] for each filer on the return. */
  people: Array<[Who, Owner]>;
  ids: Record<Owner, string | undefined>;
  names: Record<Owner, string | undefined>;
  ages: Record<Owner, number | undefined>;
  /** Resolve a person _id to T/S (error if neither). */
  ownerById(id: string | undefined, label: string): Owner;
  /** OpenTax `general` object (inside the `start` node); area mappers may add fields. */
  general: Record<string, unknown>;
  /** Forms emitted so far (earlier modules' output is visible to later modules). */
  forms: OpenTaxForm[];
  /** Schedule C businesses, created before any module runs (refs and owners). */
  businesses: Business[];
  /** Link a statutory-employee W-2 to the one Schedule C reporting statutory wages for that owner. */
  linkStatutory(owner: Owner, amount: number, label: string): string | undefined;
  /** IRA deduction plan for the runner's two-pass MAGI run. */
  ira: IraPlan | null;
};

/** One area of the payload. `map` pushes forms via its return value. */
export type AreaMapper = {
  name: string;
  /** Ignore rules owned by this area (state-only or no-tax-effect paths). */
  ignore: IgnoreRule[];
  map(ctx: MapContext): OpenTaxForm[];
};
