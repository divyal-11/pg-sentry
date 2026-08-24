import type { ParseResult, RawStmt } from "./parseFile.js";

/**
 * Normalized representation of a DDL statement extracted from the AST.
 * Every rule in the rule engine operates on this shape.
 */
export interface ParsedStatement {
  /** The high-level statement type we care about */
  type: StatementType;
  /** The table being operated on (if applicable) */
  table: string;
  /** Columns affected (if applicable) */
  columns?: string[];
  /** Raw SQL text of the statement */
  raw: string;
  /** 1-indexed line number in the original file */
  line: number;
  /**
   * Additional metadata bag for rule-specific details
   * (e.g. whether NOT NULL or CONCURRENTLY is present)
   */
  meta: Record<string, unknown>;
}

export type StatementType =
  | "ADD_COLUMN"
  | "DROP_COLUMN"
  | "ALTER_COLUMN_TYPE"
  | "ALTER_COLUMN_SET_NOT_NULL"
  | "CREATE_INDEX"
  | "DROP_INDEX"
  | "ADD_CONSTRAINT_CHECK"
  | "ADD_CONSTRAINT_FK"
  | "RENAME_COLUMN"
  | "RENAME_TABLE"
  | "DROP_TABLE"
  | "TRUNCATE"
  | "VACUUM"
  | "SET_STATEMENT"
  | "UNKNOWN";

/**
 * Walks the AST produced by pgsql-parser and normalizes each node
 * into a ParsedStatement. This is the heart of Phase 1.
 *
 * pgsql-parser subtypes are string literals matching Postgres''s
 * AlterTableType enum (e.g. "AT_AddColumn", "AT_DropColumn").
 */
export function extractStatements(result: ParseResult): ParsedStatement[] {
  const { stmts, sql } = result;

  return stmts
    .map((stmt) => {
      const node = stmt?.stmt;
      if (!node) return null;

      const line = offsetToLine(sql, stmt.stmt_location);
      const raw = extractRawText(sql, stmt.stmt_location, stmt.stmt_len);

      return dispatchNode(node, raw, line);
    })
    .filter((s): s is ParsedStatement => s !== null);
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

function offsetToLine(sql: string, offset: number | undefined): number {
  if (!offset) return 1;
  const before = sql.slice(0, offset);
  return before.split("\n").length;
}

function extractRawText(
  sql: string,
  location: number | undefined,
  len: number | undefined
): string {
  if (location == null || len == null) return "";
  return sql.slice(location, location + len).trim();
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function dispatchNode(node: Record<string, unknown>, raw: string, line: number): ParsedStatement | null {
  if (node.AlterTableStmt) return parseAlterTable(node.AlterTableStmt as any, raw, line);
  if (node.IndexStmt) return parseIndexStmt(node.IndexStmt as any, raw, line);
  if (node.DropStmt) return parseDropStmt(node.DropStmt as any, raw, line);
  if (node.TruncateStmt) return parseTruncateStmt(node.TruncateStmt as any, raw, line);
  if (node.VacuumStmt) return parseVacuumStmt(node.VacuumStmt as any, raw, line);
  if (node.VariableSetStmt) return parseVariableSetStmt(node.VariableSetStmt as any, raw, line);
  if (node.RenameStmt) return parseRenameStmt(node.RenameStmt as any, raw, line);
  return null; // non-DDL (SELECT, INSERT, etc.) — ignored
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function parseAlterTable(n: any, raw: string, line: number): ParsedStatement | null {
  const table: string = n.relation?.relname ?? "unknown";
  const cmds: any[] = n.cmds ?? [];

  for (const cmdWrapper of cmds) {
    const cmd = cmdWrapper.AlterTableCmd;
    if (!cmd) continue;
    // pgsql-parser v15 exposes subtype as a string enum value
    const subtype: string = cmd.subtype;

    switch (subtype) {
      case "AT_AddColumn": {
        const colDef = cmd.def?.ColumnDef;
        const columns = colDef ? [colDef.colname as string] : [];
        const hasNotNull = colDef?.constraints?.some(
          (c: any) => c.Constraint?.contype === "CONSTR_NOTNULL"
        ) ?? false;
        const hasDefault = colDef?.constraints?.some(
          (c: any) => c.Constraint?.contype === "CONSTR_DEFAULT"
        ) ?? false;
        // Check if the default is a constant (A_Const) or a function call
        const defaultExpr = colDef?.constraints?.find(
          (c: any) => c.Constraint?.contype === "CONSTR_DEFAULT"
        )?.Constraint?.raw_expr;
        const isConstantDefault = defaultExpr ? "A_Const" in defaultExpr : false;
        return {
          type: "ADD_COLUMN",
          table,
          columns,
          raw,
          line,
          meta: { hasNotNull, hasDefault, isConstantDefault },
        };
      }

      case "AT_DropColumn": {
        const columns = cmd.name ? [cmd.name as string] : [];
        return { type: "DROP_COLUMN", table, columns, raw, line, meta: {} };
      }

      case "AT_AlterColumnType": {
        const columns = cmd.name ? [cmd.name as string] : [];
        const newTypeName = cmd.def?.ColumnDef?.typeName?.names
          ?.map((n: any) => n.String?.sval ?? "")
          .filter(Boolean)
          .join(".");
        return {
          type: "ALTER_COLUMN_TYPE",
          table,
          columns,
          raw,
          line,
          meta: { newTypeName },
        };
      }

      case "AT_SetNotNull": {
        return {
          type: "ALTER_COLUMN_SET_NOT_NULL",
          table,
          columns: cmd.name ? [cmd.name as string] : [],
          raw,
          line,
          meta: {},
        };
      }

      case "AT_AddConstraint": {
        const conDef = cmd.def?.Constraint;
        if (!conDef) break;

        if (conDef.contype === "CONSTR_CHECK") {
          const isNotValid = conDef.skip_validation === true;
          return {
            type: "ADD_CONSTRAINT_CHECK",
            table,
            raw,
            line,
            meta: { isNotValid, conname: conDef.conname },
          };
        }

        if (conDef.contype === "CONSTR_FOREIGN") {
          const isNotValid = conDef.skip_validation === true;
          const fkTable = conDef.pktable?.relname ?? "unknown";
          return {
            type: "ADD_CONSTRAINT_FK",
            table,
            raw,
            line,
            meta: { isNotValid, conname: conDef.conname, fkTable },
          };
        }
        break;
      }
    }
  }
  return null;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function parseIndexStmt(n: any, raw: string, line: number): ParsedStatement {
  const table: string = n.relation?.relname ?? "unknown";
  const concurrent: boolean = n.concurrent === true;
  return {
    type: "CREATE_INDEX",
    table,
    raw,
    line,
    meta: { concurrent, indexName: n.idxname },
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function parseDropStmt(n: any, raw: string, line: number): ParsedStatement {
  const removeType: string = n.removeType;
  const obj = n.objects?.[0];
  let tableName = "unknown";
  if (Array.isArray(obj)) {
    tableName = obj.map((p: any) => p.String?.sval ?? "").filter(Boolean).join(".");
  } else if (obj?.String?.sval) {
    tableName = obj.String.sval;
  } else if (obj?.List?.items) {
    tableName = obj.List.items.map((p: any) => p.String?.sval ?? "").filter(Boolean).join(".");
  }

  if (removeType === "OBJECT_INDEX") {
    return { type: "DROP_INDEX", table: tableName, raw, line, meta: {} };
  }
  return { type: "DROP_TABLE", table: tableName, raw, line, meta: {} };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function parseTruncateStmt(n: any, raw: string, line: number): ParsedStatement {
  const table: string = n.relations?.[0]?.RangeVar?.relname ?? "unknown";
  return { type: "TRUNCATE", table, raw, line, meta: {} };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function parseVacuumStmt(n: any, raw: string, line: number): ParsedStatement {
  const table: string =
    n.rels?.[0]?.VacuumRelation?.relation?.relname ?? "unknown";
  const isFull =
    n.options?.some((o: any) => o.DefElem?.defname === "full") ?? false;
  return { type: "VACUUM", table, raw, line, meta: { isFull } };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function parseVariableSetStmt(n: any, raw: string, line: number): ParsedStatement {
  return {
    type: "SET_STATEMENT",
    table: "",
    raw,
    line,
    meta: { name: n.name },
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function parseRenameStmt(n: any, raw: string, line: number): ParsedStatement {
  const table: string = n.relation?.relname ?? "unknown";
  // renameType is a string in v15 (e.g. "OBJECT_COLUMN", "OBJECT_TABLE")
  const isColumn = n.renameType === "OBJECT_COLUMN";
  return {
    type: isColumn ? "RENAME_COLUMN" : "RENAME_TABLE",
    table,
    raw,
    line,
    meta: { oldName: n.subname ?? n.relation?.relname, newName: n.newname },
  };
}
