import "server-only";
import { withReadOnlyDatabase } from "./sqlite";

export function listProfessions(): { id: number; name: string }[] {
  return withReadOnlyDatabase((database) => {
    const professions = database
      .prepare<[], { id: number; name: string }>(
        "SELECT id, name FROM professions ORDER BY name ASC",
      )
      .all();

    for (const profession of professions) {
      if (
        !Number.isSafeInteger(profession.id) ||
        profession.id < 1 ||
        typeof profession.name !== "string"
      ) {
        throw new Error("Invalid profession row");
      }
    }

    return professions;
  });
}
