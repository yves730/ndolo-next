import { closeSync, mkdirSync, openSync } from "node:fs";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";

const directory = new URL("../var/", import.meta.url);
const databasePath = fileURLToPath(new URL("recipe.sqlite", directory));
mkdirSync(directory, { recursive: true });

// Exclusive creation prevents reseeding or overwriting an existing database.
try {
  closeSync(openSync(databasePath, "wx"));
} catch (error) {
  if (error.code === "EEXIST") {
    console.log("Recipe database already exists; left unchanged.");
    process.exit(0);
  }
  throw error;
}

const database = new Database(databasePath);
try {
  database.transaction(() => {
    database.exec(`
      CREATE TABLE professions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL UNIQUE,
        created_at TEXT,
        updated_at TEXT
      );
    `);
    const insert = database.prepare("INSERT INTO professions (id, name) VALUES (?, ?)");
    insert.run(103, "Medecin");
    insert.run(42, "Architecte");
    insert.run(7, "Ingenieur");
  })();
} finally {
  database.close();
}

console.log("Created var/recipe.sqlite with synthetic professions only.");
