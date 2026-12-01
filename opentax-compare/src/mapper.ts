// April profile payload → OpenTax TY2025 f1040 inputs.
//
// Orchestrates the area mappers in src/map/ in a fixed order. Each area owns
// one part of the payload; later areas can read earlier areas' forms via
// ctx.forms. Policy is documented in src/map/core.ts.

import { business } from "./map/business.ts";
import { type AreaMapper, type Business, type IraPlan, type MapContext, type OpenTaxForm, type Owner, Reader, ageAtYearEnd, SYNTHETIC_SSN } from "./map/core.ts";
import { deductionsCredits } from "./map/deductions_credits.ts";
import { identity } from "./map/identity.ts";
import { investmentsRetirement } from "./map/investments_retirement.ts";
import { rentalK1 } from "./map/rental_k1.ts";
import { wagesIncome } from "./map/wages_income.ts";
import type { Json } from "./paths.ts";

export type { IraPlan, OpenTaxForm, Owner };
export { SYNTHETIC_SSN };

/** Run order matters: wages_income links statutory W-2s before business
 * emits Schedule C; investments_retirement reads W-2 box 13 for the IRA plan. */
export const AREAS: AreaMapper[] = [identity, wagesIncome, business, investmentsRetirement, rentalK1, deductionsCredits];

export type MapResult = {
  year: number;
  forms: OpenTaxForm[];
  ira: IraPlan | null;
  warnings: string[];
  errors: string[];
  assumptions: string[];
  notComparable: Array<{ lines: string[]; reason: string }>;
  /** Concrete payload paths (or subtree prefixes) the mapper read. */
  consumed: Set<string>;
};

function createBusinesses(r: Reader, ownerById: MapContext["ownerById"]): Business[] {
  return Array.from({ length: r.arr("profile.form_staging_data.schedule_c_businesses") }, (_, i) => {
    const ownerId = r.str(`profile.form_staging_data.schedule_c_businesses[${i}].business_owner_or_signer._id`);
    const owner = ownerId === undefined ? undefined : ownerById(ownerId, `schedule_c_businesses[${i}]`);
    return { ref: `april:schedule_c_businesses[${i}]`, owner, statutory: 0, index: i };
  });
}

export function mapAprilToOpenTax(payload: Json, year = 2025): MapResult {
  const r = new Reader(payload);
  if (r.peek("profile") === undefined) r.errors.push("payload has no top-level `profile`");

  const hasSpouse = r.peek("profile.spouse") !== undefined && r.peek("profile.spouse") !== null;
  const ids: Record<Owner, string | undefined> = {
    T: r.peek("profile.primary._id") as string | undefined,
    S: hasSpouse ? (r.peek("profile.spouse._id") as string | undefined) : undefined,
  };
  const ownerById = (id: string | undefined, label: string): Owner => {
    if (id && id === ids.T) return "T";
    if (id && id === ids.S) return "S";
    r.errors.push(`${label}: _id ${id} matches neither primary nor spouse`);
    return "T";
  };
  const general: Record<string, unknown> = {};
  const businesses = createBusinesses(r, ownerById);
  const statutoryTargets = businesses.filter((b) =>
    Number(r.peek(`profile.form_staging_data.schedule_c_businesses[${b.index}].income_statement.income.total_statutory_wages_amt`) ?? 0) > 0
  );

  const ctx: MapContext = {
    r,
    year,
    hasSpouse,
    people: hasSpouse ? [["primary", "T"], ["spouse", "S"]] : [["primary", "T"]],
    ids,
    names: {
      T: r.peek("profile.primary.basic_info.name.first_name") as string | undefined,
      S: r.peek("profile.spouse.basic_info.name.first_name") as string | undefined,
    },
    ages: {
      T: ageAtYearEnd(r.peek("profile.primary.basic_info.age.birth_date") as string | undefined, year),
      S: ageAtYearEnd(r.peek("profile.spouse.basic_info.age.birth_date") as string | undefined, year),
    },
    ownerById,
    general,
    // OpenTax's `start` node carries general (+ dependents); areas mutate `general` in place.
    forms: [{ node_type: "start", data: { general } }],
    businesses,
    linkStatutory(owner, amount, label) {
      const candidates = statutoryTargets.filter((b) => b.owner === undefined || b.owner === owner);
      if (candidates.length !== 1) {
        r.errors.push(`${label}: statutory W-2 but ${candidates.length} Schedule C businesses report statutory wages for this person; cannot link`);
        return undefined;
      }
      candidates[0].owner = owner;
      candidates[0].statutory += amount;
      return candidates[0].ref;
    },
    ira: null,
  };

  for (const area of AREAS) {
    if (area === business) {
      // Owner not recorded and no statutory W-2 link: assume the primary.
      for (const b of businesses) {
        if (b.owner === undefined) {
          b.owner = "T";
          if (hasSpouse) r.warnings.push(`schedule_c_businesses[${b.index}]: April does not record the owner; assumed primary`);
        }
      }
    }
    ctx.forms.push(...area.map(ctx));
  }

  return {
    year,
    forms: ctx.forms,
    ira: ctx.ira,
    warnings: r.warnings,
    errors: r.errors,
    assumptions: r.assumptions,
    notComparable: r.notComparableItems,
    consumed: r.consumed,
  };
}
