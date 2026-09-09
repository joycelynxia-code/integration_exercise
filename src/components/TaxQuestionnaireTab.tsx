import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  analyzeReturnReadiness,
  submitReadinessAnswer,
  type AnalyzeReturnReadinessResponse,
} from "../lib/aprilApi";
import {
  getIneligibilityMessage,
  hasCreatedAprilAccount,
  recordIneligibility,
} from "../lib/accountStore";
import {
  getStoredAnswers,
  recordAnsweredQuestion,
  type AnsweredQuestion,
} from "../lib/questionnaireStore";

interface TaxQuestionnaireTabProps {
  email: string;
  // Creates the user's april account (authorizes them and sends the
  // first data-in write) — called once, when the user agrees to the
  // consent notice below. Resolves once that's done or failed.
  onConsent: () => Promise<{ success: boolean; error?: string }>;
  // Refreshes a fresh filing code and opens april's iframe — called
  // from the "You're all set!" screen once every question is answered.
  onFileTaxes: () => void;
  isFilingReady?: boolean;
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
    };

// This version of the questionnaire only covers the "about you and your
// household" part of april's onboarding flow — income, deductions,
// credits, and submission are out of scope for now, so their sections
// are filtered out entirely rather than asked about.
const IN_SCOPE_SECTION_NAMES = new Set(["Onboarding", "About you", "Household", "Spouse"]);

function inScopeSections(data: AnalyzeReturnReadinessResponse) {
  return data.returnReadiness.progressReport.sections.filter((section) =>
    IN_SCOPE_SECTION_NAMES.has(section.name)
  );
}

// april flags a hard, non-fixable eligibility failure (e.g. the user is
// under 18) as an open issue whose errorMessage says so, rather than as
// a distinct status field — so detect it the same way we read any other
// issue. Scans every section (not just the in-scope ones) since this
// can show up wherever the disqualifying field lives, and matching on
// "18 or older" rather than the exact sentence is resilient to minor
// wording differences from april's side.
function findIneligibilityMessage(
  data: AnalyzeReturnReadinessResponse
): string | null {
  for (const section of data.returnReadiness.progressReport.sections) {
    for (const issue of section.openIssues) {
      if (issue.errorMessage.toLowerCase().includes("18 or older")) {
        return issue.errorMessage;
      }
    }
  }
  return null;
}

// After submitting an answer, april may reject it and report it right
// back as an open issue on the same dataKey (e.g. an SSN that fails
// validation) instead of accepting it and moving on. Scans every
// section, not just the current one, since an issue can land somewhere
// other than where the question originated — so the current question
// stays put with april's exact error message instead of silently
// advancing past a rejected answer.
function findOpenIssueMessage(
  data: AnalyzeReturnReadinessResponse,
  dataKey: string
): string | null {
  for (const section of data.returnReadiness.progressReport.sections) {
    const issue = section.openIssues.find((i) => i.dataKey === dataKey);
    if (issue) return issue.errorMessage;
  }
  return null;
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

  for (const req of section.openRequirements) {
    if (!req.dataKey) {
      console.warn("Open requirement with no dataKey — skipping, handled in iframe", req);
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
  return items;
}

// Every dataKey currently reported as an open requirement or issue,
// across all in-scope sections — used after an edit to tell which
// previously-answered fields the backend has newly invalidated or
// re-opened as a side effect (e.g. changing state reopens county;
// changing "do you have dependents" changes which filing statuses are
// valid), as opposed to fields that are simply still settling.
function openItemDataKeys(data: AnalyzeReturnReadinessResponse): Set<string> {
  const keys = new Set<string>();
  for (const section of inScopeSections(data)) {
    for (const item of flattenSectionItems(section)) {
      keys.add(item.dataKey);
    }
  }
  return keys;
}

// The current question is always the first open item of the first
// not-yet-complete section, in the order april itself returns sections
// — not a cross-section merge, and not any custom priority of our own.
// A section counts as complete once its progress reaches 1.
function currentSectionItems(
  data: AnalyzeReturnReadinessResponse,
  answeredKeys: Set<string>
): OpenItem[] {
  for (const section of inScopeSections(data)) {
    if (section.progress === 1) continue;
    // A section can be incomplete (progress < 1) yet have nothing left we
    // can actually ask — e.g. its only remaining items have no dataKey
    // (filtered out above), or are ones we've already answered locally
    // but the backend still lists as open (answeredKeys — see its
    // declaration for why that lag/cycle happens). Either way, from the
    // user's perspective there's nothing left to do in this section, so
    // move on to the next one instead of getting stuck here forever,
    // even though a later in-scope section still has open questions.
    const items = flattenSectionItems(section).filter(
      (item) => !answeredKeys.has(item.dataKey)
    );
    if (items.length === 0) continue;
    return prioritizeDependentsGateBeforeFilingStatus(items);
  }
  return [];
}

// april sometimes returns the filing status question before the
// "do you have dependents" question within the same section, but
// filing status options (e.g. "Head of Household") depend on that
// answer — so if both are open at once, ask isHaveDependents first
// regardless of the order april gave them in. Only this specific
// dataKey jumps the queue; any other dependents-related questions
// (a dependent's name, SSN, relationship, etc.) stay in april's order.
const DEPENDENTS_GATE_DATA_KEY = "primary.basicInfo.isHaveDependents";

function isFilingStatusQuestion(item: OpenItem): boolean {
  return (
    /filing.?status/i.test(item.dataKey) ||
    (item.kind === "requirement" && /filing.?status/i.test(item.questionText))
  );
}

function prioritizeDependentsGateBeforeFilingStatus(items: OpenItem[]): OpenItem[] {
  const hasBoth =
    items.some((item) => item.dataKey === DEPENDENTS_GATE_DATA_KEY) &&
    items.some(isFilingStatusQuestion);
  if (!hasBoth) return items;
  return [...items].sort((a, b) => {
    const rank = (item: OpenItem) =>
      item.dataKey === DEPENDENTS_GATE_DATA_KEY ? 0 : isFilingStatusQuestion(item) ? 2 : 1;
    return rank(a) - rank(b);
  });
}

function humanizeDataKey(dataKey: string): string {
  const last = dataKey.split(".").pop() ?? dataKey;
  const spaced = last.replace(/([a-z0-9])([A-Z])/g, "$1 $2");
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

function isDateQuestion(texts: (string | undefined)[]): boolean {
  return texts.some(
    (text) => text != null && /birth|\bdate\b|\bdob\b/i.test(text)
  );
}

// The free-text fields worth checking for a date hint: a requirement's
// own question text, the underlying data key, or an issue's helper text.
function dateProbeTexts(item: OpenItem): (string | undefined)[] {
  return [
    item.kind === "requirement" ? item.questionText : undefined,
    item.dataKey,
    item.kind === "issue" ? item.helperText : undefined,
  ];
}

type OptionField = "value" | "optionValue" | "label" | "optionLabel";

// Looks up the first present (non-null, non-undefined) field on an
// option object, tried in the given priority order. Returns undefined
// if `option` isn't a plain object or none of the fields are present —
// callers decide how to stringify/fall back from there.
function optionField(option: unknown, ...keys: OptionField[]): unknown {
  if (option && typeof option === "object") {
    const o = option as Record<string, unknown>;
    for (const key of keys) {
      if (o[key] != null) return o[key];
    }
  }
  return undefined;
}

function optionValue(option: unknown): string {
  if (typeof option === "string") return option;
  if (option && typeof option === "object") {
    return String(optionField(option, "value", "optionValue", "label") ?? "");
  }
  return String(option);
}

function optionLabel(option: unknown): string {
  if (typeof option === "string") return option;
  if (option && typeof option === "object") {
    return String(optionField(option, "label", "optionLabel", "value") ?? "");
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
  const v = optionField(option, "value", "optionValue", "label");
  if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
    return v;
  }
  return optionValue(option);
}

const TaxQuestionnaireTab = ({
  email,
  onConsent,
  onFileTaxes,
  isFilingReady = false,
}: TaxQuestionnaireTabProps) => {
  const [readiness, setReadiness] = useState<AnalyzeReturnReadinessResponse | null>(
    null
  );
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [answer, setAnswer] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [answeredQuestions, setAnsweredQuestions] = useState<AnsweredQuestion[]>(
    () => getStoredAnswers(email)
  );
  const [consented, setConsented] = useState(() => hasCreatedAprilAccount(email));
  // Once april flags this user as ineligible (e.g. under 18), remember
  // it locally so a returning ineligible user is turned away
  // immediately from a cached flag, instead of hitting april's API
  // again just to learn the same permanent answer.
  const [ineligibleMessage, setIneligibleMessage] = useState(() =>
    getIneligibilityMessage(email)
  );
  // Set while onConsent() (authorize + first data-in) is in flight, so
  // the consent screen can show progress and disable its button.
  const [consenting, setConsenting] = useState(false);
  // Every dataKey the user has submitted an answer for in this session,
  // kept for good — never pruned once the backend catches up. Two
  // reasons: (1) the sandbox's readiness recompute lags behind a
  // data-in write, so a refetch right after submitting can still echo
  // back the question just answered; (2) some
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

  // Applies a freshly-fetched readiness response, checking it for a
  // hard eligibility failure first so the flag gets persisted (and the
  // ineligible screen shown) the moment it's ever seen — from either
  // the initial load or a subsequent answer submission.
  const applyReadiness = (data: AnalyzeReturnReadinessResponse) => {
    const message = findIneligibilityMessage(data);
    if (message) {
      recordIneligibility(email, message);
      setIneligibleMessage(message);
    }
    setReadiness(data);
  };

  // Shared by the normal "answer the current question" flow and by
  // editing a previously-answered one: derives the value to send
  // (yes/no → boolean, a selected option → its raw value, else the raw
  // text), submits it, applies the fresh readiness, and reports back
  // whether april immediately re-flagged this exact dataKey as an open
  // issue — callers decide what that means for their own state.
  const submitAnswerFor = async (dataKey: string, options: unknown[], answer: string) => {
    const selectedOption = options.find((o) => optionValue(o) === answer);
    const isYesNo = isYesNoOptions(options);
    const valueToSubmit: string | number | boolean = isYesNo
      ? answerToBoolean(answer)
      : selectedOption
        ? optionRawValue(selectedOption)
        : answer;

    // submitReadinessAnswer always follows its data-in POST with a
    // fresh analyzeReturnReadiness GET internally — apply that result
    // directly instead of issuing a second, redundant GET.
    const { readiness: freshReadiness } = await submitReadinessAnswer(dataKey, valueToSubmit);

    loadIdRef.current++; // supersede any loadReadiness() still in flight
    applyReadiness(freshReadiness);

    const issueMessage = findOpenIssueMessage(freshReadiness, dataKey);
    return {
      valueToSubmit,
      selectedOption,
      issueMessage,
      freshReadiness,
    };
  };

  const loadReadiness = async () => {
    const requestId = ++loadIdRef.current;
    setLoading(true);
    setError(null);
    try {
      const data = await analyzeReturnReadiness();
      if (loadIdRef.current !== requestId) return;
      applyReadiness(data);
    } catch (err) {
      if (loadIdRef.current !== requestId) return;
      console.error("Fetching return readiness failed", err);
      setError("Couldn't load your tax questionnaire. Please try again.");
    } finally {
      if (loadIdRef.current === requestId) setLoading(false);
    }
  };

  useEffect(() => {
    if (consented && !ineligibleMessage) loadReadiness();
  }, [consented, ineligibleMessage]);

  const handleConsent = async () => {
    setConsenting(true);
    setError(null);
    const result = await onConsent();
    setConsenting(false);
    if (result.success) {
      setConsented(true);
    } else {
      setError(
        result.error ?? "Couldn't set up your april account. Please try again."
      );
    }
  };

  const items = readiness ? currentSectionItems(readiness, answeredKeys) : [];
  const current = items[0] ?? null;

  useEffect(() => {
    setAnswer(current?.kind === "issue" ? current.prefill : "");
  }, [current?.dataKey]);

  useEffect(() => {
    // Whichever question is about to be shown next may have had its
    // options invalidated by an earlier answer without april's API
    // reflecting that in the snapshot that got us here — e.g. picking a
    // different state doesn't remove the county question, but should
    // change which counties are valid, and that change doesn't always
    // show up in the readiness snapshot returned by the state answer
    // itself. Re-fetching right before display gives april's backend one
    // more chance to have recomputed it.
    if (current && consented && !ineligibleMessage) {
      loadReadiness();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current?.dataKey]);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!current) return;
    setSubmitting(true);
    setError(null);
    try {
      const options = current.kind === "requirement" ? current.options : [];
      const { valueToSubmit, selectedOption, issueMessage } = await submitAnswerFor(
        current.dataKey,
        options,
        answer
      );

      if (issueMessage) {
        // april rejected this answer and re-flagged the same field as an
        // open issue — keep the user on this question with april's exact
        // error message instead of marking it answered and moving on.
        setError(issueMessage);
        return;
      }

      const entry: AnsweredQuestion = {
        dataKey: current.dataKey,
        sectionName: current.sectionName,
        questionText:
          current.kind === "requirement"
            ? current.questionText
            : humanizeDataKey(current.dataKey),
        answer: selectedOption ? optionLabel(selectedOption) : answer,
        rawAnswer: valueToSubmit,
        options,
        answeredAt: new Date().toISOString(),
      };

      setAnsweredKeys((prev) => new Set(prev).add(current.dataKey));
      setAnsweredQuestions(recordAnsweredQuestion(email, entry));
    } catch (err) {
      console.error("Submitting answer failed", err);
      setError("Couldn't save your answer. Please try again.");
    } finally {
      setSubmitting(false);
    }
  };

  // Inline editing of a previously-answered row. Only one row can be
  // edited at a time — editingKey is that row's dataKey.
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [editAnswer, setEditAnswer] = useState("");
  const [editSubmitting, setEditSubmitting] = useState(false);
  const [editError, setEditError] = useState<string | null>(null);

  const startEditing = (entry: AnsweredQuestion) => {
    setEditingKey(entry.dataKey);
    setEditAnswer(String(entry.rawAnswer));
    setEditError(null);
  };

  const cancelEditing = () => {
    setEditingKey(null);
    setEditAnswer("");
    setEditError(null);
  };

  const handleEditSubmit = async (entry: AnsweredQuestion, e: FormEvent) => {
    e.preventDefault();
    setEditSubmitting(true);
    setEditError(null);
    try {
      const { valueToSubmit, selectedOption, issueMessage, freshReadiness } =
        await submitAnswerFor(entry.dataKey, entry.options, editAnswer);

      if (issueMessage) {
        // Same rule as the normal flow: don't silently accept a rejected
        // edit — keep the row in edit mode with april's exact error.
        setEditError(issueMessage);
        return;
      }

      const updated: AnsweredQuestion = {
        ...entry,
        answer: selectedOption ? optionLabel(selectedOption) : editAnswer,
        rawAnswer: valueToSubmit,
        answeredAt: new Date().toISOString(),
      };
      setAnsweredQuestions(recordAnsweredQuestion(email, updated));

      // Unlike the normal forward flow (where a re-opened dataKey stays
      // permanently hidden to break backend cycles — see answeredKeys'
      // declaration), an explicit edit is a deliberate user action: if it
      // reopened or invalidated some OTHER previously-answered field
      // (e.g. this state change reopening county, or this dependents
      // change reopening filing status), un-hide that field so it
      // resurfaces as the next question to reconcile, instead of
      // silently leaving a now-stale answer in place. The edited field
      // itself stays hidden either way.
      setAnsweredKeys((prev) => {
        const stillOpen = openItemDataKeys(freshReadiness);
        const next = new Set(prev);
        for (const key of stillOpen) {
          if (key !== entry.dataKey) next.delete(key);
        }
        return next;
      });
      cancelEditing();
    } catch (err) {
      console.error("Submitting edited answer failed", err);
      setEditError("Couldn't save your change. Please try again.");
    } finally {
      setEditSubmitting(false);
    }
  };

  // A hard eligibility failure (e.g. under 18) disqualifies the user
  // entirely — check this before anything else (even the consent
  // screen), so a returning ineligible user never triggers another
  // april API call just to learn the same permanent answer again.
  if (ineligibleMessage) {
    return (
      <div className="questionnaire">
        <div className="card questionnaire__done">
          <h3>You're not eligible to file</h3>
          <p className="questionnaire__helper--error">{ineligibleMessage}</p>
        </div>
      </div>
    );
  }

  if (!consented) {
    return (
      <div className="questionnaire">
        <div className="card questionnaire__question">
          <h3>Before you start</h3>
          <p className="questionnaire__helper">
            Starting the tax questionnaire will send your answers to april and
            create an april account on your behalf. By continuing, you agree
            to sharing your data with april for tax preparation.
          </p>
          {error && <p className="home__error">{error}</p>}
          <button
            type="button"
            className="landing__cta questionnaire__submit"
            onClick={handleConsent}
            disabled={consenting}
          >
            {consenting ? "Setting up your account…" : "Agree and start questionnaire"}
          </button>
        </div>
      </div>
    );
  }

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

          {current.kind === "requirement" && current.options.length > 0 ? (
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
              type={isDateQuestion(dateProbeTexts(current)) ? "date" : "text"}
              className="home__settings-input"
              value={answer}
              onChange={(e) => setAnswer(e.target.value)}
              autoFocus
            />
          )}

          <button
            type="submit"
            className="landing__cta questionnaire__submit"
            disabled={submitting || !answer}
          >
            {submitting ? "Saving…" : "Save and continue"}
          </button>
        </form>
      )}

      {!loading && !current && sections.length > 0 && (
        <div className="card questionnaire__done">
          <h3>Intake questionnaire complete</h3>
          {/* <p>Every open question has been answered.</p> */}
          <button
            type="button"
            className="landing__cta questionnaire__submit"
            onClick={onFileTaxes}
            disabled={!isFilingReady}
          >
            {isFilingReady ? "Finish filing here" : "Setting up…"}
          </button>
        </div>
      )}

      {!loading && !current && answeredQuestions.length > 0 && (
        <ul className="card home__document-list questionnaire__answers">
          {answeredQuestions.map((entry) =>
            entry.dataKey === editingKey ? (
              <li key={entry.dataKey} className="home__document-row">
                <form
                  className="questionnaire__edit-row"
                  onSubmit={(e) => handleEditSubmit(entry, e)}
                >
                  <span className="home__document-name">{entry.questionText}</span>
                  {editError && (
                    <p className="questionnaire__helper--error">{editError}</p>
                  )}
                  {entry.options.length > 0 ? (
                    <select
                      className="home__settings-input"
                      value={editAnswer}
                      onChange={(e) => setEditAnswer(e.target.value)}
                      autoFocus
                    >
                      <option value="" disabled>
                        Choose an answer…
                      </option>
                      {entry.options.map((option, i) => (
                        <option key={i} value={optionValue(option)}>
                          {optionLabel(option)}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <input
                      type={isDateQuestion([entry.questionText, entry.dataKey]) ? "date" : "text"}
                      className="home__settings-input"
                      value={editAnswer}
                      onChange={(e) => setEditAnswer(e.target.value)}
                      autoFocus
                    />
                  )}
                  <div className="questionnaire__edit-actions">
                    <button
                      type="submit"
                      className="landing__cta questionnaire__submit"
                      disabled={editSubmitting || !editAnswer}
                    >
                      {editSubmitting ? "Saving…" : "Save"}
                    </button>
                    <button
                      type="button"
                      className="questionnaire__submit"
                      onClick={cancelEditing}
                      disabled={editSubmitting}
                    >
                      Cancel
                    </button>
                  </div>
                </form>
              </li>
            ) : (
              <li key={entry.dataKey} className="home__document-row">
                <span className="home__document-name">
                  <span>{entry.questionText}</span>
                  <span className="home__document-type">{entry.answer}</span>
                </span>
                <button
                  type="button"
                  className="questionnaire__submit"
                  onClick={() => startEditing(entry)}
                >
                  Edit
                </button>
              </li>
            )
          )}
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
