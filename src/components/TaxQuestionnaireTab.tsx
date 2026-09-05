import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  analyzeReturnReadiness,
  submitReadinessAnswer,
  submitReadinessAnswers,
  type AnalyzeReturnReadinessResponse,
} from "../lib/aprilApi";
import {
  getStoredAnswers,
  recordAnsweredQuestion,
  type AnsweredQuestion,
} from "../lib/questionnaireStore";

interface TaxQuestionnaireTabProps {
  email: string;
}

type OpenItem =
  | {
      kind: "issue";
      sectionName: string;
      dataKey: string;
      prefill: string;
      helperText: string;
    }
  | {
      kind: "requirement";
      sectionName: string;
      dataKey: string;
      questionText: string;
      options: unknown[];
      helperText: string | null;
    }
  | {
      kind: "checkboxGroup";
      sectionName: string;
      // Composite identity (member dataKeys, joined) — there's no single
      // field this question maps to, so it's used the same way a single
      // dataKey is used elsewhere: as a React key, for the just-answered
      // hide-list, and as the stored answer's identity.
      dataKey: string;
      questionText: string;
      options: { dataKey: string; label: string }[];
    };

// This version of the questionnaire only covers the "about you and your
// household" part of april's onboarding flow — income, deductions,
// credits, and submission are out of scope for now, so their sections
// are filtered out entirely rather than asked about.
const IN_SCOPE_SECTION_NAMES = new Set(["Onboarding", "About you", "Spouse"]);

function inScopeSections(data: AnalyzeReturnReadinessResponse) {
  return data.returnReadiness.progressReport.sections.filter((section) =>
    IN_SCOPE_SECTION_NAMES.has(section.name)
  );
}

function flattenSectionItems(
  section: AnalyzeReturnReadinessResponse["returnReadiness"]["progressReport"]["sections"][number]
): OpenItem[] {
  const items: OpenItem[] = [];
  for (const issue of section.openIssues) {
    // An item without a dataKey can't be mapped to a field path, so it
    // can't be submitted through the normal data-in flow. These are
    // optional here — the user finishes them in april's own iframe at
    // the end of the flow — so just skip them rather than surfacing a
    // dead-end question in this questionnaire.
    if (!issue.dataKey) {
      console.warn("Open issue with no dataKey — skipping, handled in iframe", issue);
      continue;
    }
    items.push({
      kind: "issue",
      sectionName: section.name,
      dataKey: issue.dataKey,
      prefill: issue.observedValue ?? "",
      helperText: issue.errorMessage,
    });
  }

  // april represents a multi-select question (e.g. "How did you earn
  // money in 2025?") as one requirement per checkbox: they share the
  // same dataCollectionText, each names its own checkbox via
  // optionLabel, and each has no dataCollectionOptions of its own
  // (the "option" is the requirement itself). Group those into a
  // single checkbox-group question instead of showing the same
  // question text over and over, once per checkbox.
  const checkboxGroups = new Map<string, { dataKey: string; label: string }[]>();
  for (const req of section.openRequirements) {
    if (!req.dataKey) {
      console.warn("Open requirement with no dataKey — skipping, handled in iframe", req);
      continue;
    }
    if (req.optionLabel && req.dataCollectionOptions.length === 0) {
      const group = checkboxGroups.get(req.dataCollectionText) ?? [];
      group.push({ dataKey: req.dataKey, label: req.optionLabel });
      checkboxGroups.set(req.dataCollectionText, group);
      continue;
    }
    items.push({
      kind: "requirement",
      sectionName: section.name,
      dataKey: req.dataKey,
      questionText: req.dataCollectionText,
      options: req.dataCollectionOptions,
      helperText: req.metadata?.tooltip ?? req.metadata?.requiredText ?? null,
    });
  }
  for (const [questionText, options] of checkboxGroups) {
    items.push({
      kind: "checkboxGroup",
      sectionName: section.name,
      dataKey: options
        .map((o) => o.dataKey)
        .sort()
        .join("|"),
      questionText,
      options,
    });
  }
  return items;
}

// The dataKey(s) an item actually resolves against server-side. For most
// kinds this is just the item's own dataKey, but a checkboxGroup's
// dataKey is a synthetic composite (its member dataKeys, sorted and
// joined) — used so a partially-answered group's still-open remainder
// can still be matched and hidden by answeredKeys even after the
// group's composite identity shifts on the next fetch.
function leafDataKeys(item: OpenItem): string[] {
  return item.kind === "checkboxGroup"
    ? item.options.map((o) => o.dataKey)
    : [item.dataKey];
}

// The current question is always the first open item of the first
// not-yet-complete section, in the order april itself returns sections
// — not a cross-section merge, and not any custom priority of our own.
// A section counts as complete once its progress reaches 1.
function currentSectionItems(data: AnalyzeReturnReadinessResponse): OpenItem[] {
  for (const section of inScopeSections(data)) {
    if (section.progress === 1) continue;
    // A section can be incomplete (progress < 1) yet have nothing left we
    // can actually ask — e.g. its only remaining items have no dataKey and
    // get filtered out above. Move on to the next section instead of
    // stopping here, otherwise the questionnaire ends early even though a
    // later in-scope section still has open questions.
    const items = flattenSectionItems(section);
    if (items.length === 0) continue;
    return items;
  }
  return [];
}

function humanizeDataKey(dataKey: string): string {
  const last = dataKey.split(".").pop() ?? dataKey;
  const spaced = last.replace(/([a-z0-9])([A-Z])/g, "$1 $2");
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

function isDateQuestion(...texts: (string | undefined)[]): boolean {
  return texts.some(
    (text) => text != null && /birth|\bdate\b|\bdob\b/i.test(text)
  );
}

function optionValue(option: unknown): string {
  if (typeof option === "string") return option;
  if (option && typeof option === "object") {
    const o = option as Record<string, unknown>;
    return String(o.value ?? o.optionValue ?? o.label ?? "");
  }
  return String(option);
}

function optionLabel(option: unknown): string {
  if (typeof option === "string") return option;
  if (option && typeof option === "object") {
    const o = option as Record<string, unknown>;
    return String(o.label ?? o.optionLabel ?? o.value ?? "");
  }
  return String(option);
}

// A requirement's options count as a yes/no toggle when they're
// exactly two values matching "yes"/"no" or "true"/"false"
// (case-insensitive) — april spells these differently depending on the
// field, but either spelling is a boolean-typed field underneath: it
// always expects a real true/false, never the display string.
function isYesNoOptions(options: unknown[]): boolean {
  if (options.length !== 2) return false;
  const values = options.map((o) => optionValue(o).trim().toLowerCase());
  const isYesNo = values.includes("yes") && values.includes("no");
  const isTrueFalse = values.includes("true") && values.includes("false");
  return isYesNo || isTrueFalse;
}

function answerToBoolean(answer: string): boolean {
  return ["yes", "true"].includes(answer.trim().toLowerCase());
}

// The value to submit for a non-boolean selected option — april's own
// raw value, unconverted (a number stays a number, etc.) rather than
// the display string, so we don't lose type information that isn't a
// simple yes/no.
function optionRawValue(option: unknown): string | number | boolean {
  if (
    typeof option === "string" ||
    typeof option === "number" ||
    typeof option === "boolean"
  ) {
    return option;
  }
  if (option && typeof option === "object") {
    const o = option as Record<string, unknown>;
    const v = o.value ?? o.optionValue ?? o.label;
    if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
      return v;
    }
  }
  return optionValue(option);
}

const TaxQuestionnaireTab = ({ email }: TaxQuestionnaireTabProps) => {
  const [readiness, setReadiness] = useState<AnalyzeReturnReadinessResponse | null>(
    null
  );
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [answer, setAnswer] = useState("");
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(new Set());
  const [submitting, setSubmitting] = useState(false);
  const [answeredQuestions, setAnsweredQuestions] = useState<AnsweredQuestion[]>(
    () => getStoredAnswers(email)
  );
  // Every leaf dataKey (see leafDataKeys) the user has submitted an
  // answer for in this session, kept for good — never pruned once the
  // backend catches up. Two reasons: (1) the sandbox's readiness
  // recompute lags behind a data-in write, so a refetch right after
  // submitting can still echo back the question just answered; (2) some
  // april fields are mutually dependent and reopen each other forever
  // (answer A, B reopens; answer B, A reopens) — a real backend cycle
  // this app can't resolve by re-asking. Hiding a key permanently once
  // it's been answered here breaks both cases the same way: once
  // answered, defer anything still unsettled to april's iframe instead
  // of looping the local questionnaire forever.
  const [answeredKeys, setAnsweredKeys] = useState<Set<string>>(new Set());
  // Guards against overlapping loadReadiness() calls — e.g. StrictMode's
  // double-invoked mount effect fires two GETs in flight at once, and
  // without this, whichever happens to resolve last (not necessarily the
  // one that was started last) wins and can silently swap the displayed
  // question out from under the user.
  const loadIdRef = useRef(0);

  const loadReadiness = async () => {
    const requestId = ++loadIdRef.current;
    setLoading(true);
    setError(null);
    try {
      const data = await analyzeReturnReadiness();
      if (loadIdRef.current !== requestId) return;
      setReadiness(data);
    } catch (err) {
      if (loadIdRef.current !== requestId) return;
      console.error("Fetching return readiness failed", err);
      setError("Couldn't load your tax questionnaire. Please try again.");
    } finally {
      if (loadIdRef.current === requestId) setLoading(false);
    }
  };

  useEffect(() => {
    loadReadiness();
  }, []);

  const items = readiness
    ? currentSectionItems(readiness).filter(
        (item) => !leafDataKeys(item).some((key) => answeredKeys.has(key))
      )
    : [];
  const current = items[0] ?? null;

  useEffect(() => {
    setAnswer(current?.kind === "issue" ? current.prefill : "");
    setSelectedKeys(new Set());
  }, [current?.dataKey]);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!current) return;
    setSubmitting(true);
    setError(null);
    try {
      let freshReadiness: AnalyzeReturnReadinessResponse;
      let entry: AnsweredQuestion;

      if (current.kind === "checkboxGroup") {
        // Every option needs an explicit answer — checked options are
        // true, unchecked ones are false — written in a single request.
        const answers: Record<string, boolean> = {};
        for (const option of current.options) {
          answers[option.dataKey] = selectedKeys.has(option.dataKey);
        }
        ({ readiness: freshReadiness } = await submitReadinessAnswers(answers));

        const chosenLabels = current.options
          .filter((option) => selectedKeys.has(option.dataKey))
          .map((option) => option.label);
        entry = {
          dataKey: current.dataKey,
          sectionName: current.sectionName,
          questionText: current.questionText,
          answer: chosenLabels.length > 0 ? chosenLabels.join(", ") : "None",
          answeredAt: new Date().toISOString(),
        };
      } else {
        const selectedOption =
          current.kind === "requirement"
            ? current.options.find((o) => optionValue(o) === answer)
            : undefined;
        const isYesNo =
          current.kind === "requirement" && isYesNoOptions(current.options);
        const valueToSubmit: string | number | boolean = isYesNo
          ? answerToBoolean(answer)
          : selectedOption
            ? optionRawValue(selectedOption)
            : answer;

        // submitReadinessAnswer always follows its data-in POST with a
        // fresh analyzeReturnReadiness GET internally — apply that
        // result directly instead of issuing a second, redundant GET.
        ({ readiness: freshReadiness } = await submitReadinessAnswer(
          current.dataKey,
          valueToSubmit
        ));

        entry = {
          dataKey: current.dataKey,
          sectionName: current.sectionName,
          questionText:
            current.kind === "requirement"
              ? current.questionText
              : humanizeDataKey(current.dataKey),
          answer: selectedOption ? optionLabel(selectedOption) : answer,
          answeredAt: new Date().toISOString(),
        };
      }

      setAnsweredKeys((prev) => {
        const next = new Set(prev);
        for (const key of leafDataKeys(current)) next.add(key);
        return next;
      });
      loadIdRef.current++; // supersede any loadReadiness() still in flight
      setReadiness(freshReadiness);
      setAnsweredQuestions(recordAnsweredQuestion(email, entry));
    } catch (err) {
      console.error("Submitting answer failed", err);
      setError("Couldn't save your answer. Please try again.");
    } finally {
      setSubmitting(false);
    }
  };

  const sections = readiness ? inScopeSections(readiness) : [];
  const checklist = readiness?.returnReadiness.taxChecklist ?? [];

  if (loading && !readiness) {
    return <p className="questionnaire__loading">Loading your tax questionnaire…</p>;
  }

  return (
    <div className="questionnaire">
      {error && <p className="home__error">{error}</p>}

      {sections.length > 0 && (
        <div className="stat-grid">
          {sections.map((section) => (
            <div key={section.category} className="stat-card">
              <div className="stat-card__label">{section.name}</div>
              <div className="stat-card__value">
                {section.isAllRequirementsInSectionComplete
                  ? "Complete"
                  : `${Math.round(section.progress * 100)}%`}
              </div>
              <div className="questionnaire__progress-track">
                <div
                  className="questionnaire__progress-fill"
                  style={{ width: `${Math.round(section.progress * 100)}%` }}
                />
              </div>
            </div>
          ))}
        </div>
      )}

      {current && (
        <form className="card questionnaire__question" onSubmit={handleSubmit}>
          {current.kind === "issue" ? (
            <>
              <p className="questionnaire__section-label">{current.sectionName}</p>
              <h3>Let's fix: {humanizeDataKey(current.dataKey)}</h3>
              <p className="questionnaire__helper questionnaire__helper--error">
                {current.helperText}
              </p>
            </>
          ) : (
            <>
              <p className="questionnaire__section-label">{current.sectionName}</p>
              <h3>{current.questionText}</h3>
              {current.kind === "requirement" && current.helperText && (
                <p className="questionnaire__helper">{current.helperText}</p>
              )}
            </>
          )}

          {current.kind === "checkboxGroup" ? (
            <div className="questionnaire__checkbox-group">
              {current.options.map((option) => (
                <label key={option.dataKey} className="questionnaire__checkbox-option">
                  <input
                    type="checkbox"
                    checked={selectedKeys.has(option.dataKey)}
                    onChange={(e) => {
                      setSelectedKeys((prev) => {
                        const next = new Set(prev);
                        if (e.target.checked) next.add(option.dataKey);
                        else next.delete(option.dataKey);
                        return next;
                      });
                    }}
                  />
                  {option.label}
                </label>
              ))}
            </div>
          ) : current.kind === "requirement" && current.options.length > 0 ? (
            <select
              className="home__settings-input"
              value={answer}
              onChange={(e) => setAnswer(e.target.value)}
            >
              <option value="" disabled>
                Choose an answer…
              </option>
              {current.options.map((option, i) => (
                <option key={i} value={optionValue(option)}>
                  {optionLabel(option)}
                </option>
              ))}
            </select>
          ) : (
            <input
              type={
                isDateQuestion(
                  current.kind === "requirement" ? current.questionText : undefined,
                  current.dataKey,
                  current.kind === "issue" ? current.helperText : undefined
                )
                  ? "date"
                  : "text"
              }
              className="home__settings-input"
              value={answer}
              onChange={(e) => setAnswer(e.target.value)}
              autoFocus
            />
          )}

          <button
            type="submit"
            className="landing__cta questionnaire__submit"
            disabled={submitting || (current.kind !== "checkboxGroup" && !answer)}
          >
            {submitting ? "Saving…" : "Save and continue"}
          </button>
        </form>
      )}

      {!loading && !current && sections.length > 0 && (
        <div className="card questionnaire__done">
          <h3>You're all set!</h3>
          <p>Every open question has been answered.</p>
        </div>
      )}

      {!loading && !current && answeredQuestions.length > 0 && (
        <ul className="card home__document-list questionnaire__answers">
          {answeredQuestions.map((entry) => (
            <li key={entry.dataKey} className="home__document-row">
              <span className="home__document-name">
                <span>{entry.questionText}</span>
                <span className="home__document-type">{entry.answer}</span>
              </span>
            </li>
          ))}
        </ul>
      )}

      {checklist.length > 0 && (
        <ul className="card home__document-list questionnaire__checklist">
          {checklist.map((item) => (
            <li key={item.name} className="home__document-row">
              <span className="home__document-name">
                <span>{item.name}</span>
                <span className="home__document-type">
                  {item.relevantDocumentTypes.join(", ") || "No documents required"}
                </span>
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
};

export default TaxQuestionnaireTab;
