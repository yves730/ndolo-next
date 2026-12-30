import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";
import { describe, expect, it } from "vitest";
import { getMessageContentErrors } from "@/server/message-content";

const cases: [string, string[]][] = [
  ["", []], ["0", []], ["0000", []], ["Bonjour et bonne priere", []],
  ["06 12 34 56 78", []], ["+33612345678", []], ["003322667788", []],
  ["22 66 77 88", ["phone"]], ["222-666-777", ["phone"]],
  ["22 ** 66", ["phone"]], ["22 XX 66", ["phone"]], ["+2266", ["phone"]],
  ["2 6 7 8 9", ["bypass"]], ["1 2 3 4 5", []],
  ["un-deux", ["phone"]], ["ZERO SIX", ["phone"]], ["Z\u00c9RO SIX", ["phone"]],
  ["une", []], ["chacun deux", ["phone"]],
  ["a@example.invalid", ["email"]], ["a @ example . invalid", ["email", "bypass"]],
  ["a [ @ ] example . invalid", ["email"]], ["a ( @ ) example . invalid", ["email"]],
  ["a AROBASE example POINT invalid", ["email"]], ["a AT example DOT invalid", ["email"]],
  ["a[a]example", ["bypass"]], ["a(a)example", ["bypass"]],
  ["contacteur", ["bypass", "context"]], ["rappel", ["bypass", "context"]],
  ["WHATSAPP", ["bypass", "context"]], ["1NST4GR4M", ["context"]],
  ["MON NUM\u00c9RO", ["bypass", "context"]], ["mon\tmail", ["bypass"]],
  ["\u00c9CRIS-MOI", []], ["E\u0301CRIS-MOI", []], ["\u00c9CRIT", []],
  ["a\u00a0@\u00a0example.invalid", []], ["mon\u00a0mail", []],
  ["un\u00a0deux", []], ["un\tdeux", ["phone"]],
  ["\u0662\u0662 \u0666\u0666 \u0667\u0667 \u0668\u0668", []],
  ["a@e.c\u017f", []], ["a@e.\u0130x", []], ["\u017fignal", []],
  ["\u00c0@\u00c9.FR", ["email"]], ["a@e.\u00c6x", []],
  ["twitter", ["context"]], ["mon telephone", ["bypass", "context"]],
  ["a@gmail.invalid un deux contacte", ["email", "phone", "bypass", "context"]],
];
const labels = ["Les adresses email", "Les num\u00e9ros de t\u00e9l\u00e9phone", "Tentative de contournement", "R\u00e9f\u00e9rences"];
const types = ["email", "phone", "bypass", "context"];
const hostile = ["a".repeat(2000), "at".repeat(1000), "arobase".repeat(285),
  " ".repeat(2000), "2".repeat(2000), ".".repeat(2000),
  "a" + " ".repeat(1998) + "@", "un" + "-".repeat(1998),
  "a@" + ".".repeat(1998), "22" + "*".repeat(1996) + "a2"];

describe("regular POST content safety, without persistence", () => {
  it.each(cases)("preserves source detection for %j", (content, expected) => {
    const errors = getMessageContentErrors(content);
    expect(types.filter((_, index) => errors[0]?.includes(labels[index]))).toEqual(expected);
    expect(errors).toHaveLength(expected.length ? 2 : 0);
  });

  it("returns fixed source wording, not private matches, for both validator passes", () => {
    expect(getMessageContentErrors("private@example.invalid")).toEqual([
      "\ud83d\udce7 Les adresses email ne sont pas autoris\u00e9es dans les messages. Essayez de reformuler votre message en vous concentrant sur vos centres d'int\u00e9r\u00eat et votre foi.",
      "\ud83d\udce7 Partage d'email non autoris\u00e9 - Pour votre s\u00e9curit\u00e9, le partage d'adresses email n'est pas autoris\u00e9 dans les messages.",
    ]);
    expect(getMessageContentErrors("+2266")[0]).toContain("Pour votre s\u00e9curit\u00e9 et celle des autres membres");
    expect(getMessageContentErrors("twitter")[0]).toContain("Essayez de reformuler");
  });

  it("leaves required and Unicode maximum-length validation to the parser", () => {
    expect(getMessageContentErrors("\ud83d\ude00".repeat(2001))).toEqual([]);
  });

  it("bounds hostile 2000-character scans without truncating or changing matches", () => {
    const start = performance.now();
    for (let iteration = 0; iteration < 5; iteration++) {
      for (const content of hostile) expect(getMessageContentErrors(content)).toEqual([]);
    }
    expect(performance.now() - start).toBeLessThan(2000);
    expect(getMessageContentErrors("!".repeat(1980) + "a@example.invalid")).not.toEqual([]);
  });
});

// Independent oracle: require the unchanged PHP classes, with only framework type
// stubs. analyzeContent and the two actual error builders never call Laravel/DB.
const php = process.env.MESSAGE_CONTENT_PHP ?? "C:\\xampp\\php\\php.exe";
const sourceRoot = fileURLToPath(new URL("../../RaiNdolo/", import.meta.url));
const servicePath = `${sourceRoot}/Modules/Moderation/app/Services/ContentFilterService.php`;
const parityAvailable = existsSync(php) && existsSync(servicePath);
const probe = String.raw`
namespace Illuminate\Contracts\Validation { interface ValidationRule {} }
namespace Illuminate\Foundation\Http { class FormRequest {} }
namespace {
  require $argv[1] . '/Modules/Moderation/app/Services/ContentFilterService.php';
  require $argv[1] . '/Modules/Profile/app/Rules/NoForbiddenContent.php';
  require $argv[1] . '/Modules/Profile/app/Http/Requests/StoreMessageRequest.php';
  function app($class) { return new $class; }
  if (!extension_loaded('mbstring')) { fwrite(STDERR, 'mbstring missing'); exit(2); }
  $filter = new \Modules\Moderation\Services\ContentFilterService;
  $request = new \Modules\Profile\Http\Requests\StoreMessageRequest;
  $builder = new \ReflectionMethod($request, 'buildContentErrorMessage');
  $results = [];
  foreach (json_decode(stream_get_contents(STDIN), true, 512, JSON_THROW_ON_ERROR) as $content) {
    $analysis = $filter->analyzeContent($content);
    $errors = [];
    $rule = new \Modules\Profile\Rules\NoForbiddenContent;
    $rule->validate('content', $content, function ($message) use (&$errors) { $errors[] = $message; });
    if (!$analysis['is_clean'] && $content !== '' && $content !== '0') {
      $errors[] = $builder->invoke($request, $analysis['violations'], $filter->getSuggestions());
    }
    $results[] = $errors;
  }
  echo json_encode($results, JSON_THROW_ON_ERROR);
}`;

describe("unchanged PHP source parity (optional local PHP + sibling checkout)", () => {
  it.skipIf(!parityAvailable)("matches source errors exactly across fixtures and deterministic variations", () => {
    const fixtures = [...cases.map(([content]) => content), ...hostile];
    for (const whitespace of [" ", "\t", "\n", "\r", "\v", "\f", "\u00a0", "\u0085", "\u2003", "\ufeff"]) {
      for (const template of ["a~@~e.invalid", "a~at~e~dot~invalid", "a~arobase~e~point~invalid", "mon~mail", "un~deux", "2~6~7~8~9", "22~66~77~88"]) {
        fixtures.push(template.replaceAll("~", whitespace));
      }
    }
    for (const digit of "0123456789\u0662\uff12") {
      fixtures.push(`${digit}${digit} 66 77 88`, `+${digit}266`, `${digit} ${digit} ${digit} ${digit} ${digit}`);
    }
    for (const character of "\u00c0\u00c2\u00c4\u00c1\u00c8\u00c9\u00ca\u00cb\u00cc\u00cd\u00ce\u00cf\u00d2\u00d3\u00d4\u00d6\u00d9\u00da\u00db\u00dc\u00c7\u00d1\u0130\u017f\u212a\u00c6\u0152\u00d8\u00df") {
      fixtures.push(`${character}@e.invalid`, `a@e.${character}x`, `${character}NSTAGRAM`, `mon num${character}ro`);
    }
    for (const [content] of cases) fixtures.push(content.toUpperCase(), `!${content}!`, content.repeat(2));
    const result = spawnSync(php, ["-d", "display_errors=stderr", "-r", probe, sourceRoot], {
      input: JSON.stringify(fixtures), encoding: "utf8", timeout: 15000, maxBuffer: 4 * 1024 * 1024,
    });
    expect(result.error).toBeUndefined();
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    const expected = JSON.parse(result.stdout) as string[][];
    expect(expected).toHaveLength(fixtures.length);
    fixtures.forEach((content, index) => expect(getMessageContentErrors(content), `fixture ${index}: ${JSON.stringify(content)}`).toEqual(expected[index]));
  });
});
