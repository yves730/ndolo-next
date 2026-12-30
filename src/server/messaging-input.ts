import { MessagingError } from "./messaging-errors";

export type MessageInput = {
  matchId: string;
  receiverProfileId: string;
  content: string;
  messageType: "text" | "prayer" | "verse";
};

// Laravel v12.76.0 Str::trim: Unicode whitespace plus INVISIBLE_CHARACTERS and NUL.
// https://github.com/laravel/framework/blob/v12.76.0/src/Illuminate/Support/Str.php
const trimCharacter = /^[\p{White_Space}\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180e\u2000-\u200f\u202f\u205f\u2060-\u2065\u206a-\u206f\u3000\u2800\u3164\ufeff\uffa0\u{1d159}\u{1d173}-\u{1d17a}\u{e0020}]$/u;

export function parseMessageInput(value: unknown): MessageInput {
  const body = value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : {};
  const errors: Record<string, string[]> = {};
  const field = (key: string) => {
    const raw = Object.hasOwn(body, key) ? body[key] : undefined;
    if (typeof raw !== "string") return raw;
    const characters = [...raw];
    // JSON.parse accepts lone surrogates that PHP json_decode rejects. Never persist them.
    if (characters.some((character) => {
      const point = character.codePointAt(0)!;
      return point >= 0xd800 && point <= 0xdfff;
    })) {
      errors[key] = ["La chaine doit contenir des caracteres Unicode valides."];
      return null;
    }
    let start = 0;
    let end = characters.length;
    while (start < end && (characters[start] === "\0" || trimCharacter.test(characters[start]))) start++;
    while (end > start && (characters[end - 1] === "\0" || trimCharacter.test(characters[end - 1]))) end--;
    const trimmed = characters.slice(start, end).join("");
    return trimmed === "" ? null : trimmed;
  };
  const identifier = (key: string) => {
    const raw = field(key);
    const digits = typeof raw === "number" && Number.isSafeInteger(raw) && raw > 0 ? String(raw) : raw;
    if (typeof digits === "string" && /^[0-9]+$/.exec(digits)?.[0] === digits) {
      const normalized = digits.replace(/^0+/, "");
      if (normalized) return normalized;
    }
    errors[key] = ["Un identifiant positif valide est requis."];
    return "";
  };
  const matchId = identifier("match_id");
  const receiverProfileId = identifier("receiver_profile_id");
  const content = field("content");
  if (typeof content !== "string" || [...content].length < 1 || [...content].length > 2000) {
    errors.content = ["Le message doit contenir entre 1 et 2000 caracteres."];
  }
  const messageType = Object.hasOwn(body, "message_type") ? field("message_type") : "text";
  if (messageType !== "text" && messageType !== "prayer" && messageType !== "verse") {
    errors.message_type = ["Seuls les messages texte, prayer et verse sont pris en charge ; les medias ne sont pas pris en charge."];
  }
  if (Object.hasOwn(body, "attachments") && (!Array.isArray(body.attachments) || body.attachments.length !== 0)) {
    errors.attachments = ["Les pieces jointes ne sont pas prises en charge pour cet envoi texte."];
  }
  if (Object.keys(errors).length) throw new MessagingError(422, { success: false, message: "Les donnees fournies sont invalides.", errors });
  return { matchId, receiverProfileId, content: content as string, messageType: messageType as MessageInput["messageType"] };
}
