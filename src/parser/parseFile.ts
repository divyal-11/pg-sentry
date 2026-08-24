import { readFile } from "fs/promises";
import { parse, loadModule } from "pgsql-parser";

let moduleLoaded = false;

/**
 * Ensures the pgsql-parser WASM module is initialized.
 * Must be called before parse() — only needs to run once.
 */
async function ensureLoaded(): Promise<void> {
  if (!moduleLoaded) {
    await loadModule();
    moduleLoaded = true;
  }
}

/**
 * Parses a .sql file into a raw AST using pgsql-parser (libpg_query).
 * This uses Postgres''s own parser compiled to WASM — not regex — so it handles
 * all SQL edge cases correctly (string literals, comments, nested parens, etc).
 *
 * The returned `stmts` array mirrors Postgres''s internal parse tree, with node
 * names matching pg source (e.g. AlterTableStmt, IndexStmt, etc).
 */
export async function parseFile(filePath: string): Promise<ParseResult> {
  await ensureLoaded();
  const sql = await readFile(filePath, "utf-8");
  // parse() returns { version, stmts: [...] }
  const result = await parse(sql) as { version: number; stmts: RawStmt[] };
  return { sql, stmts: result.stmts, filePath };
}

export interface RawStmt {
  stmt: Record<string, unknown>;
  stmt_location?: number;
  stmt_len?: number;
}

export interface ParseResult {
  filePath: string;
  sql: string;
  stmts: RawStmt[];
}
