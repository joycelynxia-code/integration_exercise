// Batch runner: April payload(s) → OpenTax → 1040 lines, MeF XML, report.
//
//   bun src/run.ts <payload.json | dir> [...more] [--out out]
//
// Per case it writes to <out>/<case>/:
//   opentax-input.json  the mapped OpenTax inputs (benchmark-style {year, forms})
//   return.json         OpenTax `return get` result (summary + every line)
//   return.xml          OpenTax MeF XML (draft-labelled if diagnostics block a clean export)
//   report.json         status, errors, warnings, unmapped fields, IRA MAGI pass
// and <out>/summary.json + summary.csv across all cases.

import { mkdtemp, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { createReturnCommand, getReturnCommand, type GetReturnResult } from "../vendor/opentax/cli/commands/return.ts";
import { formAddCommand } from "../vendor/opentax/cli/commands/form.ts";
import { exportMefCommand } from "../vendor/opentax/cli/commands/export.ts";
import { unmappedFields } from "./coverage.ts";
import { type IraPlan, mapAprilToOpenTax, type OpenTaxForm } from "./mapper.ts";
import type { Json } from "./paths.ts";

type Status = "ok" | "mapping_failed" | "opentax_rejected_input" | "opentax_incomplete";

type Report = {
  case: string;
  status: Status;
  errors: string[];
  warnings: string[];
  unmapped: Array<{ path: string; value: Json }>;
  /** Facts OpenTax needed that April doesn't collect, filled by assumption. */
  assumptions: string[];
  /** April data OpenTax can't take; these 1040 lines are not comparable. */
  not_comparable: Array<{ lines: string[]; reason: string }>;
  ira_two_pass?: { pass1_agi: number; magi_used: number; contribution: number; owner: string };
  opentax?: { complete: boolean; failed_nodes: readonly string[]; warnings: readonly string[] };
  mef?: { exported: boolean; draft: boolean; error?: string };
  summary?: GetReturnResult["summary"];
};

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

async function runOpenTax(baseDir: string, year: number, forms: OpenTaxForm[]) {
  const { returnId } = await createReturnCommand({ year, baseDir });
  for (const [i, f] of forms.entries()) {
    try {
      await formAddCommand({ returnId, baseDir, nodeType: f.node_type, dataJson: JSON.stringify(f.data) });
    } catch (e) {
      throw new Error(`forms[${i}] ${f.node_type}: ${errMsg(e)}`);
    }
  }
  return { returnId, result: await getReturnCommand({ returnId, baseDir }) };
}

function iraForm(ira: IraPlan, magi: number): OpenTaxForm {
  return {
    node_type: "ira_deduction_worksheet",
    data: {
      filing_status: ira.filing_status,
      magi,
      ira_contribution: ira.contribution,
      age_50_or_older: ira.age_50_or_older,
      active_participant: ira.active_participant,
      spouse_active_participant: ira.spouse_active_participant,
      // OpenTax only learns whose contribution it is (for Form 8880) from
      // form8606_filing_details.owner; without it the spouse's contribution
      // is credited to the taxpayer.
      ...(ira.owner === "S" && {
        form8606_filing_details: {
          owner: "spouse",
          prior_basis_documented_from_prior_year_form8606: true,
          no_ira_distributions_or_conversions_confirmed: ira.no_ira_distributions,
        },
      }),
    },
  };
}

async function runCase(file: string, outRoot: string): Promise<Report> {
  const name = basename(file).replace(/\.json$/, "");
  const outDir = join(outRoot, name);
  await mkdir(outDir, { recursive: true });
  const payload = JSON.parse(await readFile(file, "utf8")) as Json;

  const mapped = mapAprilToOpenTax(payload);
  const unmapped = unmappedFields(payload, mapped.consumed);
  const report: Report = {
    case: name,
    status: "ok",
    errors: [...mapped.errors],
    warnings: [...mapped.warnings],
    unmapped,
    assumptions: mapped.assumptions,
    not_comparable: mapped.notComparable,
  };
  for (const u of unmapped) report.errors.push(`unmapped field ${u.path} = ${JSON.stringify(u.value)}`);

  const finish = async () => {
    await writeFile(join(outDir, "report.json"), JSON.stringify(report, null, 2));
    return report;
  };

  let forms = mapped.forms;
  await writeFile(join(outDir, "opentax-input.json"), JSON.stringify({ year: mapped.year, forms }, null, 2));
  if (report.errors.length) {
    report.status = "mapping_failed";
    return finish();
  }

  const baseDir = await mkdtemp(join(tmpdir(), "opentax-compare-"));
  try {
    let run;
    try {
      run = await runOpenTax(baseDir, mapped.year, forms);
      if (mapped.ira) {
        // Pass 2: IRA deduction MAGI = AGI computed without the IRA deduction.
        const agi = run.result.summary.line11_agi;
        forms = [...forms, iraForm(mapped.ira, agi)];
        report.ira_two_pass = { pass1_agi: agi, magi_used: agi, contribution: mapped.ira.contribution, owner: mapped.ira.owner };
        run = await runOpenTax(baseDir, mapped.year, forms);
        await writeFile(join(outDir, "opentax-input.json"), JSON.stringify({ year: mapped.year, forms }, null, 2));
      }
    } catch (e) {
      report.status = "opentax_rejected_input";
      report.errors.push(errMsg(e));
      return finish();
    }

    const { result, returnId } = run;
    await writeFile(join(outDir, "return.json"), JSON.stringify(result, null, 2));
    report.summary = result.summary;
    report.opentax = { complete: result.complete, failed_nodes: result.failedNodes, warnings: result.warnings };
    if (!result.complete) {
      report.status = "opentax_incomplete";
      report.errors.push(`OpenTax failed nodes: ${result.failedNodes.join(", ")}`);
    }

    try {
      await writeFile(join(outDir, "return.xml"), await exportMefCommand({ returnId, baseDir }));
      report.mef = { exported: true, draft: false };
    } catch (e) {
      try {
        await writeFile(join(outDir, "return.xml"), await exportMefCommand({ returnId, baseDir, draft: true, force: true }));
        report.mef = { exported: true, draft: true, error: errMsg(e) };
      } catch (e2) {
        report.mef = { exported: false, draft: false, error: `${errMsg(e)} | draft: ${errMsg(e2)}` };
      }
    }
  } finally {
    await rm(baseDir, { recursive: true, force: true });
  }
  return finish();
}

async function expand(paths: string[]): Promise<string[]> {
  const out: string[] = [];
  for (const p of paths) {
    const abs = resolve(p);
    if ((await stat(abs)).isDirectory()) {
      for (const f of (await readdir(abs)).sort()) if (f.endsWith(".json")) out.push(join(abs, f));
    } else out.push(abs);
  }
  return out;
}

const SUMMARY_LINES = [
  "line1z_total_wages",
  "line9_total_income",
  "line11_agi",
  "line15_taxable_income",
  "line24_total_tax",
  "line33_total_payments",
  "line35a_refund",
  "line37_amount_owed",
] as const;

async function main(argv: string[]) {
  const outIdx = argv.indexOf("--out");
  const outRoot = resolve(outIdx >= 0 ? argv[outIdx + 1] : "out");
  const inputs = argv.filter((_, i) => i !== outIdx && i !== outIdx + 1);
  if (inputs.length === 0) {
    console.error("usage: bun src/run.ts <payload.json | dir> [...] [--out out]");
    return 2;
  }
  await mkdir(outRoot, { recursive: true });
  const reports: Report[] = [];
  for (const file of await expand(inputs)) {
    const r = await runCase(file, outRoot);
    reports.push(r);
    const agi = r.summary ? ` AGI=${r.summary.line11_agi} tax=${r.summary.line24_total_tax}` : "";
    const nc = r.not_comparable.length ? `, not comparable: ${[...new Set(r.not_comparable.flatMap((n) => n.lines))].join(" ")}` : "";
    console.log(`${r.status.padEnd(24)} ${r.case}${agi}  (${r.errors.length} errors, ${r.warnings.length} warnings, ${r.assumptions.length} assumptions${nc})`);
    for (const e of r.errors) console.log(`    ✗ ${e}`);
  }
  await writeFile(join(outRoot, "summary.json"), JSON.stringify(reports.map(({ case: c, status, errors, warnings, assumptions, not_comparable, summary }) => ({ case: c, status, errors: errors.length, warnings: warnings.length, assumptions: assumptions.length, not_comparable_lines: [...new Set(not_comparable.flatMap((n) => n.lines))], ...summary })), null, 2));
  const header = ["case", "status", "errors", "warnings", "assumptions", "not_comparable_lines", ...SUMMARY_LINES];
  const rows = reports.map((r) => [
    r.case, r.status, r.errors.length, r.warnings.length, r.assumptions.length,
    [...new Set(r.not_comparable.flatMap((n) => n.lines))].join(" "),
    ...SUMMARY_LINES.map((l) => r.summary?.[l] ?? ""),
  ]);
  await writeFile(join(outRoot, "summary.csv"), [header, ...rows].map((row) => row.join(",")).join("\n") + "\n");
  console.log(`\n${reports.filter((r) => r.status === "ok").length}/${reports.length} ok → ${outRoot}`);
  return reports.every((r) => r.status === "ok") ? 0 : 1;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
