import "server-only";
import { createConnection, type ResultSetHeader, type RowDataPacket } from "mysql2/promise";
import { mysqlConfig } from "../../scripts/mysql-config.mjs";
import { openSqliteDatabase } from "./sqlite";

export type QueryValue = string | number | bigint | null;
export type ReadDatabase = {
  dialect: "sqlite" | "mysql";
  all<T extends Record<string, unknown>>(sql: string, params?: QueryValue[]): Promise<T[]>;
};
export type WriteDatabase = ReadDatabase & {
  run(sql: string, params?: QueryValue[]): Promise<number>;
};

async function withTransaction<T>(write: boolean, work: (database: WriteDatabase) => Promise<T>, isolation: "REPEATABLE READ" | "READ COMMITTED" = "REPEATABLE READ"): Promise<T> {
  const driver = process.env.DB_CONNECTION ?? "sqlite";
  if (driver === "sqlite") {
    const database = openSqliteDatabase(!write);
    try {
      database.exec(write ? "BEGIN IMMEDIATE" : "BEGIN");
      const result = await work({
        dialect: "sqlite",
        async all<Row extends Record<string, unknown>>(sql: string, params: QueryValue[] = []) {
          return database.prepare<QueryValue[], Row>(sql).all(...params);
        },
        async run(sql: string, params: QueryValue[] = []) {
          return Number(database.prepare(sql).run(...params).changes);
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
    await connection.query(`SET TRANSACTION ISOLATION LEVEL ${isolation}, ${write ? "READ WRITE" : "READ ONLY"}`);
    await connection.query(write ? "START TRANSACTION" : "START TRANSACTION WITH CONSISTENT SNAPSHOT");
    inTransaction = true;
    const result = await work({
      dialect: "mysql",
      async all<Row extends Record<string, unknown>>(sql: string, params: QueryValue[] = []) {
        const [rows] = await connection.execute<RowDataPacket[]>(
          sql, params.map((value) => typeof value === "bigint" ? value.toString() : value),
        );
        if (!Array.isArray(rows)) throw new Error("Read query did not return rows");
        return rows as Row[];
      },
      async run(sql: string, params: QueryValue[] = []) {
        const [result] = await connection.execute<ResultSetHeader>(
          sql, params.map((value) => typeof value === "bigint" ? value.toString() : value),
        );
        return result.affectedRows;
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

export function withReadDatabase<T>(read: (database: ReadDatabase) => Promise<T>): Promise<T> {
  return withTransaction(false, read);
}

export function withWriteDatabase<T>(write: (database: WriteDatabase) => Promise<T>, isolation: "REPEATABLE READ" | "READ COMMITTED" = "REPEATABLE READ"): Promise<T> {
  return withTransaction(true, write, isolation);
}
