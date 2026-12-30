import "server-only";
import { photoUrl, validatedBase } from "./auth/me-profile";
import { matchingId, withMatchContext, type MatchingRow } from "./matching-auth";
import { projectMatchRecord } from "./matching-queries";
import { MessagingError } from "./messaging-errors";

type Row = Record<string, unknown>;

function storageError(): never {
  throw new Error("Invalid messaging storage data");
}

function integer(value: unknown): number {
  if (typeof value === "number" && Number.isSafeInteger(value)) return value;
  if (typeof value === "bigint" || (typeof value === "string" && /^-?\d+$/.exec(value)?.[0] === value)) {
    const result = Number(value);
    if (Number.isSafeInteger(result)) return result;
  }
  return storageError();
}

function id(value: unknown): number {
  const result = integer(value);
  return result > 0 ? result : storageError();
}

function boolean(value: unknown): boolean {
  if (typeof value === "boolean") return value;
  const result = integer(value);
  return result === 0 ? false : result === 1 ? true : storageError();
}

function timestamp(value: unknown): string | null {
  if (value === null) return null;
  if (value instanceof Date) {
    if (!Number.isFinite(value.getTime())) return storageError();
    value = value.toISOString();
  }
  if (typeof value !== "string") return storageError();
  const parts = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(?:\.(\d{1,6}))?(Z|[+-]\d{2}:\d{2})?$/.exec(value);
  if (!parts || parts[0] !== value) return storageError();
  const local = new Date(`${parts[1]}T${parts[2]}Z`);
  if (!Number.isFinite(local.getTime()) || local.toISOString().slice(0, 19) !== `${parts[1]}T${parts[2]}`) return storageError();
  if (parts[4] && parts[4] !== "Z" && (Number(parts[4].slice(1, 3)) > 23 || Number(parts[4].slice(4, 6)) > 59)) return storageError();
  const utc = new Date(`${parts[1]}T${parts[2]}${parts[4] ?? "Z"}`);
  if (!Number.isFinite(utc.getTime())) return storageError();
  return `${utc.toISOString().slice(0, 19)}.${(parts[3] ?? "").padEnd(6, "0")}Z`;
}

export function projectHistoryMessage(row: Row) {
  if (typeof row.content !== "string" || typeof row.message_type !== "string" ||
    !["text", "image", "audio", "prayer", "verse", "system"].includes(row.message_type) || boolean(row.is_blocked)) return storageError();
  return {
    id: id(row.id), content: row.content, sender_id: id(row.sender_profile_id), receiver_id: id(row.receiver_profile_id),
    is_blocked: false as const, is_read: boolean(row.is_read), message_type: row.message_type,
    created_at: timestamp(row.created_at),
  };
}

const messageColumns = `CAST(id AS CHAR) AS id, content, CAST(sender_profile_id AS CHAR) AS sender_profile_id,
  CAST(receiver_profile_id AS CHAR) AS receiver_profile_id, is_blocked, is_read, message_type, created_at`;

function checkParticipants(row: Row, match: MatchingRow) {
  const sender = String(id(row.sender_profile_id));
  const receiver = String(id(row.receiver_profile_id));
  if (!((sender === match.profile_id && receiver === match.matched_profile_id) ||
    (sender === match.matched_profile_id && receiver === match.profile_id))) storageError();
}

export async function getHistory(credential: string, matchId: string, now?: Date) {
  return withMatchContext(credential, undefined, async ({ database, actor }) => {
    const forbidden = () => new MessagingError(403, {
      success: false, message: "Match introuvable ou vous n'\u00eates pas autoris\u00e9 \u00e0 voir cette conversation",
    });
    let key;
    try { key = matchingId(database, matchId.replace(/^0+/, "")); } catch { throw forbidden(); }
    const matches = await database.all<MatchingRow>(`SELECT CAST(id AS CHAR) AS id,
      CAST(profile_id AS CHAR) AS profile_id, CAST(matched_profile_id AS CHAR) AS matched_profile_id, status
      FROM user_matches WHERE id=? AND deleted_at IS NULL
      AND (profile_id=? OR matched_profile_id=?)`, [key, matchingId(database, actor.id), matchingId(database, actor.id)]);
    if (matches.length !== 1) throw forbidden();
    const match = matches[0];
    id(match.id); id(match.profile_id); id(match.matched_profile_id);
    const rows = await database.all<Row>(`SELECT ${messageColumns} FROM messages
      WHERE match_id=? AND deleted_at IS NULL AND is_blocked=0 ORDER BY created_at ASC, messages.id ASC`, [key]);
    return { success: true as const, messages: rows.map((row) => {
      checkParticipants(row, match);
      return projectHistoryMessage(row);
    }) };
  }, now);
}

export async function getConversations(credential: string, now?: Date) {
  return withMatchContext(credential, undefined, async ({ database, actor, clock }) => {
    const instant = clock();
    const actorId = matchingId(database, actor.id);
    const matches = await database.all<MatchingRow>(`SELECT m.*, CAST(m.id AS CHAR) AS id,
      CAST(m.profile_id AS CHAR) AS profile_id, CAST(m.matched_profile_id AS CHAR) AS matched_profile_id
      FROM user_matches m WHERE m.deleted_at IS NULL AND (m.profile_id=? OR m.matched_profile_id=?)
      AND m.status IN ('pending','accepted')`, [actorId, actorId]);
    const conversations = [];
    for (const match of matches) {
      const otherId = match.profile_id === actor.id ? match.matched_profile_id : match.profile_id;
      const peers = await database.all<Row>(`SELECT CAST(p.user_id AS CHAR) AS user_id, u.last_seen_at
        FROM profiles p LEFT JOIN users u ON u.id=p.user_id WHERE p.id=? AND p.deleted_at IS NULL`, [matchingId(database, otherId)]);
      if (!peers.length) continue;
      if (peers.length !== 1) storageError();
      const key = matchingId(database, match.id);
      const rows = await database.all<Row>(`SELECT ${messageColumns} FROM messages
        WHERE match_id=? AND deleted_at IS NULL AND is_blocked=0 ORDER BY created_at DESC, messages.id DESC LIMIT 1`, [key]);
      const latest = rows[0];
      if (!latest && match.status !== "accepted") continue;
      if (latest) checkParticipants(latest, match);
      const last = latest ? projectHistoryMessage(latest) : null;
      const counts = await database.all<Row>(`SELECT COUNT(*) AS unread_count FROM messages
        WHERE match_id=? AND receiver_profile_id=? AND deleted_at IS NULL AND is_read=0`, [key, actorId]);
      const projected = await projectMatchRecord(database, match, instant);
      const other = match.profile_id === actor.id ? projected.matchedProfile : projected.profile;
      if (!other) storageError();
      const photos = await database.all<Row>(`SELECT path FROM profile_photos WHERE profile_id=?
        ORDER BY is_main DESC, \`order\` ASC, id ASC LIMIT 1`, [matchingId(database, otherId)]);
      const lastSeen = timestamp(peers[0].last_seen_at);
      const date = last?.created_at ? new Date(last.created_at) : null;
      const isToday = date !== null && date.toISOString().slice(0, 10) === instant.toISOString().slice(0, 10);
      const yesterday = new Date(instant);
      yesterday.setUTCDate(yesterday.getUTCDate() - 1);
      const monday = new Date(instant);
      monday.setUTCHours(0, 0, 0, 0);
      monday.setUTCDate(monday.getUTCDate() - (monday.getUTCDay() + 6) % 7);
      const nextMonday = new Date(monday);
      nextMonday.setUTCDate(nextMonday.getUTCDate() + 7);
      const displayTime = !date ? "" : isToday ? date.toISOString().slice(11, 16)
        : date.toISOString().slice(0, 10) === yesterday.toISOString().slice(0, 10) ? "Yesterday"
          : date >= monday && date < nextMonday ? ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"][date.getUTCDay()]
            : `${date.toISOString().slice(8, 10)}/${date.toISOString().slice(5, 7)}/${date.toISOString().slice(0, 4)}`;
      const withPhoto = (profile: typeof projected.profile) => {
        const main = profile?.photos.find((photo) => photo.isMain);
        return profile && { ...profile, ...(main ? { photo: main } : {}) };
      };
      conversations.push({
        seconds: date ? Math.floor(date.getTime() / 1000) : 0,
        data: {
          ...projected, id: String(projected.id), profile: withPhoto(projected.profile), matchedProfile: withPhoto(projected.matchedProfile),
          user: {
            id: String(other.id), firstName: other.firstName, lastName: other.lastName,
            profileImage: photos.length ? photoUrl(photos[0].path, validatedBase(process.env.APP_URL ?? "http://localhost:3000")) : null,
            // Carbon 3's signed diffInMinutes(now()) also treats future last_seen_at as online.
            isOnline: lastSeen !== null && lastSeen > timestamp(new Date(instant.getTime() - 5 * 60 * 1000))!,
          },
          lastMessage: last?.content ?? "", content: last?.content ?? null, timestamp: displayTime,
          unreadCount: integer(counts[0]?.unread_count), isToday,
        },
      });
    }
    // Laravel's Carbon timestamp comparator discards microseconds; keep ties stable.
    conversations.sort((a, b) => b.seconds - a.seconds);
    return { success: true as const, data: conversations.map((conversation) => conversation.data) };
  }, now);
}
