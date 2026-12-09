import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

import ProjectNotionPage from "./Migrations/ProjectNotionPage.ts";
import StairReaderState from "./Migrations/StairReaderState.ts";

const table = "effect_sql_stair_migrations";
const legacyMigrations = [
  { id: 120, name: "StairReaderState" },
  { id: 121, name: "ProjectNotionPage" },
] as const;

export const isLegacyMigration = (row: { readonly id: number; readonly name: string }) =>
  legacyMigrations.some(({ id, name }) => row.id === id && row.name === name);

const migrations = {
  "1_StairReaderState": StairReaderState,
  "2_ProjectNotionPage": ProjectNotionPage,
};
const migrate = Migrator.make({});

export const hasPending = Effect.fn("StairMigrations.hasPending")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const exists = yield* sql`
    SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ${table}
  `;
  if (exists.length === 0) return true;
  const [row] = yield* sql<{ readonly id: number | null }>`
    SELECT MAX(migration_id) AS id FROM ${sql(table)}
  `;
  return (row?.id ?? 0) < Object.keys(migrations).length;
});

export const releaseLegacyIds = Effect.fn("StairMigrations.releaseLegacyIds")(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Released T Stair builds used T3's ledger. Leave their schema and data in place.
  yield* sql`
    DELETE FROM effect_sql_migrations
    WHERE ${sql.or(legacyMigrations.map(({ id, name }) => sql`(migration_id = ${id} AND name = ${name})`))}
  `;
});

export const run = migrate({ table, loader: Migrator.fromRecord(migrations) });
