import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import references from "./fixtures/public-references.json";
import me from "./fixtures/auth-me.json";
import { authSchema } from "./support/sanctum-schema";

vi.mock("server-only", () => ({}));

import { likeProfile, passProfile, transitionMatch } from "@/server/matching-mutations";
import { matchingId, withMatchContext } from "@/server/matching-auth";
import { UnauthenticatedError } from "@/server/auth/errors";
import * as storage from "@/server/database";

const now = new Date("2026-01-02T03:04:05.987Z");
const actor = "101|matching-actor";
const partner = "102|matching-partner";
let directory: string;
let path: string;

function db<T>(work: (database: Database.Database) => T): T {
  const database = new Database(path);
  database.pragma("foreign_keys=ON");
  try { return work(database); } finally { database.close(); }
}

function rows(table: "user_matches" | "matching_events") {
  return db((database) => database.prepare(`SELECT * FROM ${table} ORDER BY id`).all()) as Record<string, unknown>[];
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "ndolo-matching-mutations-"));
  path = join(directory, "matching.sqlite");
  vi.stubEnv("DB_CONNECTION", "sqlite");
  vi.stubEnv("DB_DATABASE", path);
  vi.stubEnv("DB_FOREIGN_KEYS", "true");
  vi.stubEnv("DB_URL", undefined);
  vi.stubEnv("APP_URL", "http://localhost:3000");
  db((database) => {
    database.exec("CREATE TABLE professions (id INTEGER PRIMARY KEY,name TEXT NOT NULL UNIQUE)");
    database.exec("INSERT INTO professions VALUES (42,'Architecte')");
    for (const sql of [...references.schema, ...authSchema.schema, ...me.sqliteSchema,
      ...references.data, ...me.data]) database.exec(sql);
    for (const [id, owner, secret] of [[101, 501, "matching-actor"], [102, 702, "matching-partner"]] as const) {
      database.prepare(`INSERT INTO personal_access_tokens
        (id,tokenable_type,tokenable_id,name,token,abilities,created_at)
        VALUES (?,?,?,'auth_token',?,'["*"]','2026-01-01 00:00:00')`)
        .run(id, "Modules\\Core\\Models\\User", owner, createHash("sha256").update(secret).digest("hex"));
    }
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

describe("bounded matching mutations", () => {
  it("keeps one directed pair, accepts a reciprocal like and queues each transition once", async () => {
    const first = await likeProfile(actor, "802", now);
    expect(first).toEqual({ success: true, message: "Profil lik\u00e9 avec succ\u00e8s", matched: false, matchId: "1", data: { status: "pending", is_match: false } });
    expect(await likeProfile(actor, "802", now)).toEqual({ success: true, message: "Profil d\u00e9j\u00e0 lik\u00e9", matched: false, matchId: "1", data: { status: "pending" } });
    expect(rows("matching_events")).toHaveLength(1);
    const reciprocal = await likeProfile(partner, "801", now);
    expect(reciprocal).toEqual({ success: true, message: "C'est un match !", matched: true, matchId: "1", data: { status: "accepted", is_match: true } });
    expect(await likeProfile(partner, "801", now)).toEqual({ success: true, message: "Statut du match mis \u00e0 jour", matched: true, matchId: "1", data: { status: "accepted" } });
    await transitionMatch(partner, "1", "accept", now);
    expect(rows("user_matches")).toHaveLength(1);
    expect(rows("matching_events")).toEqual(expect.arrayContaining([
      expect.objectContaining({ event_type: "like", sender_profile_id: 801, recipient_user_id: 702 }),
      expect.objectContaining({ event_type: "match", sender_profile_id: 802, recipient_user_id: 501 }),
    ]));
    expect(rows("matching_events")).toHaveLength(2);
  });

  it("explicit accept preserves score, enforces recipient-only, and decline can overwrite acceptance", async () => {
    await likeProfile(actor, "802", now);
    db((database) => database.exec("UPDATE user_matches SET match_score=13"));
    await expect(transitionMatch(actor, "1", "accept", now)).rejects.toMatchObject({ status: 403 });
    expect(await transitionMatch(partner, "1", "accept", now)).toMatchObject({ data: { matchScore: 13, status: "accepted", profile: { id: 801 }, matchedProfile: { id: 802 } } });
    await transitionMatch(partner, "1", "decline", now);
    expect(rows("user_matches")[0].status).toBe("declined");
    await expect(transitionMatch(partner, "1", "accept", now)).rejects.toMatchObject({ status: 400 });
    expect(rows("matching_events")).toHaveLength(2);
  });

  it("normalizes leading-zero route IDs without changing pair identity or permissions", async () => {
    const first = await likeProfile(actor, "000802", now);
    expect(first.matchId).toBe("1");
    expect((await likeProfile(partner, "000801", now)).matched).toBe(true);
    await expect(transitionMatch(actor, "0001", "accept", now)).rejects.toMatchObject({ status: 403 });
    expect(await transitionMatch(partner, "0001", "accept", now)).toMatchObject({ data: { id: 1, status: "accepted" } });
    expect(rows("user_matches")).toHaveLength(1);
    expect(rows("matching_events")).toHaveLength(2);
  });

  it("pass stays directed, overwrites blocked and accepted rows, and permits self-pass without events", async () => {
    await likeProfile(actor, "802", now);
    await transitionMatch(actor, "1", "block", now);
    expect(await passProfile(actor, "802", now)).toEqual({ success: true, message: "Profil pass\u00e9" });
    expect(rows("user_matches")[0].status).toBe("declined");
    expect(await passProfile(partner, "801", now)).toEqual({ success: true, message: "Profil pass\u00e9" });
    expect(await passProfile(actor, "801", now)).toEqual({ success: true, message: "Profil pass\u00e9" });
    expect(rows("user_matches")).toHaveLength(3);
    expect(rows("matching_events")).toHaveLength(1);
    await expect(likeProfile(actor, "801", now)).rejects.toMatchObject({ status: 400 });
  });

  it("leaves non-pending incoming records unchanged and permits pass over an accepted outgoing row", async () => {
    await likeProfile(actor, "802", now);
    await transitionMatch(partner, "1", "decline", now);
    expect(await likeProfile(partner, "801", now)).toMatchObject({ matched: false, data: { status: "declined" } });
    expect(rows("user_matches")).toHaveLength(1);
    db((database) => database.exec("UPDATE user_matches SET status='accepted'"));
    await passProfile(actor, "802", now);
    expect(rows("user_matches")[0].status).toBe("declined");
    expect(rows("matching_events")).toHaveLength(1);
  });

  it("rolls back the relation when queuing its notification fails", async () => {
    db((database) => database.exec(`CREATE TRIGGER fail_matching_event BEFORE INSERT ON matching_events
      BEGIN SELECT RAISE(ABORT, 'synthetic outbox failure'); END`));
    await expect(likeProfile(actor, "802", now)).rejects.toThrow();
    expect(rows("user_matches")).toHaveLength(0);
    expect(rows("matching_events")).toHaveLength(0);
  });

  it("does not project private profile fields for new, repeated or reciprocal likes or passes", async () => {
    db((database) => database.exec("UPDATE profiles SET date_of_birth='invalid-private-date'"));
    expect((await likeProfile(actor, "802", now)).data).toEqual({ status: "pending", is_match: false });
    expect((await likeProfile(actor, "802", now)).data).toEqual({ status: "pending" });
    expect((await likeProfile(partner, "801", now)).data).toEqual({ status: "accepted", is_match: true });
    expect(await passProfile(actor, "802", now)).toEqual({ success: true, message: "Profil pass\u00e9" });
    expect(await passProfile(partner, "801", now)).toEqual({ success: true, message: "Profil pass\u00e9" });
  });

  it("rejects corrupt stored like statuses with a generic error", async () => {
    await likeProfile(actor, "802", now);
    db((database) => database.exec("PRAGMA ignore_check_constraints=ON; UPDATE user_matches SET status='corrupt'"));
    await expect(likeProfile(actor, "802", now)).rejects.toThrow(new Error("Invalid matching storage data"));
    await expect(likeProfile(partner, "801", now)).rejects.toThrow(new Error("Invalid matching storage data"));
    expect(rows("matching_events")).toHaveLength(1);
  });

  it("normalizes legacy scoring casts without reading discovery-only goals during likes", async () => {
    db((database) => database.exec(`UPDATE profiles SET marital_status=' SINGLE ',
      marriage_intention='Dans les 6 mois',relationship_goals='{"legacy":true}'`));
    expect((await likeProfile(actor, "802", now)).data).toEqual({ status: "pending", is_match: false });
    expect((await likeProfile(partner, "801", now)).data).toEqual({ status: "accepted", is_match: true });
    expect(rows("user_matches")).toHaveLength(1);
    expect(rows("matching_events")).toHaveLength(2);
  });

  it("keeps the like matchId alias exact beyond the JSON-safe numeric range", async () => {
    const matchId = "9007199254740993";
    db((database) => database.exec(`INSERT INTO user_matches (id,profile_id,matched_profile_id,status)
      VALUES (${matchId},801,802,'accepted')`));
    const response = await likeProfile(actor, "802", now);
    expect(JSON.parse(JSON.stringify(response))).toEqual({ success: true, message: "Profil d\u00e9j\u00e0 lik\u00e9", data: { status: "accepted" }, matched: true, matchId });
  });

  it("rejects an intruder, unknown match, and unconfigured actor", async () => {
    db((database) => database.exec("INSERT INTO profiles (id,user_id) VALUES (803,NULL),(804,NULL); INSERT INTO user_matches (profile_id,matched_profile_id) VALUES (803,804)"));
    for (const action of ["accept", "decline", "block", "unmatch"] as const) {
      await expect(transitionMatch(actor, "1", action, now)).rejects.toMatchObject({ status: 403 });
    }
    await expect(transitionMatch(actor, "999", "block", now)).rejects.toMatchObject({ status: 404 });
    db((database) => database.exec("UPDATE profiles SET deleted_at='2026-01-01 00:00:00' WHERE id=801"));
    await expect(passProfile(actor, "802", now)).rejects.toMatchObject({ status: 400, body: { success: false, message: "Profil non configur\u00e9" } });
  });

  it("does not restore a soft-deleted directed row or falsely succeed after its unique conflict", async () => {
    await likeProfile(actor, "802", now);
    await transitionMatch(actor, "1", "unmatch", now);
    await expect(transitionMatch(partner, "1", "block", now)).rejects.toMatchObject({ status: 404 });
    await expect(likeProfile(actor, "802", now)).rejects.toThrow();
    await expect(passProfile(actor, "802", now)).rejects.toThrow();
    expect(rows("user_matches")).toHaveLength(1);
    expect(rows("user_matches")[0].deleted_at).not.toBeNull();
    expect(rows("matching_events")).toHaveLength(1);
  });

  it("allows an orphan target and updates activity only for the actor", async () => {
    db((database) => database.exec("UPDATE profiles SET user_id=NULL WHERE id=802"));
    const before = db((database) => database.prepare("SELECT last_seen_at FROM users WHERE id=702").get());
    await likeProfile(actor, "802", now);
    expect(rows("matching_events")).toHaveLength(0);
    expect(db((database) => database.prepare("SELECT last_seen_at FROM users WHERE id=702").get())).toEqual(before);
  });

  it("validates targets even for a preexisting relation and permits management of a soft-deleted partner", async () => {
    await likeProfile(actor, "802", now);
    db((database) => database.exec("UPDATE profiles SET deleted_at='2026-01-01 00:00:00' WHERE id=802"));
    await expect(likeProfile(actor, "802", now)).rejects.toMatchObject({ status: 404 });
    await expect(passProfile(actor, "802", now)).rejects.toMatchObject({ status: 404 });
    await expect(transitionMatch(actor, "1", "block", now)).resolves.toMatchObject({ data: { status: "blocked" } });
  });

  it("rolls back callback writes when the credential expires during work", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    db((database) => database.prepare("UPDATE personal_access_tokens SET expires_at=? WHERE id=101").run("2026-01-02 03:04:06.000000"));
    await expect(withMatchContext(actor, { profileId: "802" }, async ({ database }) => {
      await database.run("INSERT INTO user_matches (profile_id,matched_profile_id) VALUES (801,802)");
      vi.setSystemTime(new Date("2026-01-02T03:04:07Z"));
    })).rejects.toBeInstanceOf(UnauthenticatedError);
    expect(rows("user_matches")).toHaveLength(0);
  });

  it("locks participant accounts numerically before any profile or match row, even for the higher-ID actor", async () => {
    const original = storage.withWriteDatabase;
    const locked: string[] = [];
    vi.spyOn(storage, "withWriteDatabase").mockImplementation((work, isolation) => {
      expect(isolation).toBe("READ COMMITTED");
      return original((database) => work({
        ...database, dialect: "mysql",
        all: async (sql, params) => {
          if (sql.endsWith(" FOR UPDATE")) {
            if (sql.startsWith("SELECT id FROM users")) locked.push(`user:${params![0]}`);
            else if (sql.includes("FROM profiles p")) locked.push(`profile:${params![0]}`);
            else if (sql.includes("FROM user_matches")) locked.push("match");
          }
          return database.all(sql.replace(/ FOR UPDATE$/, ""), params);
        },
      }), isolation);
    });
    await passProfile(partner, "801", now);
    expect(locked.slice(0, 4)).toEqual(["user:501", "user:702", "profile:801", "profile:802"]);
    expect(locked[4]).toBe("match");
  });

  it("rechecks target ownership after participant locks rather than trusting observations", async () => {
    const original = storage.withWriteDatabase;
    let changed = false;
    vi.spyOn(storage, "withWriteDatabase").mockImplementation((work, isolation) => original((database) => work({
      ...database, dialect: "mysql",
      all: async (sql, params) => {
        if (!changed && sql.includes("FROM profiles p") && sql.endsWith(" FOR UPDATE")) {
          changed = true;
          await database.run("UPDATE profiles SET user_id=NULL WHERE id=802");
        }
        return database.all(sql.replace(/ FOR UPDATE$/, ""), params);
      },
    }), isolation));
    await expect(passProfile(actor, "802", now)).rejects.toMatchObject({ status: 409 });
    expect(rows("user_matches")).toHaveLength(0);
  });

  it("read context takes no profile or match locks and still revalidates a deleted credential", async () => {
    const original = storage.withWriteDatabase;
    const locked: string[] = [];
    vi.spyOn(storage, "withWriteDatabase").mockImplementation((work, isolation) => original((database) => work({
      ...database, dialect: "mysql",
      all: async (sql, params) => {
        if (sql.endsWith(" FOR UPDATE")) locked.push(sql);
        return database.all(sql.replace(/ FOR UPDATE$/, ""), params);
      },
    }), isolation));
    await withMatchContext(actor, undefined, async ({ actor: profile, target, match }) => {
      expect(profile.id).toBe("801");
      expect(target).toBeUndefined();
      expect(match).toBeUndefined();
    }, now);
    expect(locked.filter((sql) => sql.includes("FROM users"))).toHaveLength(1);
    expect(locked.some((sql) => sql.includes("FROM profiles") || sql.includes("FROM user_matches"))).toBe(false);
    await expect(withMatchContext(actor, undefined, async ({ database }) => {
      await database.run("DELETE FROM personal_access_tokens WHERE id=101");
    }, now)).rejects.toBeInstanceOf(UnauthenticatedError);
    expect(db((database) => database.prepare("SELECT id FROM personal_access_tokens WHERE id=101").get())).toBeDefined();
  });

  it("rejects invalid and out-of-engine IDs without numeric rounding", async () => {
    for (const id of ["0", "000", "1\n", "1e2", "9223372036854775808", "18446744073709551616"]) {
      await expect(passProfile(actor, id, now)).rejects.toMatchObject({ status: 404 });
    }
    expect(matchingId({ dialect: "sqlite" }, "9223372036854775807")).toBe(BigInt("9223372036854775807"));
    expect(matchingId({ dialect: "mysql" }, "18446744073709551615")).toBe("18446744073709551615");
    expect(() => matchingId({ dialect: "mysql" }, "18446744073709551616")).toThrow();
    await expect(passProfile(actor, "999999", now)).rejects.toMatchObject({ status: 404 });
    expect(rows("user_matches")).toHaveLength(0);
  });
});
