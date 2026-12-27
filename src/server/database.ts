import "server-only";
import { createConnection, type RowDataPacket } from "mysql2/promise";
import { mysqlConfig } from "../../scripts/mysql-config.mjs";
import { openReadOnlySqliteDatabase } from "./sqlite";

export type QueryValue = string | number | bigint | null;
export type ReadDatabase = {
  dialect: "sqlite" | "mysql";
  all<T extends Record<string, unknown>>(sql: string, params?: QueryValue[]): Promise<T[]>;
};

export async function withReadDatabase<T>(read: (database: ReadDatabase) => Promise<T>): Promise<T> {
  const driver = process.env.DB_CONNECTION ?? "sqlite";
  if (driver === "sqlite") {
    const database = openReadOnlySqliteDatabase();
    try {
      database.exec("BEGIN");
      const result = await read({
        dialect: "sqlite",
        async all<Row extends Record<string, unknown>>(sql: string, params: QueryValue[] = []) {
          return database.prepare<QueryValue[], Row>(sql).all(...params);
        },
      });
      database.exec("COMMIT");
      return result;
    } catch (error) {
      if (database.inTransaction) database.exec("ROLLBACK");
      throw error;
    } finally {
      database.close();
    }
  }
  if (driver !== "mysql") throw new Error("Unsupported database connection");

  const connection = await createConnection({ ...mysqlConfig(), connectTimeout: 5000 });
  let inTransaction = false;
  try {
    await connection.query("SET SESSION time_zone = '+00:00'");
    await connection.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY");
    await connection.query("START TRANSACTION WITH CONSISTENT SNAPSHOT");
    inTransaction = true;
    const result = await read({
      dialect: "mysql",
      async all<Row extends Record<string, unknown>>(sql: string, params: QueryValue[] = []) {
        const [rows] = await connection.execute<RowDataPacket[]>(
          sql, params.map((value) => typeof value === "bigint" ? value.toString() : value),
        );
        if (!Array.isArray(rows)) throw new Error("Read query did not return rows");
        return rows as Row[];
      },
    });
    await connection.commit();
    inTransaction = false;
    return result;
  } catch (error) {
    if (inTransaction) await connection.rollback();
    throw error;
  } finally {
    await connection.end();
  }
}
