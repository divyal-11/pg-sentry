#!/usr/bin/env node
import { Command } from "commander";
import { parseFile } from "./parser/parseFile.js";
import { extractStatements } from "./parser/extractStatements.js";

const program = new Command();

program
  .name("pgsentry")
  .description("PostgreSQL migration safety checker")
  .version("0.1.0");

program
  .command("check <pathOrFile>")
  .description("Analyze a migration file or directory for dangerous patterns")
  .option("--json", "Output findings as JSON")
  .option("--fail-on <level>", "Exit with code 1 if findings at this level or above exist", "critical")
  .option("--db-url <url>", "Postgres connection string for live table-size-aware analysis")
  .action(async (pathOrFile: string, opts: { json?: boolean; failOn?: string; dbUrl?: string }) => {
    console.log(`[pgSentry] Analyzing: ${pathOrFile}`);
    try {
      const result = await parseFile(pathOrFile);
      const stmts = extractStatements(result);
      console.log(`[pgSentry] Found ${stmts.length} DDL statement(s):`);
      for (const stmt of stmts) {
        console.log(`  Line ${stmt.line}: [${stmt.type}] table=${stmt.table}`);
      }
      console.log("\n✅ Phase 0 checkpoint: parser is working!");
    } catch (err) {
      console.error("[pgSentry] Parse error:", err);
      process.exit(1);
    }
  });

program
  .command("docs")
  .description("Print the PostgreSQL lock-mode reference table")
  .action(() => {
    // Will be filled in Phase 4 with chalk + cli-table3
    console.log("See docs/LOCK_MODES.md for the full reference.");
  });

program.parse();
