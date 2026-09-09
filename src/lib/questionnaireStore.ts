// Local, browser-side record of tax-questionnaire answers — placeholder
// until there's a real backend to persist them to. Keyed by user email
// in localStorage, alongside settingsStore/documentStore.

export interface AnsweredQuestion {
  dataKey: string;
  sectionName: string;
  questionText: string;
  answer: string;
  // The exact value sent to april for this answer (a converted boolean, a
  // non-string option value, etc.) — kept alongside the display `answer`
  // label so an edit can resubmit the right type without re-deriving it,
  // and so a <select> can be pre-selected by value rather than by label.
  rawAnswer: string | number | boolean;
  // The requirement's dataCollectionOptions, if any — empty for
  // free-text/date/issue-derived answers. Kept so editing this answer
  // later can rebuild the same <select> even though april no longer
  // reports an already-answered question as "open".
  options: unknown[];
  answeredAt: string;
}

function storageKey(email: string): string {
  return `april_questionnaire_answers_${email}`;
}

export function getStoredAnswers(email: string): AnsweredQuestion[] {
  try {
    const raw = localStorage.getItem(storageKey(email));
    if (!raw) return [];
    const parsed = JSON.parse(raw) as Partial<AnsweredQuestion>[];
    // Backfill entries saved before rawAnswer/options existed.
    return parsed.map((entry) => ({
      ...entry,
      rawAnswer: entry.rawAnswer ?? entry.answer ?? "",
      options: entry.options ?? [],
    })) as AnsweredQuestion[];
  } catch {
    return [];
  }
}

export function recordAnsweredQuestion(
  email: string,
  entry: AnsweredQuestion
): AnsweredQuestion[] {
  const answers = [
    ...getStoredAnswers(email).filter((a) => a.dataKey !== entry.dataKey),
    entry,
  ];
  localStorage.setItem(storageKey(email), JSON.stringify(answers));
  return answers;
}
