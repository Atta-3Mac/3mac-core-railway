// One-time data import into the DO SQLite (deploy blocker #1).
// Parses a mysqldump-style INSERT dump (data.sql), inserts rows in
// FK order (parents first, derived from PRAGMA foreign_key_list),
// in chunked transactionSync batches, idempotent by primary key
// (ON CONFLICT(pk) DO UPDATE; exact-row guard for PK-less tables).
// Verify compares per-table counts + money sums (piastres) against
// the source rows. Pure logic over the DO sql shape
// {exec(query, ...params) -> {toArray(), one()}} so the same code
// runs in the Durable Object and in local node:sqlite rehearsals.
// No endpoint exposes this: Mac3Store.importData() is internal only.

const IDENT = '"(?:[^"]|"")+"|[A-Za-z_][A-Za-z0-9_]*';

export function parseInserts(text) {
  const rows = [];
  let i = 0;
  const n = text.length;
  const skipWsAndComments = () => {
    for (;;) {
      while (i < n && /\s/.test(text[i])) i++;
      if (text.startsWith('--', i)) {
        while (i < n && text[i] !== '\n') i++;
        continue;
      }
      break;
    }
  };
  const parseValue = () => {
    skipWsAndComments();
    const c = text[i];
    if (c === "'") {
      i++;
      let out = '';
      for (;;) {
        if (i >= n) throw new Error('import: unterminated string');
        if (text[i] === "'") {
          if (text[i + 1] === "'") { out += "'"; i += 2; continue; }
          i++; return out;
        }
        out += text[i++];
      }
    }
    if ((c === 'X' || c === 'x') && text[i + 1] === "'") {
      const end = text.indexOf("'", i + 2);
      if (end < 0) throw new Error('import: unterminated blob');
      const hex = text.slice(i + 2, end);
      i = end + 1;
      const bytes = new Uint8Array(hex.length / 2);
      for (let k = 0; k < bytes.length; k++) {
        bytes[k] = parseInt(hex.slice(k * 2, k * 2 + 2), 16);
      }
      return bytes;
    }
    const m = /^[^\s,);]+/.exec(text.slice(i));
    if (!m) throw new Error(`import: bad value at ${i}`);
    i += m[0].length;
    if (/^NULL$/i.test(m[0])) return null;
    if (/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(m[0])) {
      return Number(m[0]);
    }
    throw new Error(`import: unsupported literal ${m[0]}`);
  };

  for (;;) {
    skipWsAndComments();
    if (i >= n) break;
    // Dump framing statements are skipped, anything else is loud.
    const frame = /^(PRAGMA[^;]*|BEGIN|COMMIT|END)\s*;/i.exec(text.slice(i));
    if (frame) { i += frame[0].length; continue; }
    const head = new RegExp(
      `^INSERT\\s+INTO\\s+(${IDENT})\\s*\\(([^)]*)\\)\\s*VALUES\\s*`, 'i',
    ).exec(text.slice(i));
    if (!head) {
      throw new Error(
        `import: unsupported statement at ${i}: ${text.slice(i, i + 40)}`);
    }
    i += head[0].length;
    const table = head[1].replace(/^"|"$/g, '').replace(/""/g, '"');
    const columns = head[2].split(',').map((s) =>
      s.trim().replace(/^"|"$/g, '').replace(/""/g, '"'));
    for (;;) {
      skipWsAndComments();
      if (text[i] !== '(') throw new Error(`import: expected ( at ${i}`);
      i++;
      const values = [];
      for (;;) {
        values.push(parseValue());
        skipWsAndComments();
        if (text[i] === ',') { i++; continue; }
        if (text[i] === ')') { i++; break; }
        throw new Error(`import: expected , or ) at ${i}`);
      }
      if (values.length !== columns.length) {
        throw new Error(
          `import: ${table} has ${columns.length} columns, ` +
          `row has ${values.length} values`);
      }
      rows.push({ table, columns, values });
      skipWsAndComments();
      if (text[i] === ',') { i++; continue; }
      if (text[i] === ';') { i++; break; }
      throw new Error(`import: expected , or ; at ${i}`);
    }
  }
  return rows;
}

function tableInfo(sql, table) {
  return sql.exec(`PRAGMA table_info("${table}")`).toArray();
}

// Parents before children among `tables`; FK cycles/self-refs fall
// back to alphabetical for the remaining tables.
export function fkOrder(sql, tables) {
  const wanted = new Set(tables);
  const parents = new Map([...wanted].map((t) => [t, new Set()]));
  for (const t of wanted) {
    for (const fk of sql.exec(`PRAGMA foreign_key_list("${t}")`).toArray()) {
      if (fk.table !== t && wanted.has(fk.table)) parents.get(t).add(fk.table);
    }
  }
  const order = [];
  const done = new Set();
  while (order.length < wanted.size) {
    const ready = [...wanted]
      .filter((t) => !done.has(t) &&
        [...parents.get(t)].every((p) => done.has(p)))
      .sort();
    const next = ready.length ? ready
      : [...wanted].filter((t) => !done.has(t)).sort().slice(0, 1);
    for (const t of next) { order.push(t); done.add(t); }
  }
  return order;
}

function insertSql(table, columns, pkCols) {
  const cols = columns.map((c) => `"${c}"`).join(',');
  const marks = columns.map(() => '?').join(',');
  if (!pkCols.length) {
    // PK-less table (only fails in this schema): legitimate exact
    // duplicates exist (160 source rows, 145 unique), so idempotency
    // is snapshot-replace — importData deletes the table inside the
    // first batch transaction, then plain inserts.
    return `INSERT INTO "${table}" (${cols}) VALUES (${marks})`;
  }
  const nonPk = columns.filter((c) => !pkCols.includes(c));
  if (!nonPk.length) {
    return `INSERT INTO "${table}" (${cols}) VALUES (${marks}) ` +
      `ON CONFLICT(${pkCols.map((c) => `"${c}"`).join(',')}) DO NOTHING`;
  }
  const sets = nonPk.map((c) => `"${c}"=excluded."${c}"`).join(',');
  return `INSERT INTO "${table}" (${cols}) VALUES (${marks}) ` +
    `ON CONFLICT(${pkCols.map((c) => `"${c}"`).join(',')}) DO UPDATE SET ${sets}`;
}

export function importData({ sql, transactionSync }, text,
                           { batchSize = 200 } = {}) {
  const rows = parseInserts(text);
  const byTable = new Map();
  for (const r of rows) {
    if (!byTable.has(r.table)) byTable.set(r.table, []);
    byTable.get(r.table).push(r);
  }
  // Validate everything before writing anything.
  const meta = new Map();
  for (const [table, trows] of byTable) {
    const info = tableInfo(sql, table);
    if (!info.length) throw new Error(`import: unknown table ${table}`);
    const known = new Set(info.map((c) => c.name));
    for (const r of trows) {
      for (const c of r.columns) {
        if (!known.has(c)) {
          throw new Error(`import: unknown column ${table}.${c}`);
        }
      }
    }
    const pkCols = info.filter((c) => c.pk > 0)
      .sort((a, b) => a.pk - b.pk).map((c) => c.name);
    meta.set(table, { pkCols });
  }
  const order = fkOrder(sql, [...byTable.keys()]);
  let batches = 0;
  const replacedTables = [];
  for (const table of order) {
    const trows = byTable.get(table);
    const { pkCols } = meta.get(table);
    // Statement shape depends on the column list; group by it.
    const shapes = new Map();
    for (const r of trows) {
      const key = r.columns.join(',');
      if (!shapes.has(key)) shapes.set(key, []);
      shapes.get(key).push(r);
    }
    let firstBatch = true;
    for (const shapeRows of shapes.values()) {
      const stmt = insertSql(table, shapeRows[0].columns, pkCols);
      for (let s = 0; s < shapeRows.length; s += batchSize) {
        const batch = shapeRows.slice(s, s + batchSize);
        const wipe = firstBatch && !pkCols.length;
        if (wipe) replacedTables.push(table);
        firstBatch = false;
        transactionSync(() => {
          if (wipe) sql.exec(`DELETE FROM "${table}"`);
          for (const r of batch) sql.exec(stmt, ...r.values);
        });
        batches++;
      }
    }
  }
  return { rows: rows.length, tables: byTable.size, batches, order,
           replacedTables };
}

// Money columns summed in piastres, source vs DB. ledger uses
// amount*sign (signed movement); the rest are plain sums.
export const MONEY_SUMS = {
  'ledger.amount*sign': { table: 'ledger',
    expr: 'coalesce(sum(amount*sign),0)',
    of: (r) => num(r, 'amount') * (num(r, 'sign') || 1) },
  'wallets.bal': { table: 'wallets', expr: 'coalesce(sum(bal),0)',
    of: (r) => num(r, 'bal') },
  'wallet_tx.amount': { table: 'wallet_tx',
    expr: 'coalesce(sum(amount),0)', of: (r) => num(r, 'amount') },
  'fin_ledger.total': { table: 'fin_ledger',
    expr: 'coalesce(sum(total),0)', of: (r) => num(r, 'total') },
  'fin_ledger.rest_comm': { table: 'fin_ledger',
    expr: 'coalesce(sum(rest_comm),0)', of: (r) => num(r, 'rest_comm') },
  'fin_ledger.courier_net': { table: 'fin_ledger',
    expr: 'coalesce(sum(courier_net),0)',
    of: (r) => num(r, 'courier_net') },
  'orders.total': { table: 'orders', expr: 'coalesce(sum(total),0)',
    of: (r) => num(r, 'total') },
  'orders.food': { table: 'orders', expr: 'coalesce(sum(food),0)',
    of: (r) => num(r, 'food') },
  'orders.delivery': { table: 'orders',
    expr: 'coalesce(sum(delivery),0)', of: (r) => num(r, 'delivery') },
  'refunds.amount': { table: 'refunds',
    expr: 'coalesce(sum(amount),0)', of: (r) => num(r, 'amount') },
  'settlements.amount': { table: 'settlements',
    expr: 'coalesce(sum(amount),0)', of: (r) => num(r, 'amount') },
  'topups.amount': { table: 'topups', expr: 'coalesce(sum(amount),0)',
    of: (r) => num(r, 'amount') },
};
function num(row, col) {
  const idx = row.columns.indexOf(col);
  const v = idx < 0 ? 0 : row.values[idx];
  return typeof v === 'number' ? v : 0;
}

export function verifyImport({ sql }, rows) {
  const expected = new Map();
  for (const r of rows) expected.set(r.table, (expected.get(r.table) ?? 0) + 1);
  const mismatches = [];
  let totalRows = 0;
  for (const [table, want] of [...expected.entries()].sort()) {
    const got = sql.exec(`SELECT count(*) AS n FROM "${table}"`).one().n;
    totalRows += got;
    if (got !== want) mismatches.push({ table, want, got });
  }
  const money = {};
  for (const [key, spec] of Object.entries(MONEY_SUMS)) {
    const source = rows.filter((r) => r.table === spec.table)
      .reduce((acc, r) => acc + spec.of(r), 0);
    const db = sql.exec(
      `SELECT ${spec.expr} AS s FROM "${spec.table}"`).one().s;
    money[key] = { source, db };
    if (source !== db) mismatches.push({ money: key, want: source, got: db });
  }
  let fkViolations = -1;
  try {
    fkViolations = sql.exec('PRAGMA foreign_key_check').toArray().length;
    if (fkViolations) mismatches.push({ fkViolations });
  } catch { /* DO sqlite may not expose it; counts/sums still gate */ }
  let settingsKeys = 0;
  try {
    settingsKeys = sql.exec('SELECT count(*) AS n FROM settings').one().n;
  } catch {}
  return { ok: mismatches.length === 0, totalRows, money, mismatches,
           fkViolations, settingsKeys };
}
