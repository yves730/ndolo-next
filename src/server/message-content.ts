// ContentFilterService's regular POST rules, not its model-level sanctions.
// PCRE without /u uses ASCII whitespace/digits; JS \s would also match NBSP, etc.
const asciiPattern = (source: string) => new RegExp(source
  .replace(/\\.|\[(?:\\.|[^\]\\])*\]/g, (token) => token === "\\s"
    ? "[\\x09-\\x0d ]" : token.replaceAll("\\s", "\\x09-\\x0d "))
  .replaceAll("\\d", "[0-9]"));

const emailPatterns = [
  String.raw`[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}`,
  String.raw`[a-zA-Z0-9._%+-]+\s*@\s*[a-zA-Z0-9.-]+\s*\.\s*[a-zA-Z]{2,}`,
  String.raw`[a-zA-Z0-9._%+-]+\s*\[\s*@\s*\]\s*[a-zA-Z0-9.-]+\s*\.\s*[a-zA-Z]{2,}`,
  String.raw`[a-zA-Z0-9._%+-]+\s*\(\s*@\s*\)\s*[a-zA-Z0-9.-]+\s*\.\s*[a-zA-Z]{2,}`,
  String.raw`[a-zA-Z0-9._%+-]+\s*arobase\s*[a-zA-Z0-9.-]+\s*point\s*[a-zA-Z]{2,}`,
  String.raw`[a-zA-Z0-9._%+-]+\s*at\s*[a-zA-Z0-9.-]+\s*dot\s*[a-zA-Z]{2,}`,
].map((source) => asciiPattern(`(?<![a-zA-Z0-9._%+-])${source}`));
// Starting only at the beginning of the initial character run preserves existence
// of a match while avoiding repeated unanchored scans of the same long run.
const phonePatterns = [
  String.raw`(?:\+33|0033|0)\s*[1-9](?:[\s.-]*\d{2}){4}`,
  String.raw`(?:\+33|0033|0)\s*[1-9](?:\d{8})`,
  String.raw`(?:\+|00)[1-9]\d{1,14}`,
  String.raw`(?:\+|00)\d{1,4}\s*\d{1,14}`,
  String.raw`\d{2,4}[\s.-]\d{2,4}[\s.-]\d{2,4}[\s.-]\d{2,4}`,
  String.raw`\d{3,4}[\s.-]\d{3,4}[\s.-]\d{3,4}`,
  String.raw`\d{2,3}\s*\*+\s*\d{2,3}`,
  String.raw`\d{2,3}\s*x+\s*\d{2,3}`,
  String.raw`(?:z\u00e9ro|zero|un|deux|trois|quatre|cinq|six|sept|huit|neuf)[\s-]*(?:z\u00e9ro|zero|un|deux|trois|quatre|cinq|six|sept|huit|neuf)`,
].map(asciiPattern);
const bypassPatterns = [
  String.raw`(?<![a-zA-Z0-9])[a-zA-Z0-9]+\s+@\s+[a-zA-Z0-9]+`,
  String.raw`(?<!\d)\d+\s+\d+\s+\d+\s+\d+\s+\d+`,
  String.raw`(?<![a-zA-Z0-9])[a-zA-Z0-9]+\s*\[\s*a\s*\]\s*[a-zA-Z0-9]+`,
  String.raw`(?<![a-zA-Z0-9])[a-zA-Z0-9]+\s*\(\s*a\s*\)\s*[a-zA-Z0-9]+`,
  String.raw`(?:contacte|contact|appel|appelle|\u00e9cris|\u00e9crit|whatsapp|telegram|signal|messenger)`,
  String.raw`(?:mon\s+(?:mail|email|tel|telephone|numero|num\u00e9ro))`,
  String.raw`(?:envoie|envoi)\s+(?:moi|nous)\s+(?:ton|votre)\s+(?:mail|numero|num\u00e9ro)`,
].map(asciiPattern);
const forbiddenContext = [
  "whatsapp", "telegram", "signal", "messenger", "snapchat", "instagram",
  "facebook", "twitter", "tiktok", "linkedin", "discord", "skype",
  "gmail", "yahoo", "hotmail", "outlook", "icloud",
  "contact", "contacte", "appel", "appelle", "sms", "texto",
  "mon mail", "mon email", "mon tel", "mon numero", "mon num\u00e9ro",
  "\u00e9cris-moi", "\u00e9cris moi", "appelle-moi", "appelle moi",
];
const replacements: Record<string, string> = {
  "\u00e0": "a", "\u00e2": "a", "\u00e4": "a", "\u00e1": "a",
  "\u00e8": "e", "\u00e9": "e", "\u00ea": "e", "\u00eb": "e",
  "\u00ec": "i", "\u00ed": "i", "\u00ee": "i", "\u00ef": "i",
  "\u00f2": "o", "\u00f3": "o", "\u00f4": "o", "\u00f6": "o",
  "\u00f9": "u", "\u00fa": "u", "\u00fb": "u", "\u00fc": "u",
  "\u00e7": "c", "\u00f1": "n", "0": "o", "1": "i", "3": "e", "4": "a", "5": "s",
};
const rules = [
  { patterns: emailPatterns, score: 60,
    message: "\ud83d\udce7 Les adresses email ne sont pas autoris\u00e9es dans les messages.",
    suggestion: "\ud83d\udce7 Partage d'email non autoris\u00e9 - Pour votre s\u00e9curit\u00e9, le partage d'adresses email n'est pas autoris\u00e9 dans les messages." },
  { patterns: phonePatterns, score: 70,
    message: "\ud83d\udcf1 Les num\u00e9ros de t\u00e9l\u00e9phone ne sont pas autoris\u00e9s dans les messages.",
    suggestion: "\ud83d\udcf1 Partage de t\u00e9l\u00e9phone non autoris\u00e9 - Pour votre protection, le partage de num\u00e9ros de t\u00e9l\u00e9phone n'est pas autoris\u00e9." },
  { patterns: bypassPatterns, score: 50,
    message: "\u26a0\ufe0f Tentative de contournement des r\u00e8gles d\u00e9tect\u00e9e.",
    suggestion: "\u26a0\ufe0f Contenu suspect d\u00e9tect\u00e9 - Votre message semble contourner nos r\u00e8gles de s\u00e9curit\u00e9." },
  { patterns: [], score: 30,
    message: "\ud83d\udd12 R\u00e9f\u00e9rences \u00e0 des moyens de contact externes non autoris\u00e9es.",
    suggestion: "\ud83d\udd12 Contexte de contact d\u00e9tect\u00e9 - Votre message fait r\u00e9f\u00e9rence \u00e0 des moyens de contact externes." },
];

/** Only source content safety validation; required/Unicode length belong to the parser. */
export function getMessageContentErrors(content: string): string[] {
  // Do not use NFD, Unicode regex folding, trim, or a general leetspeak mapping.
  const normalized = content.toLowerCase().replace(/[\u00e0\u00e2\u00e4\u00e1\u00e8\u00e9\u00ea\u00eb\u00ec\u00ed\u00ee\u00ef\u00f2\u00f3\u00f4\u00f6\u00f9\u00fa\u00fb\u00fc\u00e7\u00f101345]/g, (character) => replacements[character]);
  const violations = rules.filter((rule, index) => index === 3
    ? forbiddenContext.some((keyword) => normalized.includes(keyword))
    : rule.patterns.some((pattern) => pattern.test(normalized)));
  if (!violations.length) return [];
  const suffix = violations.reduce((score, rule) => score + rule.score, 0) >= 70
    ? " Pour votre s\u00e9curit\u00e9 et celle des autres membres, utilisez notre syst\u00e8me de messagerie int\u00e9gr\u00e9."
    : " Essayez de reformuler votre message en vous concentrant sur vos centres d'int\u00e9r\u00eat et votre foi.";
  return [violations.map((rule) => rule.message).join(" ") + suffix,
    violations.map((rule) => rule.suggestion).join(" ")];
}
