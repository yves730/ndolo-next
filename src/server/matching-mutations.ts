import "server-only";
import { randomUUID } from "node:crypto";
import { matchingId, withMatchContext, type MatchContext, type MatchingRow } from "./matching-auth";
import { MatchingError } from "./matching-errors";
import { loadScoringProfiles, scorePersisted } from "./matching-score";
import { projectMatchRecord } from "./matching-queries";
import { sqlAuthTime } from "./auth/time";

async function pair(context: MatchContext, directed = false): Promise<MatchingRow | undefined> {
  const { database, actor, target } = context;
  const ids = [matchingId(database, actor.id), matchingId(database, target!.id)];
  const rows = await database.all<MatchingRow>(`SELECT m.*, CAST(m.id AS CHAR) AS id,
    CAST(m.profile_id AS CHAR) AS profile_id, CAST(m.matched_profile_id AS CHAR) AS matched_profile_id
    FROM user_matches m WHERE m.deleted_at IS NULL AND
    ((m.profile_id=? AND m.matched_profile_id=?)${directed ? "" : " OR (m.profile_id=? AND m.matched_profile_id=?)"})
    ORDER BY m.id ASC LIMIT 1${database.dialect === "mysql" ? " FOR UPDATE" : ""}`,
  directed ? ids : [...ids, ids[1], ids[0]]);
  return rows[0];
}

async function event(context: MatchContext, row: MatchingRow, type: "like" | "match") {
  const { database, actor, target, clock } = context;
  if (target!.user_id === null) return;
  const recipient = matchingId(database, target!.user_id);
  const matchId = matchingId(database, row.id);
  // Accounts serialize this pair. Keep the outbox unique even after decline/re-accept.
  const existing = await database.all("SELECT id FROM matching_events WHERE event_type=? AND match_id=? AND recipient_user_id=? LIMIT 1", [type, matchId, recipient]);
  if (!existing.length) await database.run(`INSERT INTO matching_events
    (id,event_type,match_id,sender_profile_id,recipient_user_id,created_at,processed_at) VALUES (?,?,?,?,?,?,NULL)`,
  [randomUUID(), type, matchId, matchingId(database, actor.id), recipient, sqlAuthTime(clock())]);
}

async function insert(context: MatchContext, status: "pending" | "declined", score: number | null): Promise<MatchingRow> {
  const { database, actor, target, clock } = context;
  const time = sqlAuthTime(clock());
  await database.run(`INSERT INTO user_matches
    (profile_id,matched_profile_id,status,match_score,created_at,updated_at) VALUES (?,?,?,?,?,?)`,
  [matchingId(database, actor.id), matchingId(database, target!.id), status, score, time, time]);
  const row = await pair(context, true);
  if (!row) throw new Error("Matching insert unavailable");
  return row;
}

export async function likeProfile(credential: string, targetProfileId: string, now?: Date) {
  return withMatchContext(credential, { profileId: targetProfileId }, async (context) => {
    const { database, actor, target, clock } = context;
    if (actor.id === target!.id) throw new MatchingError(400, { success: false, message: "Vous ne pouvez pas liker votre propre profil" });
    let row = await pair(context);
    let message = row?.profile_id === actor.id ? "Profil d\u00e9j\u00e0 lik\u00e9" : "Statut du match mis \u00e0 jour";
    let isMatch: boolean | undefined;
    if (!row || (row.profile_id === target!.id && row.status === "pending")) {
      const profiles = await loadScoringProfiles(database, [actor.id, target!.id]);
      const score = scorePersisted(profiles.get(actor.id)!, profiles.get(target!.id)!);
      if (!row) {
        row = await insert(context, "pending", score);
        await event(context, row, "like");
        message = "Profil lik\u00e9 avec succ\u00e8s";
        isMatch = false;
      } else {
        const time = sqlAuthTime(clock());
        await database.run("UPDATE user_matches SET status='accepted',match_score=?,matched_at=?,updated_at=? WHERE id=?", [score, time, time, matchingId(database, row.id)]);
        row = { ...row, status: "accepted", match_score: score, matched_at: time, updated_at: time };
        await event(context, row, "match");
        message = "C'est un match !";
        isMatch = true;
      }
    }
    if (!["pending", "accepted", "declined", "blocked"].includes(row.status)) throw new Error("Invalid matching storage data");
    matchingId(database, row.id);
    return { success: true, message, data: { status: row.status, ...(isMatch === undefined ? {} : { is_match: isMatch }) }, matched: row.status === "accepted", matchId: row.id };
  }, now);
}

export async function passProfile(credential: string, targetProfileId: string, now?: Date) {
  return withMatchContext(credential, { profileId: targetProfileId }, async (context) => {
    const { database, clock } = context;
    const row = await pair(context, true);
    if (!row) await insert(context, "declined", null);
    else {
      const time = sqlAuthTime(clock());
      await database.run("UPDATE user_matches SET status='declined',updated_at=? WHERE id=?", [time, matchingId(database, row.id)]);
    }
    return { success: true, message: "Profil pass\u00e9" };
  }, now);
}

export async function transitionMatch(credential: string, matchId: string, action: "accept" | "decline" | "block" | "unmatch", now?: Date) {
  return withMatchContext(credential, { matchId }, async (context) => {
    const { database, actor, clock } = context;
    let row = context.match!;
    const recipientOnly = action === "accept" || action === "decline";
    if ((recipientOnly && row.matched_profile_id !== actor.id) ||
        (!recipientOnly && row.profile_id !== actor.id && row.matched_profile_id !== actor.id)) {
      const verb = { accept: "accepter cette demande", decline: "refuser cette demande", block: "bloquer ce profil", unmatch: "supprimer ce match" }[action];
      throw new MatchingError(403, { success: false, message: `Vous n'\u00eates pas autoris\u00e9 \u00e0 ${verb}` });
    }
    const time = sqlAuthTime(clock());
    if (action === "unmatch") {
      await database.run("UPDATE user_matches SET deleted_at=?,updated_at=? WHERE id=?", [time, time, matchingId(database, row.id)]);
      return { success: true, message: "Match supprim\u00e9" };
    }
    let message: string;
    if (action === "accept") {
      if (row.status === "accepted") message = "Match d\u00e9j\u00e0 accept\u00e9";
      else {
        if (row.status !== "pending") throw new MatchingError(400, { success: false, message: "Cette demande ne peut plus \u00eatre accept\u00e9e" });
        await database.run("UPDATE user_matches SET status='accepted',matched_at=?,updated_at=? WHERE id=?", [time, time, matchingId(database, row.id)]);
        row = { ...row, status: "accepted", matched_at: time, updated_at: time };
        await event(context, row, "match");
        message = "C'est un match !";
      }
    } else {
      const status = action === "decline" ? "declined" : "blocked";
      await database.run("UPDATE user_matches SET status=?,updated_at=? WHERE id=?", [status, time, matchingId(database, row.id)]);
      row = { ...row, status, updated_at: time };
      message = action === "decline" ? "Demande refus\u00e9e" : "Profil bloqu\u00e9";
    }
    return { success: true, message, data: await projectMatchRecord(database, row, clock()) };
  }, now);
}
