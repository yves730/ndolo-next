import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseMessageInput } from "@/server/messaging-input";
import { MessagingError } from "@/server/messaging-errors";

const body = { match_id: "1", receiver_profile_id: "802", content: "Bonjour" };
const range = (first: number, last: number) => Array.from({ length: last - first + 1 }, (_, index) => first + index);
const trimPoints = [...new Set([
  0, ...range(0x09, 0x0d), 0x20, 0x85, 0xa0, 0x1680, ...range(0x2000, 0x200a), 0x2028, 0x2029, 0x202f, 0x205f, 0x3000,
  0xad, 0x34f, 0x61c, 0x115f, 0x1160, 0x17b4, 0x17b5, 0x180e, ...range(0x200b, 0x200f),
  ...range(0x2060, 0x2065), ...range(0x206a, 0x206f), 0x2800, 0x3164, 0xfeff, 0xffa0,
  0x1d159, ...range(0x1d173, 0x1d17a), 0xe0020,
])];
const trimCases = trimPoints.map((point) => ({ label: `U+${point.toString(16).toUpperCase()}`, character: String.fromCodePoint(point) }));

describe("message request input", () => {
  it("normalizes ASCII whitespace and leading zero IDs, and ignores all privileged fields", () => {
    expect(parseMessageInput({ ...body, match_id: " \t0001\n", receiver_profile_id: 802,
      content: "\0\v Bonjour \r\n", sender_profile_id: 999, is_blocked: true, is_read: true,
      delivery_status: "delivered", deleted_at: "2026-01-01", attachments: [], unknown: "ignored" }))
      .toEqual({ matchId: "1", receiverProfileId: "802", content: "Bonjour", messageType: "text" });
  });

  it("does not use inherited values or prototype names as defaults", () => {
    expect(parseMessageInput({ ...body, constructor: "image", toString: "audio" }).messageType).toBe("text");
    expect(() => parseMessageInput(Object.create(body))).toThrow(MessagingError);
    expect(() => parseMessageInput({ ...body, message_type: "__proto__" })).toThrow(MessagingError);
  });

  it("counts Unicode codepoints after Laravel trimming", () => {
    expect(parseMessageInput({ ...body, content: "\u{1f600}".repeat(2000) }).content).toHaveLength(4000);
    expect(() => parseMessageInput({ ...body, content: "\u{1f600}".repeat(2001) })).toThrow(MessagingError);
    expect(parseMessageInput({ ...body, content: "Bonjour" + "\u00a0".repeat(2000) }).content).toBe("Bonjour");
    for (const content of ["", " \r\n\t\0\v", "\u00a0", "\u0085\u200b\u{e0020}", null, 5, [], {}]) {
      expect(() => parseMessageInput({ ...body, content })).toThrow(MessagingError);
    }
  });

  it.each(trimCases)("trims $label at both edges of all string fields, but preserves it inside", ({ character }) => {
    expect(parseMessageInput({ match_id: `${character}0001${character}`, receiver_profile_id: `${character}00802${character}`,
      content: `${character}Bonjour${character}`, message_type: `${character}prayer${character}` }))
      .toEqual({ matchId: "1", receiverProfileId: "802", content: "Bonjour", messageType: "prayer" });
    expect(parseMessageInput({ ...body, content: `Bon${character}jour` }).content).toBe(`Bon${character}jour`);
    expect(() => parseMessageInput({ ...body, content: character.repeat(3) })).toThrow(expect.objectContaining({ status: 422 }));
  });

  it("retains emoji and nearby characters outside the Laravel trim set", () => {
    for (const character of ["\u{1f600}", "\u001c", "\u001f", "\u180f", "\u2066", "\u2067", "\u2068", "\u2069", "\u{e0001}", "\u{e0021}"]) {
      expect(parseMessageInput({ ...body, content: `${character}Bonjour${character}` }).content).toBe(`${character}Bonjour${character}`);
    }
  });

  it("rejects lone UTF-16 surrogates accepted by JSON.parse without rejecting valid pairs", () => {
    for (const content of ["\ud800", "\udfff", "a\ud800b", "\ud800\ud800", "\udc00\ud800", "\u00a0\ud800\u00a0", "\u{1f600}\ud800"]) {
      const decoded = JSON.parse(JSON.stringify({ ...body, content }));
      expect(() => parseMessageInput(decoded)).toThrow(expect.objectContaining({ status: 422 }));
    }
    for (const key of ["match_id", "receiver_profile_id", "message_type"]) {
      expect(() => parseMessageInput({ ...body, [key]: "\ud800" })).toThrow(expect.objectContaining({ status: 422 }));
    }
    expect(parseMessageInput(JSON.parse('{"match_id":"1","receiver_profile_id":"802","content":"\\ud83d\\ude00"}')).content).toBe("\u{1f600}");
  });

  it.each(["text", "prayer", "verse"])("accepts source text kind %s", (message_type) => {
    expect(parseMessageInput({ ...body, message_type }).messageType).toBe(message_type);
  });

  it.each(["image", "audio", "system", "constructor", "", null, 0])("explicitly rejects unsupported kind %s", (message_type) => {
    expect(() => parseMessageInput({ ...body, message_type })).toThrow(expect.objectContaining({
      status: 422, body: expect.objectContaining({ errors: { message_type: expect.any(Array) } }),
    }));
  });

  it.each([{ attachments: ["local.jpg"] }, { attachments: [null] }, { attachments: {} }, { attachments: null }, { attachments: "[]" }])("rejects unsupported attachments %j", ({ attachments }) => {
    expect(() => parseMessageInput({ ...body, attachments })).toThrow(expect.objectContaining({ status: 422 }));
  });

  it("validates IDs without imposing a database engine range in the parser", () => {
    for (const value of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, "000", "1e2", "+1", "1.0", "1\u00a01", true, null, {}, []]) {
      expect(() => parseMessageInput({ ...body, match_id: value })).toThrow(MessagingError);
      expect(() => parseMessageInput({ ...body, receiver_profile_id: value })).toThrow(MessagingError);
    }
    expect(parseMessageInput({ ...body, match_id: "00018446744073709551616" }).matchId).toBe("18446744073709551616");
    for (const value of [undefined, null, [], "text", 42]) expect(() => parseMessageInput(value)).toThrow(MessagingError);
  });
});

// Inline oracle copied from the official v12.76.0 constant and Str::trim branch:
// https://github.com/laravel/framework/blob/v12.76.0/src/Illuminate/Support/Str.php
// TrimStrings::transform calls Str::trim; ConvertEmptyStringsToNull maps '' to null:
// https://github.com/laravel/framework/blob/v12.76.0/src/Illuminate/Foundation/Http/Middleware/TrimStrings.php
// https://github.com/laravel/framework/blob/v12.76.0/src/Illuminate/Foundation/Http/Middleware/ConvertEmptyStringsToNull.php
const php = process.env.MESSAGE_INPUT_PHP ?? "C:\\xampp\\php\\php.exe";
const probe = String.raw`
const INVISIBLE_CHARACTERS = '\x{0009}\x{0020}\x{00A0}\x{00AD}\x{034F}\x{061C}\x{115F}\x{1160}\x{17B4}\x{17B5}\x{180E}\x{2000}\x{2001}\x{2002}\x{2003}\x{2004}\x{2005}\x{2006}\x{2007}\x{2008}\x{2009}\x{200A}\x{200B}\x{200C}\x{200D}\x{200E}\x{200F}\x{202F}\x{205F}\x{2060}\x{2061}\x{2062}\x{2063}\x{2064}\x{2065}\x{206A}\x{206B}\x{206C}\x{206D}\x{206E}\x{206F}\x{3000}\x{2800}\x{3164}\x{FEFF}\x{FFA0}\x{1D159}\x{1D173}\x{1D174}\x{1D175}\x{1D176}\x{1D177}\x{1D178}\x{1D179}\x{1D17A}\x{E0020}';
function normalize($value) {
    $trimDefaultCharacters = " \n\r\t\v\0";
    $whitespace = '[\s'.INVISIBLE_CHARACTERS.$trimDefaultCharacters.']';
    $value = preg_replace('~^'.$whitespace.'+|'.$whitespace.'(?<!'.$whitespace.$whitespace.')'.$whitespace.'*+$~u', '', $value) ?? trim($value);
    return $value === '' ? null : $value;
}
$input = json_decode(stream_get_contents(STDIN), true, 512, JSON_THROW_ON_ERROR);
$results = array_map('normalize', $input['values']);
$invalid = [];
foreach ($input['invalid_json'] as $json) {
    json_decode($json, true);
    $invalid[] = json_last_error() === JSON_ERROR_UTF16;
}
echo json_encode(['normalized' => $results, 'invalid' => $invalid], JSON_THROW_ON_ERROR);
`;

describe("official Laravel v12.76.0 PHP normalization parity", () => {
  it.skipIf(!existsSync(php))("matches the exact PHP trim regex and empty-to-null conversion", () => {
    const values = trimCases.flatMap(({ character }) => [character, `${character}Bonjour${character}`, `Bon${character}jour`]);
    values.push("Bonjour" + "\u00a0".repeat(2000), "\u{1f600}", "\u2066Bonjour\u2069", "", "\u0085\f\0");
    const invalid_json = ['"\\ud800"', '"\\udfff"', '"a\\ud800b"', '"\\udc00\\ud800"'];
    const result = spawnSync(php, ["-d", "display_errors=stderr", "-r", probe], {
      input: JSON.stringify({ values, invalid_json }), encoding: "utf8", timeout: 15000,
    });
    expect(result.error).toBeUndefined();
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    const expected = JSON.parse(result.stdout) as { normalized: (string | null)[]; invalid: boolean[] };
    expect(expected.normalized).toHaveLength(values.length);
    expect(expected.invalid).toEqual(invalid_json.map(() => true));
    values.forEach((content, index) => {
      if (expected.normalized[index] === null) {
        expect(() => parseMessageInput({ ...body, content })).toThrow(expect.objectContaining({ status: 422 }));
      } else {
        expect(parseMessageInput({ ...body, content }).content, `PHP fixture ${index}`).toBe(expected.normalized[index]);
      }
    });
  });
});
