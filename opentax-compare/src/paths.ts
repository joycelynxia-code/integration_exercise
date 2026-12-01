// Path helpers shared by the mapper and the coverage check.
//
// Paths are dotted, with array indexes collapsed to `[]`, e.g.
//   profile.form_staging_data.jobs[].w2_info.wages
// so a rule written once covers every element of an array.

export type Json = null | boolean | number | string | Json[] | { [k: string]: Json };

/** Collapse concrete indexes ("jobs[2]") to the generic form ("jobs[]"). */
export function genericPath(path: string): string {
  return path.replace(/\[\d+\]/g, "[]");
}

/** Every leaf (scalar or empty container) in the payload, with its concrete path. */
export function leaves(value: Json, path = ""): Array<{ path: string; value: Json }> {
  if (Array.isArray(value)) {
    if (value.length === 0) return [{ path, value }];
    return value.flatMap((v, i) => leaves(v, `${path}[${i}]`));
  }
  if (value !== null && typeof value === "object") {
    const keys = Object.keys(value);
    if (keys.length === 0) return [{ path, value }];
    return keys.flatMap((k) => leaves(value[k], path ? `${path}.${k}` : k));
  }
  return [{ path, value }];
}

/** A value that contributes nothing to a return: null, false, 0, "", [] or {}. */
export function isEmpty(value: Json): boolean {
  if (value === null || value === false || value === 0 || value === "") return true;
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === "object") return Object.keys(value).length === 0;
  return false;
}

/** One segment: `*` matches any segment; `state_*` matches by prefix glob. */
function segmentMatches(segment: string, pattern: string): boolean {
  if (pattern === "*") return true;
  if (!pattern.includes("*")) return pattern === segment;
  const re = new RegExp("^" + pattern.split("*").map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("[^.]*") + "$");
  return re.test(segment);
}

/**
 * Glob match for generic paths. `*` matches one segment, `**` matches any
 * number of segments (including zero), and `*` inside a segment is a
 * wildcard within it (`state_*`). Segments are split on "." so "jobs[]" is
 * one segment.
 */
export function matchesPattern(path: string, pattern: string): boolean {
  const p = path.split(".");
  const q = pattern.split(".");
  const go = (i: number, j: number): boolean => {
    if (j === q.length) return i === p.length;
    if (q[j] === "**") {
      for (let k = i; k <= p.length; k++) if (go(k, j + 1)) return true;
      return false;
    }
    if (i === p.length) return false;
    if (!segmentMatches(p[i], q[j])) return false;
    return go(i + 1, j + 1);
  };
  return go(0, 0);
}
