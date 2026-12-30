import { describe, expect, it, vi } from "vitest";
import type { QueryValue, ReadDatabase } from "../src/server/database";

vi.mock("server-only", () => ({}));
import { loadScoringProfiles, scoreDiscovery, scorePersisted, type ScoreProfile } from "../src/server/matching-score";

function profile(overrides: Partial<ScoreProfile> = {}): ScoreProfile {
  return { id: "1", interestIds: [], denominationId: null, faithLevel: null, goals: [], traitIds: [],
    educationLevel: null, maritalStatus: null, marriageIntention: null, location: null, ...overrides };
}

describe("independent matching score vectors", () => {
  it("keeps the distinct empty-profile baselines and denomination rules", () => {
    expect(scoreDiscovery(profile(), profile())).toBe(15);
    expect(scorePersisted(profile(), profile())).toBe(0);
    for (const [left, right, discovery, persisted] of [
      ["8", "8", 25, 25], ["8", "9", 0, 0], ["8", null, 15, 0], ["0", "0", 15, 0],
    ] as const) {
      expect(scoreDiscovery(profile({ denominationId: left }), profile({ denominationId: right }))).toBe(discovery);
      expect(scorePersisted(profile({ denominationId: left }), profile({ denominationId: right }))).toBe(persisted);
    }
  });

  it("uses separate full-component weights", () => {
    const full = profile({ denominationId: "2", interestIds: ["7"], traitIds: ["8"], goals: ["marriage"],
      faithLevel: "mature", educationLevel: "master", maritalStatus: "single",
      marriageIntention: "immediately", location: { city: "Paris", country: "FR" } });
    expect(scoreDiscovery(full, full)).toBe(100);
    expect(scorePersisted(full, full)).toBe(100);
    for (const [field, discovery, persisted] of [
      ["interestIds", 45, 20], ["traitIds", 15, 15], ["goals", 45, 0],
      ["educationLevel", 15, 10], ["maritalStatus", 15, 5], ["marriageIntention", 15, 5], ["location", 15, 5],
    ] as const) {
      const isolated = profile({ [field]: full[field] });
      expect(scoreDiscovery(isolated, isolated)).toBe(discovery);
      expect(scorePersisted(isolated, isolated)).toBe(persisted);
    }
  });

  it("rounds discovery components independently, including positive half ties", () => {
    const a = profile({ denominationId: "1", interestIds: ["a"], goals: ["x"] });
    const b = profile({ denominationId: "2", interestIds: ["a", "b", "c", "d"], goals: ["x", "y", "z", "w"] });
    expect(scoreDiscovery(a, b)).toBe(16); // 7.5 + 7.5, rounded separately.
    expect(scoreDiscovery(profile({ interestIds: ["a"] }), profile({ interestIds: ["a", "b", "c", "d", "e", "f", "g"] }))).toBe(19);
  });

  it("truncates only the persisted total, preserving fractional contributions", () => {
    const a = profile({ interestIds: ["a"], traitIds: ["t"], faithLevel: "new_convert", marriageIntention: "immediately" });
    const b = profile({ interestIds: ["a", "b", "c"], traitIds: ["t", "u"], faithLevel: "growing_disciple", marriageIntention: "within-6-months" });
    expect(scorePersisted(a, b)).toBe(24); // 20/3 + 7.5 + 7.5 + 2.5.
    expect(scorePersisted(profile({ faithLevel: "mature" }), profile({ faithLevel: "leader" }))).toBe(7);
    expect(scorePersisted(profile({ faithLevel: "mature", marriageIntention: "few-years" }),
      profile({ faithLevel: "leader", marriageIntention: "not-sure" }))).toBe(10);
  });

  it("preserves left-count intersections and unique unions, not set intersection", () => {
    const a = profile({ interestIds: ["x", "x"], traitIds: ["t", "t"], goals: ["g", "g"] });
    const b = profile({ interestIds: ["x"], traitIds: ["t"], goals: ["g"] });
    expect(scoreDiscovery(a, b)).toBe(100);
    expect(scoreDiscovery(b, a)).toBe(75);
    expect(scorePersisted(a, b)).toBe(70);
    expect(scorePersisted(b, a)).toBe(35);
    expect(scorePersisted(profile({ interestIds: ["x", "x", "x", "x", "x", "x"] }), b)).toBe(100);
  });

  it("is symmetric for duplicate-free inputs and does not mutate inputs", () => {
    const a = profile({ interestIds: ["1", "2"], goals: ["x"], faithLevel: "leader", location: { city: "A", country: "C" } });
    const b = profile({ interestIds: ["2", "3"], goals: ["x", "y"], faithLevel: "mature", location: { city: "B", country: "C" } });
    const before = structuredClone([a, b]);
    expect(scoreDiscovery(a, b)).toBe(50);
    expect(scoreDiscovery(b, a)).toBe(50);
    expect(scorePersisted(a, b)).toBe(16);
    expect(scorePersisted(b, a)).toBe(16);
    expect([a, b]).toEqual(before);
  });

  it.each(["new_convert", "growing_disciple", "mature", "leader"])("checks every faith distance from %s", (left) => {
    const levels = ["new_convert", "growing_disciple", "mature", "leader"];
    for (const right of [...levels, null]) {
      const distance = right === null ? Infinity : Math.abs(levels.indexOf(left) - levels.indexOf(right));
      const a = profile({ faithLevel: left });
      const b = profile({ faithLevel: right });
      expect(scoreDiscovery(a, b)).toBe(15 + (distance === 0 ? 15 : distance === 1 ? 10 : 0));
      expect(scorePersisted(a, b)).toBe(distance === 0 ? 15 : distance === 1 ? 7 : 0);
    }
  });

  it("canonicalizes only the explicit historical faith aliases", () => {
    expect(scoreDiscovery(profile({ faithLevel: "nouveau_croyant" }), profile({ faithLevel: "new_convert" }))).toBe(30);
    expect(scorePersisted(profile({ faithLevel: "en_croissance" }), profile({ faithLevel: "growing_disciple" }))).toBe(15);
    expect(() => scoreDiscovery(profile({ faithLevel: "private-invalid" }), profile())).toThrow("Invalid matching storage data");
    expect(() => scorePersisted(profile({ marriageIntention: "private-invalid" }), profile())).toThrow("Invalid matching storage data");
  });

  it("checks all intention distances rather than interpreting unknown values as equal", () => {
    const values = ["immediately", "within-6-months", "within-year", "few-years", "not-sure"];
    for (const [i, left] of values.entries()) for (const [j, right] of values.entries()) {
      expect(scorePersisted(profile({ marriageIntention: left }), profile({ marriageIntention: right })))
        .toBe(i === j ? 5 : Math.abs(i - j) === 1 ? 2 : 0);
    }
  });

  it.each([
    ["Paris", "FR", 5], ["paris", "FR", 2], ["Paris ", "FR", 2], ["Paris", "fr", 0],
    ["", "FR", 2], ["0", "FR", 2], ["Paris", "", 0], ["Paris", "0", 0],
  ])("compares exact nonempty location strings (%s/%s)", (city, country, expected) => {
    const own = profile({ location: { city: "Paris", country: "FR" } });
    expect(scorePersisted(own, profile({ location: { city, country } }))).toBe(expected);
    expect(scorePersisted(profile({ location: { city, country } }), profile({ location: { city, country } })))
      .toBe(country === "" || country === "0" ? 0 : city === "" || city === "0" ? 2 : 5);
  });
});

type Row = Record<string, unknown>;
function stored(id = "1", overrides: Row = {}): Row {
  return { id, denomination_id: null, faith_level: null, relationship_goals: null,
    education_level: null, marital_status: null, marriage_intention: null, profile_location_id: null, ...overrides };
}

function mockDatabase(read: (sql: string, params: QueryValue[]) => Row[], dialect: ReadDatabase["dialect"] = "sqlite") {
  const calls: { sql: string; params: QueryValue[] }[] = [];
  const database: ReadDatabase = { dialect, async all<T extends Row>(sql: string, params: QueryValue[] = []) {
    calls.push({ sql, params });
    return read(sql, params) as T[];
  } };
  return { database, calls };
}

describe("batched scoring hydration without a real database", () => {
  it.each(["sqlite", "mysql"] as const)("loads raw scoring columns, pivots and shared locations on %s", async (dialect) => {
    const id = "9007199254740993";
    const { database, calls } = mockDatabase((sql) => {
      if (sql.includes("FROM profiles")) return [stored(id, { denomination_id: "18446744073709551615",
        faith_level: "en_croissance", relationship_goals: '["g","g"]', profile_location_id: "32" }), stored("2", { profile_location_id: "32" })];
      if (sql.includes("FROM interest_profile")) return [{ profile_id: id, interest_id: "9007199254740995" }];
      if (sql.includes("FROM personality_trait_profile")) return [{ profile_id: id, personality_trait_id: "19" }];
      if (sql.includes("FROM profile_locations")) return [{ id: "32", city: " Paris ", country: "FR" }];
      throw new Error("Unexpected SQL");
    }, dialect);
    const result = await loadScoringProfiles(database, [id, "2", id]);
    expect(result.get(id)).toEqual(profile({ id, denominationId: "18446744073709551615", faithLevel: "growing_disciple",
      goals: [], interestIds: ["9007199254740995"], traitIds: ["19"], location: { city: " Paris ", country: "FR" } }));
    expect(result.get("2")?.location).toEqual({ city: " Paris ", country: "FR" });
    expect(calls).toHaveLength(4);
    expect(calls[0].params).toEqual(dialect === "sqlite" ? [BigInt(id), BigInt(2)] : [id, "2"]);
    expect(calls[3].params).toEqual(dialect === "sqlite" ? [BigInt(32)] : ["32"]);
    expect(calls[0].sql).not.toMatch(/gender|SELECT \*|LIMIT/i);
  });

  it("does not cap candidates and keeps every query at 256 parameters or fewer", async () => {
    const ids = Array.from({ length: 601 }, (_, i) => String(i + 1));
    const { database, calls } = mockDatabase((sql, params) => {
      if (sql.includes("FROM profiles")) return params.map((id) => stored(String(id), { profile_location_id: String(id) }));
      if (sql.includes("FROM profile_locations")) return params.map((id) => ({ id: String(id), city: "C", country: "D" }));
      return [];
    });
    expect((await loadScoringProfiles(database, ids)).size).toBe(601);
    expect(calls).toHaveLength(12);
    expect(calls.map(({ params }) => params.length)).toEqual([256, 256, 256, 256, 256, 256, 256, 256, 89, 89, 89, 89]);
    for (const { sql, params } of calls) {
      expect(sql.match(/\?/g)).toHaveLength(params.length);
      expect(sql).not.toMatch(/LIMIT/i);
    }
  });

  it.each([
    [null, null, null, null], ["", "", null, null],
    [" SINGLE ", " WITHIN-6-MONTHS ", "single", "within-6-months"],
    ["C\u00e9libataire", "Dans les 6 mois", "single", "within-6-months"],
    [" \tDivorc\u00e9(e)\r\n", " Dans l'ann\u00e9e ", "divorced", "within-year"],
    ["Veuf/Veuve", "Imm\u00e9diatement", "widowed", "immediately"],
    ["S\u00e9par\u00e9(e)", "Dans quelques ann\u00e9es", "separated", "few-years"],
    ["single", "Je ne suis pas s\u00fbr", "single", "not-sure"],
  ])("normalizes PHP custom casts %j / %j without rewriting storage", async (marital, intention, expectedMarital, expectedIntention) => {
    const row = stored("1", { marital_status: marital, marriage_intention: intention });
    const before = structuredClone(row);
    const { database } = mockDatabase((sql) => sql.includes("FROM profiles") ? [row] : []);
    expect((await loadScoringProfiles(database, ["1"])).get("1")).toEqual({
      id: "1", interestIds: [], denominationId: null, faithLevel: null, goals: [], traitIds: [],
      educationLevel: null, maritalStatus: expectedMarital, marriageIntention: expectedIntention, location: null,
    });
    expect(row).toEqual(before);
  });

  it("precomputes a full persisted score from literal legacy hydration on both profiles", async () => {
    const { database } = mockDatabase((sql) => {
      if (sql.includes("FROM profiles")) return [
        stored("1", { denomination_id: "5", faith_level: "mature", relationship_goals: '["marriage"]',
          education_level: "master", marital_status: " SINGLE ", marriage_intention: "Dans les 6 mois", profile_location_id: "9" }),
        stored("2", { denomination_id: "5", faith_level: "mature", relationship_goals: '["marriage"]',
          education_level: "master", marital_status: "C\u00e9libataire", marriage_intention: " WITHIN-6-MONTHS ", profile_location_id: "9" }),
      ];
      if (sql.includes("FROM interest_profile")) return [{ profile_id: "1", interest_id: "7" }, { profile_id: "2", interest_id: "7" }];
      if (sql.includes("FROM personality_trait_profile")) return [{ profile_id: "1", personality_trait_id: "8" }, { profile_id: "2", personality_trait_id: "8" }];
      if (sql.includes("FROM profile_locations")) return [{ id: "9", city: "City", country: "Country" }];
      throw new Error("Unexpected SQL");
    });
    const result = await loadScoringProfiles(database, ["1", "2"]);
    const expected = {
      id: "1", interestIds: ["7"], denominationId: "5", faithLevel: "mature", goals: [],
      traitIds: ["8"], educationLevel: "master", maritalStatus: "single", marriageIntention: "within-6-months",
      location: { city: "City", country: "Country" },
    };
    expect(result.get("1")).toEqual(expected);
    expect(result.get("2")).toEqual({ ...expected, id: "2" });
    // 25 denomination + 20 interests + 15 traits + 15 faith + 10 education + 5 marital + 5 intention + 5 location.
    expect(scorePersisted(result.get("1")!, result.get("2")!)).toBe(100);
  });

  it("discovery neither selects nor validates persisted-only fields and skips their relations", async () => {
    const { database, calls } = mockDatabase((sql) => {
      if (sql.includes("FROM profiles")) return [stored("1", {
        faith_level: "mature", relationship_goals: '"marriage"', education_level: "unknown-private-education",
        marital_status: "unknown-private-marital", marriage_intention: "unknown-private-intention",
        profile_location_id: "not-an-id",
      })];
      if (sql.includes("FROM interest_profile")) return [{ profile_id: "1", interest_id: "7" }];
      throw new Error("Discovery must not query traits or locations");
    });
    const result = await loadScoringProfiles(database, ["1"], "discovery");
    expect(result.get("1")).toEqual({
      id: "1", interestIds: ["7"], denominationId: null, faithLevel: "mature", goals: ["marriage"],
      traitIds: [], educationLevel: null, maritalStatus: null, marriageIntention: null, location: null,
    });
    expect(scoreDiscovery(result.get("1")!, result.get("1")!)).toBe(90);
    expect(calls).toHaveLength(2);
    for (const { sql } of calls) expect(sql).not.toMatch(/education_level|marital_status|marriage_intention|profile_location|personality_trait|country/);
  });

  it("persisted scoring does not read or validate discovery-only relationship goals", async () => {
    const { database, calls } = mockDatabase((sql) => sql.includes("FROM profiles")
      ? [stored("1", { relationship_goals: '{"legacy":true}' })] : []);
    expect((await loadScoringProfiles(database, ["1"])).get("1")?.goals).toEqual([]);
    for (const { sql } of calls) expect(sql).not.toContain("relationship_goals");
  });

  it("keeps discovery uncapped and batched with exact identifier bindings", async () => {
    const ids = Array.from({ length: 601 }, (_, index) => String(BigInt("9007199254740993") + BigInt(index)));
    const { database, calls } = mockDatabase((sql, params) => sql.includes("FROM profiles")
      ? params.map((id) => stored(String(id))) : []);
    expect((await loadScoringProfiles(database, ids, "discovery")).size).toBe(601);
    expect(calls.map(({ params }) => params.length)).toEqual([256, 256, 256, 256, 89, 89]);
    for (const { params } of calls) expect(params.every((value) => typeof value === "bigint")).toBe(true);
    expect(calls[0].params[0]).toBe(BigInt("9007199254740993"));
  });

  it("skips SQL for empty input and omits nonexistent profiles", async () => {
    const { database, calls } = mockDatabase(() => []);
    expect(await loadScoringProfiles(database, [])).toEqual(new Map());
    expect(calls).toHaveLength(0);
    expect(await loadScoringProfiles(database, ["1"])).toEqual(new Map());
  });

  it.each([
    [null, []], ["", []], ["null", []], ['""', []], ['"0"', ["0"]], ['" a,b "', [" a,b "]],
    ['["x","x",""]', ["x", "x", ""]], ["[]", []],
  ])("hydrates goals %s without splitting, trimming or deduplicating", async (raw, expected) => {
    const { database } = mockDatabase((sql) => sql.includes("FROM profiles") ? [stored("1", { relationship_goals: raw })] : []);
    expect((await loadScoringProfiles(database, ["1"], "discovery")).get("1")?.goals).toEqual(expected);
  });

  it.each(["{}", "false", "0", '["x",1]', "not-json", '"private-goal" trailing'])
    ("rejects invalid goal storage %s with no private data in the error", async (raw) => {
      const { database } = mockDatabase((sql) => sql.includes("FROM profiles") ? [stored("1", { relationship_goals: raw })] : []);
      await expect(loadScoringProfiles(database, ["1"], "discovery")).rejects.toThrow(/^Invalid matching storage data$/);
    });

  it.each(["faith_level", "education_level", "marital_status", "marriage_intention"])
    ("rejects unknown stored enum %s", async (field) => {
      const { database } = mockDatabase((sql) => sql.includes("FROM profiles") ? [stored("1", { [field]: "private-value" })] : []);
      await expect(loadScoringProfiles(database, ["1"])).rejects.toThrow(/^Invalid matching storage data$/);
    });

  it("rejects lossy numeric IDs, unsafe inputs and malformed relation rows", async () => {
    const invalidId = mockDatabase(() => [stored("1", { id: 9007199254740992 })]);
    await expect(loadScoringProfiles(invalidId.database, ["1"])).rejects.toThrow(/^Invalid matching storage data$/);
    const unused = mockDatabase(() => []);
    await expect(loadScoringProfiles(unused.database, ["1 OR 1=1"])).rejects.toThrow(/^Invalid matching storage data$/);
    expect(unused.calls).toHaveLength(0);
    const broken = mockDatabase((sql) => sql.includes("FROM profiles") ? [stored()] : [{ profile_id: "2", interest_id: "3" }]);
    await expect(loadScoringProfiles(broken.database, ["1"])).rejects.toThrow(/^Invalid matching storage data$/);
  });

  it("rejects missing/malformed locations and hides driver errors", async () => {
    for (const rows of [[], [{ id: "1", city: null, country: "FR" }]]) {
      const { database } = mockDatabase((sql) => sql.includes("FROM profiles") ? [stored("1", { profile_location_id: "1" })]
        : sql.includes("FROM profile_locations") ? rows : []);
      await expect(loadScoringProfiles(database, ["1"])).rejects.toThrow(/^Invalid matching storage data$/);
    }
    const { database } = mockDatabase(() => { throw new Error("private SQL / profile details"); });
    await expect(loadScoringProfiles(database, ["1"])).rejects.toThrow(/^Invalid matching storage data$/);
  });
});
