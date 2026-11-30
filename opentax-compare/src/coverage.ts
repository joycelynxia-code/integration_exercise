// Fails a case when a non-empty payload field is neither read by the mapper
// nor listed in ignore-list.ts.

import { IGNORE_RULES } from "./ignore-list.ts";
import { genericPath, isEmpty, type Json, leaves, matchesPattern } from "./paths.ts";

export type Unmapped = { path: string; value: Json };

function consumedBy(path: string, consumed: Set<string>): boolean {
  if (consumed.has(path)) return true;
  for (const c of consumed) {
    if (path.startsWith(c + ".") || path.startsWith(c + "[")) return true;
  }
  return false;
}

export function unmappedFields(payload: Json, consumed: Set<string>): Unmapped[] {
  return leaves(payload)
    .filter(({ value }) => !isEmpty(value))
    .filter(({ path }) => !consumedBy(path, consumed))
    .filter(({ path }) => {
      const g = genericPath(path);
      return !IGNORE_RULES.some((r) => r.expanded.some((p) => matchesPattern(g, p)));
    });
}
