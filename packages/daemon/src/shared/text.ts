// Query and file-name text handling shared by search and the planner. No models: plain rules
// plus rarity weights computed from the index (see search/index.ts termWeights).

/** Safety net for very common English words. Rarity weights do most of the work. */
export const STOPWORDS: ReadonlySet<string> = new Set(
  (
    "a an and are as at be been but by can could did do does for from had has have he her his how i if in into is it " +
    "its me my mine myself of on or our out she so some that the their them then there these they this those to " +
    "up us was we were what when where which who whom why will with would you your yours " +
    "got get made make find show give need want im ive id thing things stuff like about " +
    "probably maybe perhaps little bit around roughly approximately sometime ago"
  ).split(" "),
);

/** Light English stemmer: possessives and plurals only, so "resumes" and "resume" meet. */
export function stem(w: string): string {
  let s = w.toLowerCase().replace(/'s$/, "");
  if (s.length > 4 && s.endsWith("ies")) s = s.slice(0, -3) + "y";
  else if (s.length > 4 && /(sses|xes|ches|shes|zes)$/.test(s)) s = s.slice(0, -2);
  else if (s.length > 3 && s.endsWith("s") && !/(ss|us|is)$/.test(s)) s = s.slice(0, -1);
  return s;
}

const WORD = /[\p{L}\p{N}]+/gu;

/** Lower-case words, split on anything that isn't a letter or digit. Codes like "QX7P2L" stay whole. */
export function words(s: string): string[] {
  return s.toLowerCase().match(WORD) ?? [];
}

/**
 * The searchable parts of a file or folder name: whole words plus camelCase and letter/digit
 * splits, stemmed. "Jane_s_Resume___final.pdf" -> jane, s, resume, final, pdf.
 */
export function nameParts(name: string): Set<string> {
  const out = new Set<string>();
  for (const raw of name.match(WORD) ?? []) {
    out.add(stem(raw));
    const pieces = raw.split(/(?<=\p{Ll})(?=\p{Lu})|(?<=\p{L})(?=\p{N})|(?<=\p{N})(?=\p{L})/u);
    if (pieces.length > 1) for (const p of pieces) out.add(stem(p));
  }
  return out;
}

/**
 * Query terms worth matching: stemmed, de-duplicated, single letters and stopwords removed.
 * Falls back to every word when nothing is left (a query made only of common words).
 */
export function queryTerms(q: string): string[] {
  const all = [...new Set(words(q).map(stem))];
  const kept = all.filter((t) => t.length > 1 && !STOPWORDS.has(t));
  return kept.length ? kept : all.filter((t) => t.length > 0);
}

/**
 * British/Canadian and American spellings of the same word, as an explicit list (suffix rules
 * would also turn "rise" into "rize"). Stems, so plurals of both spellings are covered.
 */
const SPELLING_PAIRS: [string, string][] = (
  "licence license|defence defense|offence offense|pretence pretense|practise practice|" +
  "centre center|theatre theater|metre meter|litre liter|fibre fiber|calibre caliber|" +
  "colour color|favour favor|favourite favorite|honour honor|labour labor|neighbour neighbor|" +
  "behaviour behavior|harbour harbor|humour humor|rumour rumor|flavour flavor|savour savor|" +
  "organise organize|organisation organization|realise realize|recognise recognize|apologise apologize|" +
  "authorise authorize|authorisation authorization|categorise categorize|summarise summarize|" +
  "analyse analyze|paralyse paralyze|catalogue catalog|dialogue dialog|programme program|" +
  "cheque check|grey gray|tyre tire|jewellery jewelry|pyjama pajama|cosy cozy|plough plow|" +
  "cancelled canceled|cancelling canceling|travelled traveled|travelling traveling|traveller traveler|" +
  "labelled labeled|modelling modeling|enrolment enrollment|fulfil fulfill|instalment installment|" +
  "judgement judgment|ageing aging|aluminium aluminum|mum mom|draught draft|manoeuvre maneuver|" +
  "paediatric pediatric|anaesthetic anesthetic|oestrogen estrogen|haemoglobin hemoglobin|" +
  "orthopaedic orthopedic|cheques checks|storey story"
)
  .split("|")
  .map((p) => p.split(" ") as [string, string]);

const VARIANTS = new Map<string, string[]>();
for (const [a, b] of SPELLING_PAIRS) {
  const [sa, sb] = [stem(a), stem(b)];
  if (sa === sb) continue;
  VARIANTS.set(sa, [...(VARIANTS.get(sa) ?? []), sb]);
  VARIANTS.set(sb, [...(VARIANTS.get(sb) ?? []), sa]);
}

/** A stemmed term and its other spellings (just the term when it has none). */
export function spellings(term: string): string[] {
  return [term, ...(VARIANTS.get(term) ?? [])];
}

/** Does a stemmed query term match a set of name parts? Exact, or prefix for longer terms, in any spelling. */
export function matchesPart(term: string, parts: Set<string>): boolean {
  for (const t of spellings(term)) {
    if (parts.has(t)) return true;
    if (t.length < 4) continue;
    for (const p of parts) if (p.startsWith(t)) return true;
  }
  return false;
}
