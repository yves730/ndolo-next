import "server-only";
import { withReadDatabase } from "./database";

export async function listProfessions(): Promise<{ id: number; name: string }[]> {
  return withReadDatabase(async (database) => {
    const professions = await database.all<{ id: unknown; name: unknown }>(
      `SELECT id, name FROM professions ORDER BY ${database.dialect === "mysql" ? "BINARY name" : "name"} ASC`,
    );

    return professions.map((profession) => {
      const id = typeof profession.id === "string" && /^-?[0-9]+$/.exec(profession.id)?.[0] === profession.id
        ? Number(profession.id)
        : profession.id;
      if (
        typeof id !== "number" ||
        !Number.isSafeInteger(id) ||
        id < 1 ||
        typeof profession.name !== "string"
      ) {
        throw new Error("Invalid profession row");
      }
      return { id, name: profession.name };
    });
  });
}
