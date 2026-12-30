import "server-only";
import { randomUUID } from "node:crypto";
import { sqlAuthTime } from "./auth/time";
import { getMessageContentErrors } from "./message-content";
import { matchingId, withMatchContext } from "./matching-auth";
import { MatchingError } from "./matching-errors";
import { MessagingError } from "./messaging-errors";
import { parseMessageInput, type MessageInput } from "./messaging-input";

function invalid(field: string, message: string): never {
  throw new MessagingError(422, { success: false, message: "Les donnees fournies sont invalides.", errors: { [field]: [message] } });
}

export async function sendTextMessage(credential: string, input: MessageInput, now?: Date) {
  // Rebuild the public input explicitly: privileged fields never reach persistence.
  input = parseMessageInput({ match_id: input.matchId, receiver_profile_id: input.receiverProfileId,
    content: input.content, message_type: input.messageType });
  try {
    return await withMatchContext(credential, { matchId: input.matchId }, async ({ database, actor, target, match, clock }) => {
      try { matchingId(database, input.receiverProfileId); }
      catch { invalid("receiver_profile_id", "Le destinataire selectionne n'existe pas."); }
      if (input.receiverProfileId === actor.id) invalid("receiver_profile_id", "Vous ne pouvez pas vous envoyer un message a vous-meme.");
      if (!target || input.receiverProfileId !== target.id || !match ||
          (match.status !== "pending" && match.status !== "accepted")) {
        invalid("match_id", "Vous ne pouvez envoyer des messages qu'aux profils avec lesquels vous avez un match valide.");
      }
      const errors = getMessageContentErrors(input.content);
      if (errors.length) throw new MessagingError(422, { success: false, message: "Le contenu du message est invalide.", errors: { content: errors } });
      const instant = clock();
      const time = sqlAuthTime(instant);
      const serializedTime = time.replace(" ", "T") + "Z";
      const reminder = sqlAuthTime(new Date(instant.getTime() + 15 * 60 * 1000));
      const id = (value: string) => matchingId(database, value);
      await database.run(`INSERT INTO messages
        (sender_profile_id,receiver_profile_id,match_id,content,message_type,attachments,is_read,is_blocked,
         delivery_status,read_at,delivered_at,created_at,updated_at,deleted_at)
        VALUES (?,?,?,?,?,'[]',0,0,'sent',NULL,NULL,?,?,NULL)`,
      [id(actor.id), id(target.id), id(match.id), input.content, input.messageType, time, time]);
      const rows = await database.all<{ id: string; sender_profile_id: string; receiver_profile_id: string; match_id: string }>(`SELECT
        CAST(id AS CHAR) AS id, CAST(sender_profile_id AS CHAR) AS sender_profile_id,
        CAST(receiver_profile_id AS CHAR) AS receiver_profile_id, CAST(match_id AS CHAR) AS match_id
        FROM messages WHERE id=${database.dialect === "mysql" ? "LAST_INSERT_ID()" : "last_insert_rowid()"}`);
      if (rows.length !== 1) throw new Error("Message insert unavailable");
      const row = rows[0];
      const safeId = (value: string) => {
        id(value);
        const numeric = Number(value);
        if (!Number.isSafeInteger(numeric) || numeric <= 0) throw new Error("Unsafe message output identifier");
        return numeric;
      };
      const message = { id: safeId(row.id), sender_profile_id: safeId(row.sender_profile_id),
        receiver_profile_id: safeId(row.receiver_profile_id), match_id: safeId(row.match_id),
        content: input.content, message_type: input.messageType, attachments: [], is_read: false as const,
        is_blocked: false as const, delivery_status: "sent" as const, read_at: null, delivered_at: null,
        created_at: serializedTime, updated_at: serializedTime, deleted_at: null };
      // "sent" is queued, not a claim of network delivery. All events commit with the message.
      for (const type of ["broadcast", ...(target.user_id === null ? [] : ["notification", "reminder"])]) {
        await database.run(`INSERT INTO message_events
          (id,event_type,message_id,recipient_user_id,available_at,created_at,processed_at) VALUES (?,?,?,?,?,?,NULL)`,
        [randomUUID(), type, id(row.id), type === "broadcast" ? null : id(target.user_id!), type === "reminder" ? reminder : time, time]);
      }
      return { success: true as const, message, data: { id: message.id, content: message.content, is_blocked: false as const, created_at: serializedTime } };
    }, now);
  } catch (error) {
    if (error instanceof MatchingError) {
      if (error.status === 400 || error.status === 403 || error.status === 404) {
        invalid(error.status === 400 ? "receiver_profile_id" : "match_id", error.message);
      }
      throw new MessagingError(error.status, { success: false, message: error.message });
    }
    throw error;
  }
}
