// Bank statement parsing — the pure half.
//
// Statements are the authoritative source: the bank has BOOKED these, which
// is why they enter the reconciliation engine at `settled`, the top of the
// confidence ladder, and upgrade whatever the phone and the email already
// recorded rather than duplicating it.
//
// ---------------------------------------------------------------------------
// WHAT IS IMPLEMENTED, AND WHY ONLY THIS
// ---------------------------------------------------------------------------
// Two published standards, implemented from their specifications:
//
//   CAMT.053  ISO 20022 bank-to-customer statement (XML). The element names
//             used here (Stmt, Ntry, Amt, CdtDbtInd, BookgDt, ValDt, NtryDtls,
//             TxDtls, RmtInf, RltdPties, AcctSvcrRef, BkTxCd) are the
//             standard's own, not a bank's invention.
//   MT940     SWIFT customer statement. The :20: :25: :28C: :60F: :61: :86:
//             :62F: record structure is the standard's.
//
// And one format-agnostic reader:
//
//   Delimited (CSV/TSV/semicolon). Columns are DETECTED and then CONFIRMED
//   BY THE USER in the preview. No bank's column layout is hardcoded.
//
// WHAT IS DELIBERATELY NOT HERE
//
// Provider-specific CSV layouts for ABN AMRO, ICS Mastercard, American
// Express or Wise. Each has its own column order, date format, decimal
// convention and description packing, and none of them is published. Writing
// one from memory would produce a parser that looks finished, passes tests
// written against the same invention, and misreads real money — the same
// trap `parse-wise-email.ts` opens by refusing.
//
// The delimited reader handles those files TODAY via the preview, where a
// person confirms which column is which. A dedicated profile per provider is
// a small, mechanical addition once a real anonymised sample exists; see
// STATEMENT_FORMATS.md for exactly what is needed.

import type { EventKind } from "./reconciliation.ts";

export type StatementFormat = "camt053" | "mt940" | "delimited" | "unknown";

/** One booked transaction, from any format. */
export type StatementTransaction = {
  /** Booking date, YYYY-MM-DD. The day the bank put it on the statement. */
  bookedOn: string;
  /** Value date when the statement carries one. */
  valueOn: string | null;
  /** Signed: negative is money out. Always in the ACCOUNT's currency. */
  amount: number;
  currency: string;
  description: string;
  counterparty: string | null;
  /**
   * The bank's own reference for this entry. When present this is the
   * strongest dedupe key there is — two statements covering overlapping
   * periods repeat it exactly.
   */
  bankRef: string | null;
  /** The original amount when the bank booked a conversion. Metadata. */
  originalAmount: number | null;
  originalCurrency: string | null;
  exchangeRate: number | null;
  /** The bank's own transaction-type code, when it supplies one. */
  typeCode: string | null;
};

/**
 * The span a statement covers.
 *
 * `source` is the part that matters, and it is why this is not just two
 * dates. A CAMT.053 or MT940 file STATES its period in its own header, so
 * "nothing happened that week" is something the bank said. A CSV states
 * nothing: the only period it can honestly claim is the span of the rows it
 * happens to contain, which says nothing about what is missing from either
 * end. Coverage built on an inferred period is a weaker claim, and the
 * dashboard says which of the two it has rather than presenting them as
 * equal.
 */
export type StatementPeriod = {
  start: string;
  end: string;
  source: "stated" | "inferred";
};

export type ParseResult =
  | { ok: true; format: StatementFormat; transactions: StatementTransaction[];
      account: { iban: string | null; currency: string | null };
      period: StatementPeriod | null }
  | { ok: false; format: StatementFormat; reason: string; detail: string };

/**
 * The span of the booking dates actually present. Used only when the file
 * states no period of its own.
 */
export function inferPeriod(
  transactions: StatementTransaction[],
): StatementPeriod | null {
  const days = transactions.map((t) => t.bookedOn).filter(Boolean).sort();
  if (!days.length) return null;
  return { start: days[0], end: days[days.length - 1], source: "inferred" };
}

// ---------------------------------------------------------------------------
// Format detection
// ---------------------------------------------------------------------------

/**
 * Which format a file is, from its own content.
 *
 * Deliberately conservative: a file that does not announce itself is
 * `unknown` and goes to the delimited reader only if it actually looks like
 * a table. Guessing a format wrong produces nonsense amounts, and nonsense
 * amounts in a preview are how someone approves a bad import.
 */
export function sniffFormat(text: string): StatementFormat {
  const head = text.slice(0, 4096);
  if (/<\s*(\w+:)?Document[\s>]/i.test(head) && /camt\.053/i.test(head)) return "camt053";
  if (/<\s*(\w+:)?BkToCstmrStmt[\s>]/i.test(head)) return "camt053";
  // MT940 always opens with a :20: transaction-reference tag, and every
  // statement carries at least one :61: line.
  if (/^\s*:20:/m.test(head) && /:61:/.test(text)) return "mt940";
  if (looksDelimited(text)) return "delimited";
  return "unknown";
}

function looksDelimited(text: string): boolean {
  const lines = text.split(/\r?\n/).filter((l) => l.trim()).slice(0, 5);
  if (lines.length < 2) return false;
  for (const d of [";", ",", "\t"]) {
    const counts = lines.map((l) => splitDelimited(l, d).length);
    // The same number of fields on every line, and more than one field.
    if (counts[0] > 1 && counts.every((c) => c === counts[0])) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Numbers and dates
// ---------------------------------------------------------------------------

/**
 * A statement amount. Same separator reasoning as every other parser here,
 * because the hazard is identical: `1.234,56` and `1,234.56` are the same
 * number written two ways, and `45.000` is forty-five thousand.
 */
export function parseStatementAmount(raw: string | null | undefined): number | null {
  if (raw == null) return null;
  let s = String(raw).replace(/[\s  ]/g, "");
  if (!s) return null;
  // Trailing sign, as several European exports write it.
  let sign = 1;
  if (/^-/.test(s)) { sign = -1; s = s.slice(1); }
  else if (/-$/.test(s)) { sign = -1; s = s.slice(0, -1); }
  else if (/^\+/.test(s)) { s = s.slice(1); }
  const m = s.match(/\d[\d.,]*/);
  if (!m) return null;
  s = m[0];

  const lastDot = s.lastIndexOf(".");
  const lastComma = s.lastIndexOf(",");
  let normalised: string;
  if (lastDot >= 0 && lastComma >= 0) {
    const at = Math.max(lastDot, lastComma);
    normalised = s.slice(0, at).replace(/[.,]/g, "") + "." + s.slice(at + 1).replace(/[.,]/g, "");
  } else if (lastDot >= 0 || lastComma >= 0) {
    const at = Math.max(lastDot, lastComma);
    const after = s.length - at - 1;
    normalised = after === 3
      ? s.replace(/[.,]/g, "")
      : s.slice(0, at).replace(/[.,]/g, "") + "." + s.slice(at + 1);
  } else {
    normalised = s;
  }
  const v = Number(normalised);
  return Number.isFinite(v) ? sign * v : null;
}

/**
 * A date, as YYYY-MM-DD, from the forms statements actually use.
 *
 * An ambiguous numeric date (01/02/2026) is NOT resolved by assuming a
 * locale: the function returns null and the preview asks. A statement read
 * with the day and month swapped puts real money on the wrong side of a
 * month boundary.
 */
export function parseStatementDate(
  raw: string | null | undefined,
  order: "dmy" | "mdy" | "ymd" | "auto" = "auto",
): string | null {
  if (raw == null) return null;
  const s = String(raw).trim();
  if (!s) return null;

  // ISO, and the YYYYMMDD that MT940 and CAMT both use.
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = s.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;

  m = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/);
  if (m) {
    const a = Number(m[1]), b = Number(m[2]);
    let day: number, month: number;
    if (order === "dmy") { day = a; month = b; }
    else if (order === "mdy") { day = b; month = a; }
    else if (a > 12 && b <= 12) { day = a; month = b; }
    else if (b > 12 && a <= 12) { day = b; month = a; }
    else return null;          // genuinely ambiguous: the preview must ask
    if (month < 1 || month > 12 || day < 1 || day > 31) return null;
    return `${m[3]}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  }
  return null;
}

// ---------------------------------------------------------------------------
// A very small XML reader
// ---------------------------------------------------------------------------
//
// Deno's runtime has no DOMParser and this project has no dependencies, so
// CAMT needs one. It is deliberately minimal: elements, text and nesting,
// which is all ISO 20022 uses for the fields read here. It ignores
// attributes except where asked, and it is not a general XML parser — it
// does not need to be.

export type XmlNode = { name: string; text: string; children: XmlNode[] };

export function parseXml(xml: string): XmlNode | null {
  const stripped = xml
    .replace(/<\?[\s\S]*?\?>/g, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, (_m, c) => c);
  const tag = /<\s*(\/?)([A-Za-z_][\w.:-]*)([^>]*?)(\/?)\s*>/g;
  const stack: XmlNode[] = [];
  let root: XmlNode | null = null;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = tag.exec(stripped))) {
    const [, closing, rawName, , selfClosing] = m;
    const name = rawName.includes(":") ? rawName.slice(rawName.indexOf(":") + 1) : rawName;
    const between = stripped.slice(last, m.index);
    last = tag.lastIndex;
    if (stack.length && between.trim()) {
      stack[stack.length - 1].text += decodeEntities(between.trim());
    }
    if (closing) {
      const done = stack.pop();
      if (!stack.length && done) root = done;
      continue;
    }
    const node: XmlNode = { name, text: "", children: [] };
    if (stack.length) stack[stack.length - 1].children.push(node);
    else if (!root) root = node;
    if (!selfClosing) stack.push(node);
  }
  return root;
}

const ENTITIES: Record<string, string> = {
  "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&apos;": "'",
};
function decodeEntities(s: string): string {
  let out = s;
  for (const [e, c] of Object.entries(ENTITIES)) out = out.split(e).join(c);
  return out.replace(/&#(\d+);/g, (_m, d) => String.fromCharCode(Number(d)));
}

/** Every descendant with this element name, depth first. */
export function findAll(node: XmlNode | null, name: string): XmlNode[] {
  if (!node) return [];
  const out: XmlNode[] = [];
  const walk = (n: XmlNode) => {
    if (n.name === name) out.push(n);
    n.children.forEach(walk);
  };
  walk(node);
  return out;
}

/** The first descendant with this name, or null. */
export function findOne(node: XmlNode | null, name: string): XmlNode | null {
  return findAll(node, name)[0] ?? null;
}

const textOf = (node: XmlNode | null): string | null => {
  if (!node) return null;
  const t = node.text.trim();
  return t || null;
};

// ---------------------------------------------------------------------------
// CAMT.053
// ---------------------------------------------------------------------------

/**
 * ISO 20022 bank-to-customer statement.
 *
 * `CdtDbtInd` carries the sign — DBIT is money out — and is the only thing
 * that decides it. The amount element itself is always unsigned in this
 * standard, so reading it without the indicator would make every debit look
 * like income.
 */
export function parseCamt053(xml: string): ParseResult {
  const doc = parseXml(xml);
  if (!doc) return { ok: false, format: "camt053", reason: "unreadable", detail: "not_xml" };

  const stmt = findOne(doc, "Stmt");
  if (!stmt) {
    return { ok: false, format: "camt053", reason: "unreadable", detail: "no_Stmt" };
  }

  const acct = findOne(stmt, "Acct");
  const iban = textOf(findOne(acct, "IBAN"));
  const acctCurrency = textOf(findOne(acct, "Ccy"));

  // The statement's own declared period: ISO 20022 `FrToDt`, with either
  // date-times or plain dates inside it. When the bank states it, coverage
  // rests on the bank's word rather than on which rows happened to be in the
  // file -- which is the difference between "that week was quiet" and "we
  // have no idea about that week".
  const frTo = findOne(stmt, "FrToDt");
  const statedFrom = parseStatementDate(
    textOf(findOne(frTo, "FrDtTm")) ?? textOf(findOne(frTo, "FrDt")),
  );
  const statedTo = parseStatementDate(
    textOf(findOne(frTo, "ToDtTm")) ?? textOf(findOne(frTo, "ToDt")),
  );

  const transactions: StatementTransaction[] = [];
  for (const entry of findAll(stmt, "Ntry")) {
    const amtNode = findOne(entry, "Amt");
    const magnitude = parseStatementAmount(textOf(amtNode));
    const indicator = (textOf(findOne(entry, "CdtDbtInd")) ?? "").toUpperCase();
    if (magnitude == null || (indicator !== "DBIT" && indicator !== "CRDT")) continue;

    const booked = parseStatementDate(
      textOf(findOne(findOne(entry, "BookgDt"), "Dt")) ??
      textOf(findOne(findOne(entry, "BookgDt"), "DtTm")),
    );
    if (!booked) continue;
    const valued = parseStatementDate(
      textOf(findOne(findOne(entry, "ValDt"), "Dt")) ??
      textOf(findOne(findOne(entry, "ValDt"), "DtTm")),
    );

    const details = findOne(entry, "TxDtls");
    // Remittance information is where a human-readable description lives.
    const remittance = findAll(findOne(details ?? entry, "RmtInf"), "Ustrd")
      .map((n) => n.text.trim()).filter(Boolean).join(" ");
    const parties = findOne(details ?? entry, "RltdPties");
    const counterparty = textOf(findOne(findOne(parties, indicator === "DBIT" ? "Cdtr" : "Dbtr"), "Nm"));

    // The bank's own reference. AcctSvcrRef is the account servicer's
    // reference and is stable across statements, which is exactly what an
    // overlapping period needs.
    const bankRef = textOf(findOne(entry, "AcctSvcrRef")) ??
      textOf(findOne(findOne(details ?? entry, "Refs"), "AcctSvcrRef")) ??
      textOf(findOne(findOne(details ?? entry, "Refs"), "EndToEndId"));

    // A conversion the bank booked: the instructed amount in its own
    // currency, plus the rate used. Kept as metadata, never recomputed.
    const amtDtls = findOne(details ?? entry, "AmtDtls");
    const instructed = findOne(amtDtls, "InstdAmt");
    const original = instructed ? parseStatementAmount(textOf(findOne(instructed, "Amt"))) : null;
    const originalCcy = instructed ? textOf(findOne(instructed, "Ccy")) : null;
    const rate = parseStatementAmount(textOf(findOne(findOne(amtDtls, "CcyXchg"), "XchgRate")));

    const typeCode = textOf(findOne(findOne(entry, "BkTxCd"), "Cd")) ??
      textOf(findOne(findOne(findOne(entry, "BkTxCd"), "Prtry"), "Cd"));

    transactions.push({
      bookedOn: booked,
      valueOn: valued,
      amount: indicator === "DBIT" ? -Math.abs(magnitude) : Math.abs(magnitude),
      currency: (textOf(findOne(amtNode, "Ccy")) ?? acctCurrency ?? "").toUpperCase() ||
        (acctCurrency ?? "").toUpperCase(),
      description: remittance || counterparty || "",
      counterparty,
      bankRef,
      originalAmount: original,
      originalCurrency: originalCcy ? originalCcy.toUpperCase() : null,
      exchangeRate: rate,
      typeCode,
    });
  }

  if (!transactions.length) {
    return { ok: false, format: "camt053", reason: "no_transactions", detail: "no_Ntry" };
  }
  return {
    ok: true, format: "camt053", transactions,
    account: { iban, currency: acctCurrency ? acctCurrency.toUpperCase() : null },
    // Both ends must be stated for the period to count as stated. Half a
    // declared period is not one, and filling the other half in from the
    // rows would present a guess under the bank's name.
    period: statedFrom && statedTo && statedTo >= statedFrom
      ? { start: statedFrom, end: statedTo, source: "stated" }
      : inferPeriod(transactions),
  };
}

// ---------------------------------------------------------------------------
// MT940
// ---------------------------------------------------------------------------

/**
 * SWIFT customer statement.
 *
 * The :61: statement line is the whole of it:
 *
 *   :61:YYMMDD[MMDD]{D|C|RD|RC}{amount}{type}{reference}
 *
 * The mark is what carries the sign, and `RD`/`RC` are reversals — a
 * reversal of a debit is money coming back, so the sign flips.
 *
 * :86: is the description. Dutch banks pack structured subfields into it in
 * their OWN ways, and those are not standardised, so it is kept as text
 * rather than being decoded by guesswork.
 */
export function parseMt940(text: string): ParseResult {
  const lines = text.split(/\r?\n/);
  // A field continues until the next line starting with a colon tag.
  const fields: Array<{ tag: string; value: string }> = [];
  for (const line of lines) {
    const m = line.match(/^:(\d{2}[A-Z]?):(.*)$/);
    if (m) fields.push({ tag: m[1], value: m[2] });
    else if (fields.length && line.trim()) {
      fields[fields.length - 1].value += "\n" + line;
    }
  }
  if (!fields.some((f) => f.tag === "61")) {
    return { ok: false, format: "mt940", reason: "no_transactions", detail: "no_61" };
  }

  const accountField = fields.find((f) => f.tag === "25");
  const iban = accountField ? (accountField.value.trim().split(/\s+/)[0] || null) : null;
  const opening = fields.find((f) => f.tag === "60F" || f.tag === "60M");
  const currency = opening ? (opening.value.trim().match(/^[CD]\d{6}([A-Z]{3})/)?.[1] ?? null) : null;

  // :60F:/:62F: are the opening and closing balances, and each carries the
  // date it was struck -- which is the statement's own declared period.
  // `C231201EUR1234,56` -> 2023-12-01. Read from the balance fields rather
  // than from the entries, because that is what makes "nothing happened that
  // week" the bank's statement rather than our inference.
  const closing = fields.find((f) => f.tag === "62F" || f.tag === "62M");
  const balanceDate = (f: { value: string } | undefined) => {
    if (!f) return null;
    const m = f.value.trim().match(/^[CD](\d{6})[A-Z]{3}/);
    if (!m) return null;
    return `${2000 + Number(m[1].slice(0, 2))}-${m[1].slice(2, 4)}-${m[1].slice(4, 6)}`;
  };
  const statedFrom = balanceDate(opening);
  const statedTo = balanceDate(closing);

  const transactions: StatementTransaction[] = [];
  for (let i = 0; i < fields.length; i++) {
    if (fields[i].tag !== "61") continue;
    const raw = fields[i].value.replace(/\n/g, "");
    //      YYMMDD      MMDD?        mark        amount          type      ref
    const m = raw.match(/^(\d{6})(\d{4})?(RC|RD|C|D)([\d.,]+)([A-Z]\w{3})?(.*)$/);
    if (!m) continue;
    const [, yymmdd, entryMmdd, mark, amountRaw, typeCode, rest] = m;

    const year = 2000 + Number(yymmdd.slice(0, 2));
    const valueOn = `${year}-${yymmdd.slice(2, 4)}-${yymmdd.slice(4, 6)}`;
    const bookedOn = entryMmdd
      ? `${year}-${entryMmdd.slice(0, 2)}-${entryMmdd.slice(2, 4)}`
      : valueOn;

    const magnitude = parseStatementAmount(amountRaw);
    if (magnitude == null) continue;
    // D is money out. RD reverses a debit, so it is money coming back.
    const negative = mark === "D" || mark === "RC";
    const amount = negative ? -Math.abs(magnitude) : Math.abs(magnitude);

    // Everything after the type code is the bank reference, up to the
    // double slash that separates the customer and bank references.
    const refPart = rest.split("//")[0].trim();

    const description = fields[i + 1]?.tag === "86"
      ? fields[i + 1].value.replace(/\s*\n\s*/g, " ").trim()
      : "";

    transactions.push({
      bookedOn,
      valueOn,
      amount,
      currency: (currency ?? "").toUpperCase(),
      description,
      counterparty: null,
      bankRef: refPart || null,
      originalAmount: null,
      originalCurrency: null,
      exchangeRate: null,
      typeCode: typeCode ?? null,
    });
  }

  if (!transactions.length) {
    return { ok: false, format: "mt940", reason: "no_transactions", detail: "no_parsable_61" };
  }
  return {
    ok: true, format: "mt940", transactions, account: { iban, currency },
    period: statedFrom && statedTo && statedTo >= statedFrom
      ? { start: statedFrom, end: statedTo, source: "stated" }
      : inferPeriod(transactions),
  };
}

// ---------------------------------------------------------------------------
// Delimited files — detected, then CONFIRMED by a person
// ---------------------------------------------------------------------------

/** RFC4180-ish splitting: quotes protect the delimiter, "" is a literal quote. */
export function splitDelimited(line: string, delimiter: string): string[] {
  const out: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quoted) {
      if (c === '"') {
        if (line[i + 1] === '"') { field += '"'; i++; }
        else quoted = false;
      } else field += c;
    } else if (c === '"') quoted = true;
    else if (c === delimiter) { out.push(field); field = ""; }
    else field += c;
  }
  out.push(field);
  return out.map((f) => f.trim());
}

export function detectDelimiter(text: string): string {
  const lines = text.split(/\r?\n/).filter((l) => l.trim()).slice(0, 5);
  let best = ",";
  let bestScore = -1;
  for (const d of [";", ",", "\t", "|"]) {
    const counts = lines.map((l) => splitDelimited(l, d).length);
    const consistent = counts.length > 0 && counts.every((c) => c === counts[0]);
    const score = consistent ? counts[0] : 0;
    if (score > bestScore) { bestScore = score; best = d; }
  }
  return best;
}

export type DelimitedTable = {
  delimiter: string;
  headers: string[];
  /** True when the first row looked like headers rather than data. */
  hasHeaders: boolean;
  rows: string[][];
};

export function readDelimited(text: string): DelimitedTable {
  const delimiter = detectDelimiter(text);
  const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
  const all = lines.map((l) => splitDelimited(l, delimiter));
  // A header row has no field that parses as an amount AND no field that
  // parses as a date. A data row almost always has both.
  const first = all[0] ?? [];
  const looksLikeData = first.some((f) => parseStatementAmount(f) !== null) &&
    first.some((f) => parseStatementDate(f) !== null);
  const hasHeaders = all.length > 1 && !looksLikeData;
  return {
    delimiter,
    hasHeaders,
    headers: hasHeaders ? first : first.map((_, i) => `Column ${i + 1}`),
    rows: hasHeaders ? all.slice(1) : all,
  };
}

/** Which column holds what. Suggested by name, then confirmed by a person. */
export type ColumnMapping = {
  bookedOn: number;
  amount: number;
  currency: number | null;
  description: number | null;
  counterparty: number | null;
  bankRef: number | null;
  /** Some exports split money in and out into two columns. */
  amountOut: number | null;
  dateOrder: "dmy" | "mdy" | "ymd" | "auto";
};

const HEADER_HINTS: Record<keyof Omit<ColumnMapping, "dateOrder">, string[]> = {
  bookedOn: ["date", "datum", "boekingsdatum", "transactiedatum", "booking", "fecha"],
  amount: ["amount", "bedrag", "importe", "value", "transactiebedrag", "mutatie"],
  currency: ["currency", "valuta", "munt", "ccy", "moneda"],
  description: ["description", "omschrijving", "mededelingen", "details", "narrative", "concepto"],
  counterparty: ["counterparty", "tegenrekening", "naam", "payee", "merchant", "beneficiary"],
  bankRef: ["reference", "referentie", "ref", "transaction id", "volgnr"],
  amountOut: ["debit", "af", "debet", "withdrawal", "uit"],
};

/**
 * A suggested mapping, from the header names.
 *
 * It is only ever a SUGGESTION. Nothing is imported until a person has seen
 * the preview built from it, because a column read wrongly is money read
 * wrongly, and no amount of header-name cleverness makes that safe.
 */
export function suggestMapping(headers: string[]): ColumnMapping {
  const lower = headers.map((h) => h.toLowerCase().trim());
  const find = (hints: string[]): number | null => {
    for (const hint of hints) {
      const exact = lower.indexOf(hint);
      if (exact >= 0) return exact;
    }
    for (const hint of hints) {
      const partial = lower.findIndex((h) => h.includes(hint));
      if (partial >= 0) return partial;
    }
    return null;
  };
  return {
    bookedOn: find(HEADER_HINTS.bookedOn) ?? 0,
    amount: find(HEADER_HINTS.amount) ?? 1,
    currency: find(HEADER_HINTS.currency),
    description: find(HEADER_HINTS.description),
    counterparty: find(HEADER_HINTS.counterparty),
    bankRef: find(HEADER_HINTS.bankRef),
    amountOut: find(HEADER_HINTS.amountOut),
    dateOrder: "auto",
  };
}

export function applyMapping(
  table: DelimitedTable,
  mapping: ColumnMapping,
  fallbackCurrency: string | null,
): ParseResult {
  const at = (row: string[], i: number | null): string | null =>
    i == null || i < 0 || i >= row.length ? null : (row[i] || null);

  const transactions: StatementTransaction[] = [];
  let skipped = 0;
  for (const row of table.rows) {
    const bookedOn = parseStatementDate(at(row, mapping.bookedOn), mapping.dateOrder);
    let amount = parseStatementAmount(at(row, mapping.amount));
    // A separate "out" column means the amount column holds money in.
    const out = mapping.amountOut != null ? parseStatementAmount(at(row, mapping.amountOut)) : null;
    if (out != null && out !== 0) amount = -Math.abs(out);
    if (bookedOn == null || amount == null || amount === 0) { skipped++; continue; }

    const currency = (at(row, mapping.currency) ?? fallbackCurrency ?? "").toUpperCase();
    transactions.push({
      bookedOn,
      valueOn: null,
      amount,
      currency,
      description: at(row, mapping.description) ?? "",
      counterparty: at(row, mapping.counterparty),
      bankRef: at(row, mapping.bankRef),
      originalAmount: null,
      originalCurrency: null,
      exchangeRate: null,
      typeCode: null,
    });
  }

  if (!transactions.length) {
    return {
      ok: false, format: "delimited", reason: "no_transactions",
      detail: skipped ? `all_${skipped}_rows_unreadable` : "empty",
    };
  }
  return {
    ok: true, format: "delimited", transactions,
    account: { iban: null, currency: fallbackCurrency },
    // Always inferred. A CSV has no header that says what it covers, so the
    // only honest claim is the span of the rows in it -- and that says
    // nothing about what is missing from either end.
    period: inferPeriod(transactions),
  };
}

// ---------------------------------------------------------------------------
// The entry point
// ---------------------------------------------------------------------------

export function parseStatement(
  text: string,
  opts: { mapping?: ColumnMapping; currency?: string | null } = {},
): ParseResult {
  const format = sniffFormat(text);
  if (format === "camt053") return parseCamt053(text);
  if (format === "mt940") return parseMt940(text);
  if (format === "delimited") {
    const table = readDelimited(text);
    const mapping = opts.mapping ?? suggestMapping(table.headers);
    return applyMapping(table, mapping, opts.currency ?? null);
  }
  return {
    ok: false, format: "unknown", reason: "unrecognised",
    detail: "not_camt053_mt940_or_delimited",
  };
}

// ---------------------------------------------------------------------------
// What a statement line means
// ---------------------------------------------------------------------------

/**
 * The kind of movement, from what the bank SAYS rather than from the
 * merchant name.
 *
 * Only explicit signals count: ISO 20022 bank transaction codes, MT940 type
 * codes, and a small set of description markers that are the bank's own
 * wording rather than a merchant's. Everything else is a purchase or a
 * refund depending on the sign, which is the conservative reading — a wrong
 * `transfer` would silently remove real spending from every total.
 */
export function classifyStatementKind(tx: StatementTransaction): EventKind {
  const code = (tx.typeCode ?? "").toUpperCase();
  const text = `${tx.description} ${tx.counterparty ?? ""}`.toLowerCase();

  // Codes that say it outright, and ONLY those.
  //
  // NTRF and NMSC are deliberately absent. They are SWIFT's generic
  // "transfer" and "miscellaneous" codes, and Dutch banks stamp NTRF on
  // ordinary card payments. Reading them as a between-your-own-accounts
  // transfer would quietly remove real spending from every total -- the
  // single most expensive mistake this function could make, and the one
  // the merchant-name rule below already refuses to make.
  //
  // PMNT-ICDT (an issued credit transfer) is absent for the same reason: it
  // says money was sent, not that it was sent to yourself.
  if (code === "NCHG" || /^PMNT-\w+-(FEES|CHRG)/.test(code)) return "fee";
  if (/^CCRD-CWDL/.test(code) || /\bATM\b/.test(code)) return "atm_withdrawal";

  // The bank's own wording. Deliberately short, and only phrases a bank
  // prints itself -- never a merchant name.
  if (/\b(geldautomaat|atm withdrawal|cash withdrawal|opname|retrait)\b/.test(text)) {
    return "atm_withdrawal";
  }
  if (/\b(kosten|service charge|account fee|bank charge|commission)\b/.test(text)) {
    return "fee";
  }
  if (/\b(incasso creditcard|credit ?card payment|betaling creditcard|card repayment)\b/.test(text)) {
    return "card_repayment";
  }
  if (/\b(eigen rekening|own account|interne overboeking|internal transfer)\b/.test(text)) {
    return "transfer";
  }

  return tx.amount < 0 ? "purchase" : "refund";
}

/**
 * The idempotency key for one statement line.
 *
 * The bank's own reference wins whenever there is one: two statements
 * covering overlapping periods repeat it exactly, which is the whole
 * problem this solves. Without one, a digest of the facts that identify the
 * line serves instead — deterministic, so re-importing the same file is a
 * no-op rather than a second copy of every transaction.
 */
export async function statementEventId(
  accountId: string,
  tx: StatementTransaction,
): Promise<string> {
  if (tx.bankRef && tx.bankRef.trim()) {
    return `${accountId}:${tx.bankRef.trim()}`;
  }
  const canonical = [
    accountId,
    tx.bookedOn,
    tx.amount.toFixed(2),
    tx.currency.toUpperCase(),
    tx.description.toLowerCase().replace(/\s+/g, " ").trim().slice(0, 80),
  ].join("|");
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical));
  return accountId + ":" + Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 32);
}
