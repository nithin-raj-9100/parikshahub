export interface KeyItem {
  questionNo: number;
  correctOptions: string[];
  dropped: boolean;
}

export type QuestionOutcome = 'correct' | 'wrong' | 'blank' | 'dropped';

export interface QuestionResult {
  q: number;
  outcome: QuestionOutcome;
  marks: number;
  answer?: string[];
}

export interface ScoreResult {
  raw: number;
  correct: number;
  wrong: number;
  blank: number;
  dropped: number;
  outcomes: QuestionResult[];
}

function answerFor(answers: unknown, questionNo: number): string[] {
  if (answers == null) return [];
  if (Array.isArray(answers)) {
    const value = answers[questionNo - 1];
    if (value == null || value === '') return [];
    return Array.isArray(value) ? value.map(String) : [String(value)];
  }
  if (typeof answers === 'object') {
    const record = answers as Record<string, unknown>;
    const value = record[String(questionNo)] ?? record[questionNo as unknown as string];
    if (value == null || value === '') return [];
    return Array.isArray(value) ? value.map(String) : [String(value)];
  }
  return [];
}

export function scoreAnswers(answers: unknown, items: KeyItem[]): ScoreResult {
  let correct = 0;
  let wrong = 0;
  let blank = 0;
  let dropped = 0;
  let raw = 0;
  const outcomes: QuestionResult[] = [];

  for (const item of items) {
    if (item.dropped) {
      dropped += 1;
      raw += 1;
      outcomes.push({ q: item.questionNo, outcome: 'dropped', marks: 1 });
      continue;
    }
    const selected = answerFor(answers, item.questionNo);
    if (selected.length === 0) {
      blank += 1;
      outcomes.push({ q: item.questionNo, outcome: 'blank', marks: 0, answer: [] });
      continue;
    }
    const isCorrect = selected.some((value) => item.correctOptions.includes(value));
    if (isCorrect) {
      correct += 1;
      raw += 1;
      outcomes.push({ q: item.questionNo, outcome: 'correct', marks: 1, answer: selected });
    } else {
      wrong += 1;
      raw -= 0.25;
      outcomes.push({ q: item.questionNo, outcome: 'wrong', marks: -0.25, answer: selected });
    }
  }

  return {
    raw: Math.round(raw * 100) / 100,
    correct,
    wrong,
    blank,
    dropped,
    outcomes,
  };
}
