import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";

const path = fileURLToPath(new URL("../var/recipe.sqlite", import.meta.url));
const fixture = JSON.parse(readFileSync(new URL("../tests/fixtures/public-references.json", import.meta.url), "utf8"));
const database = new Database(path, { fileMustExist: true });

try {
  database.transaction(() => {
    const tables = database.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all().map((row) => row.name);
    if (tables.includes("__ndolo_recipe_migrations")) {
      const applied = database.prepare("SELECT name FROM __ndolo_recipe_migrations WHERE name = ?").get("public-references-v1");
      if (!applied) throw new Error("Unknown recipe migration state; no changes applied.");
      console.log("Reference recipe already extended; left unchanged.");
      return;
    }

    const expected = [{ id: 7, name: "Ingenieur" }, { id: 42, name: "Architecte" }, { id: 103, name: "Medecin" }];
    if (tables.length !== 1 || tables[0] !== "professions" ||
        JSON.stringify(database.prepare("SELECT id,name FROM professions ORDER BY id").all()) !== JSON.stringify(expected)) {
      throw new Error("Not the original synthetic recipe database; no changes applied.");
    }

    for (const statement of [...fixture.schema, ...fixture.data]) database.exec(statement);
    database.exec("CREATE TABLE __ndolo_recipe_migrations (name TEXT PRIMARY KEY)");
    database.prepare("INSERT INTO __ndolo_recipe_migrations (name) VALUES (?)").run("public-references-v1");
    console.log("Extended synthetic recipe with public references; professions unchanged.");
  })();
} finally {
  database.close();
}
