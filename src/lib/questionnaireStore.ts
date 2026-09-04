// Local, browser-side record of tax-questionnaire answers — placeholder
// until there's a real backend to persist them to. Keyed by user email
// in localStorage, alongside settingsStore/documentStore.

export interface AnsweredQuestion {
  dataKey: string;
  sectionName: string;
  questionText: string;
  answer: string;
  answeredAt: string;
}

function storageKey(email: string): string {
  return `april_questionnaire_answers_${email}`;
}

export function getStoredAnswers(email: string): AnsweredQuestion[] {
  try {
    const raw = localStorage.getItem(storageKey(email));
    return raw ? (JSON.parse(raw) as AnsweredQuestion[]) : [];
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
