// FTS5 is what the keyword lanes of session search and memory search stand on. Node's
// bundled SQLite compiles it in from v22.16; on an older 22.x build, creating the virtual
// table answers `ERR_SQLITE_ERROR: no such module: fts5`, which reads like a corrupt
// database instead of a runtime that simply cannot do it.
/** The lowest Node whose bundled SQLite compiles FTS5 in. `package.json.engines`
 * must not claim a lower floor; `fts5.test.ts` asserts the two agree. */
export const FTS5_MIN_NODE = "22.16";

/** Creates an FTS5 virtual table, naming the Node that can when this one cannot. */
export function execFts5(db: { exec: (sql: string) => unknown }, sql: string): void {
  try {
    db.exec(sql);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (!/fts5/i.test(message)) throw err;
    throw new Error(
      `SQLite FTS5 is missing on Node ${process.version}: session and memory search need Node >= ${FTS5_MIN_NODE}.`,
    );
  }
}
