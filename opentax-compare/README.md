# opentax-compare

Maps April profile payloads to [OpenTax](https://github.com/filedcom/opentax)
TY2025 Form 1040 inputs, runs OpenTax in-process, and writes the computed
1040 for comparison with April's own return.

## Setup

```bash
git submodule update --init opentax-compare/vendor/opentax   # pinned at 2cee555
cd opentax-compare/vendor/opentax && bun install            # needs Bun 1.4
```

## Run

```bash
cd opentax-compare
bun src/run.ts fixtures --out out/fixtures     # scrubbed sample(s)
bun src/run.ts payloads --out out/payloads     # real payloads (gitignored)
```

Each case writes `out/<case>/`:

| File | Contents |
| --- | --- |
| `opentax-input.json` | mapped OpenTax inputs, in OpenTax's benchmark format `{year, forms:[{node_type, data}]}` |
| `return.json` | OpenTax `return get`: summary and every computed line |
| `return.xml` | OpenTax MeF XML, when OpenTax's export rules pass |
| `report.json` | status, errors, warnings, unmapped fields, IRA two-pass MAGI |

`out/summary.csv` has one row per case with the main 1040 lines. The exit code
is non-zero if any case is not `ok`.

Statuses: `ok`, `mapping_failed` (the mapper or coverage check rejected the
payload), `opentax_rejected_input` (an OpenTax schema rejected a node),
`opentax_incomplete` (an OpenTax node threw while computing).

## Rules

- **Strict coverage.** Every non-empty payload field must be read by
  `src/mapper.ts` or listed, with a reason, in `src/ignore-list.ts`.
  Otherwise the case fails with `unmapped field <path>`. A new April field
  therefore can't be silently dropped.
- **Faithful mapping.** Data is sent as April stores it. Inconsistencies are
  reported as warnings in `report.json`, not corrected.
- **Ownership** comes from `input_form_addressing_info.recipients[]._id`. It
  sets the W-2 `employee_ssn` and the 1099 `recipient_ssn`/`recipient_tin`,
  and the 1099-R owner field `ts`.
- **No real SSNs.** The taxpayer is `401-23-4561` and the spouse is
  `401-23-4562`. Raw payloads go in `payloads/`, which is gitignored.
- **IRA deduction, two passes.** OpenTax's `ira_deduction_worksheet` needs
  MAGI as an input. Pass 1 runs without the IRA, and its AGI is used as MAGI
  in pass 2.

## Assumptions, for fields April doesn't collect

| Assumption | Where |
| --- | --- |
| SSNs valid for employment and issued before the due date (needed for the senior deduction and CTC) | `general` |
| Schedule C: cash method, material participation | `schedule_c` |
| Schedule C line 1 = April gross receipts + linked statutory W-2 box 1. 1099-NECs are treated as support for April's gross receipts and not sent. | `schedule_c` |
| Cash gifts went to 50%-limit organizations. Noncash gifts are `noncash_50` and not appreciated property. | `schedule_a` |
| No foreign trust. Digital-assets answer is "No". | `schedule_b_part_iii`, `general` |
| A spouse's IRA contribution is routed with `form8606_filing_details.owner = spouse`. This asserts that a prior Form 8606 documents the basis. | `ira_deduction_worksheet` |
| Dependents: SSN valid for employment, issued (and TIN issued) by the due date, US citizen/national/resident. Synthetic SSNs `401-23-4601`, `-4602`, and so on. | `general.dependents[]` |
| Dependents: the months lived with the filer in the US are also the months in the home, and over 6 months means lived in the US over half the year. The dependent's earned income is sent as gross income. | `general.dependents[]` |
| EIC: filer was a US resident all year with a US main home. "Not a qualifying child of another taxpayer" = April's "can be claimed as a dependent" answer is No. HOH filer was unmarried at year end per April. No prior EIC disallowance unless April's `is_eic_disallowed` is true (then the case fails). | `general` EIC reviews |

## Dependents

`related_parties[*]` maps to `start.general.dependents[]`. OpenTax decides
whether each dependent counts for the CTC, the ODC or EIC from the facts sent
(relationship, age, months in home, support, joint return, student, disabled,
gross income). No override flags are sent.

April's field catalog doesn't publish the option values for
`relationship_to_filer`, `number_months_living_with_taxpayer` or
`number_months_student`, so the mapper parses them leniently:
- **Relationships:** `SON`, `STEP_DAUGHTER`, `MOTHER_IN_LAW`, `NIECE`, `OTHER` and similar names are accepted.
- **Month counts:** `12`, `"VALUE_7"`, `"TWELVE"` and `"ALL_YEAR"` are accepted.
- **Ambiguous or unknown values** (e.g. `"LESS_THAN_6"`) fail the case.

**Confirm these against a real payload.** A gender-neutral relationship (`CHILD`,
`SIBLING`) still computes correctly. It leaves the MeF relationship code unset,
which blocks only the XML export.

Not mapped (fail the case if set): `is_non_custodial_dependent` (Form 8332),
and CTC/AOTC disallowance flags. Trump-account answers, dependent IP PINs and
state data are ignored.

## Known issues

- **MeF XML export can fail on cents.** OpenTax compares line 25b to the sum
  of 1099 withholding with exact float equality
  (`forms/f1040/2025/domains/payments/withholding/f1099/f1099-withholding-reconciliation.ts:343`).
  On the sample, $6,002.15 sums to 6002.150000000001, so export is refused.
  `return.json` is unaffected. The fix belongs upstream.
- **Qualified Roth (code T) is left out of line 5a.** OpenTax treats the
  sample's code T distribution as a qualified Roth distribution and excludes
  it from both 5a and 5b. The 1040 instructions put the gross amount on 5a.
  Expect a 5a diff against April.
- **Not mapped yet** (these fail the case when present): W-2 box 12, 1099-DIV/B, rollovers, home office, COGS, Form 8606 with IRA
  distributions, qualified tips/overtime, more than one state per form.
