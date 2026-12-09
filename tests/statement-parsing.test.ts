// Bank statement parsing.
//
//   node --experimental-strip-types tests/statement-parsing.test.ts
//
// PROVENANCE, because it decides what is here and what is not.
//
// CAMT.053 and MT940 are PUBLISHED STANDARDS. The element and tag names
// below are the specifications' own — ISO 20022's Ntry/Amt/CdtDbtInd/
// BookgDt/AcctSvcrRef, SWIFT's :20: :25: :60F: :61: :86: :62F: — so the
// samples here are constructed from those specs rather than invented, and a
// parser written against them is written against something real.
//
// No bank's CSV layout is tested here, because none is implemented. ABN
// AMRO, ICS, American Express and Wise each have their own column order,
// date format and decimal convention, none of them published. The delimited
// reader handles those files through a mapping a PERSON confirms in the
// preview; what it must do is suggest sensibly and never silently misread,
// and that is what is asserted.
//
// The assertion that matters most across the whole file: CdtDbtInd and the
// MT940 mark are the ONLY things that decide the sign. Read an entry without
// them and every debit looks like income.

import {
  parseStatement, parseCamt053, parseMt940, sniffFormat, parseStatementAmount,
  parseStatementDate, readDelimited, suggestMapping, applyMapping, splitDelimited,
  classifyStatementKind, statementEventId, parseXml, findAll, findOne,
  type StatementTransaction,
} from "../supabase/functions/_shared/statement-core.ts";

let pass = 0, fail = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (ok) { pass++; console.log("  PASS  " + name); }
  else { fail++; console.log("  FAIL  " + name + (detail ? "  -> " + detail : "")); }
};

// A CAMT.053 built from the ISO 20022 element names. Two entries: a card
// payment abroad (with the conversion the bank booked) and a refund.
const CAMT = `<?xml version="1.0" encoding="UTF-8"?>
<Document xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.02">
 <BkToCstmrStmt>
  <Stmt>
   <Id>STMT-1</Id>
   <Acct><Id><IBAN>NL00BANK0123456789</IBAN></Id><Ccy>EUR</Ccy></Acct>
   <Ntry>
    <Amt Ccy="EUR">19.76</Amt>
    <CdtDbtInd>DBIT</CdtDbtInd>
    <BookgDt><Dt>2026-12-09</Dt></BookgDt>
    <ValDt><Dt>2026-12-08</Dt></ValDt>
    <AcctSvcrRef>REF-AAA-1</AcctSvcrRef>
    <BkTxCd><Domn><Cd>PMNT</Cd></Domn></BkTxCd>
    <NtryDtls><TxDtls>
     <Refs><AcctSvcrRef>REF-AAA-1</AcctSvcrRef></Refs>
     <AmtDtls>
      <InstdAmt><Amt Ccy="COP">71362</Amt><Ccy>COP</Ccy></InstdAmt>
      <CcyXchg><XchgRate>3611.44</XchgRate></CcyXchg>
     </AmtDtls>
     <RltdPties><Cdtr><Nm>Corner Shop</Nm></Cdtr></RltdPties>
     <RmtInf><Ustrd>CORNER SHOP MEDELLIN</Ustrd></RmtInf>
    </TxDtls></NtryDtls>
   </Ntry>
   <Ntry>
    <Amt Ccy="EUR">27.30</Amt>
    <CdtDbtInd>CRDT</CdtDbtInd>
    <BookgDt><Dt>2026-12-10</Dt></BookgDt>
    <AcctSvcrRef>REF-AAA-2</AcctSvcrRef>
    <NtryDtls><TxDtls>
     <RltdPties><Dbtr><Nm>Tram Company</Nm></Dbtr></RltdPties>
     <RmtInf><Ustrd>REFUND</Ustrd></RmtInf>
    </TxDtls></NtryDtls>
   </Ntry>
  </Stmt>
 </BkToCstmrStmt>
</Document>`;

// An MT940 built from the SWIFT record structure.
const MT940 = [
  ":20:STMT001",
  ":25:NL00BANK0123456789",
  ":28C:00001/001",
  ":60F:C261208EUR1000,00",
  ":61:2612091209D19,76NTRFREF-BBB-1//BANKREF1",
  ":86:CORNER SHOP MEDELLIN",
  ":61:2612101210C27,30NTRFREF-BBB-2//BANKREF2",
  ":86:REFUND TRAM COMPANY",
  ":61:2612111211D200,00NCMIATM-1//BANKREF3",
  ":86:GELDAUTOMAAT CRA49 MEDELLIN",
  ":62F:C261211EUR807,54",
].join("\r\n");

// ---------------------------------------------------------------------------

console.log("-- format detection --");
{
  check("CAMT.053 is recognised by its namespace", sniffFormat(CAMT) === "camt053");
  check("and by its root element alone",
    sniffFormat('<BkToCstmrStmt><Stmt/></BkToCstmrStmt>') === "camt053");
  check("MT940 is recognised by :20: and :61:", sniffFormat(MT940) === "mt940");
  check("a CSV is recognised as delimited",
    sniffFormat("date;amount;description\n2026-12-09;-19,76;Shop") === "delimited");
  check("prose is not mistaken for a statement",
    sniffFormat("Dear customer,\n\nYour statement is attached.") === "unknown",
    "guessing a format wrong produces nonsense amounts in a preview");
  check("an empty file is unknown", sniffFormat("") === "unknown");
}

console.log("\n-- CAMT.053 (ISO 20022) --");
{
  const r = parseCamt053(CAMT);
  check("it parses", r.ok, JSON.stringify(r).slice(0, 200));
  if (r.ok) {
    check("both entries are read", r.transactions.length === 2);
    const [debit, credit] = r.transactions;
    check("DBIT is money OUT, and that is the ONLY thing deciding the sign",
      debit.amount === -19.76,
      "the Amt element is unsigned in this standard");
    check("CRDT is money in", credit.amount === 27.3);
    check("the booking date is used", debit.bookedOn === "2026-12-09");
    check("and the value date is kept separately", debit.valueOn === "2026-12-08");
    check("the account IBAN and currency are read",
      r.account.iban === "NL00BANK0123456789" && r.account.currency === "EUR");
    check("the bank's own reference is captured", debit.bankRef === "REF-AAA-1",
      "two statements over overlapping periods repeat it exactly");
    check("the counterparty comes from the right side",
      debit.counterparty === "Corner Shop" && credit.counterparty === "Tram Company",
      "a debit names the creditor; a credit names the debtor");
    check("remittance information becomes the description",
      debit.description === "CORNER SHOP MEDELLIN");
    check("the booked conversion is kept as metadata",
      debit.originalAmount === 71362 && debit.originalCurrency === "COP" &&
      debit.exchangeRate === 3611.44,
      "preserved, never recomputed");
    check("an entry with no conversion carries none",
      credit.originalAmount === null && credit.exchangeRate === null);
  }

  check("an entry with no CdtDbtInd is SKIPPED, not assumed",
    (() => {
      const bad = CAMT.replace("<CdtDbtInd>DBIT</CdtDbtInd>", "");
      const p = parseCamt053(bad);
      return p.ok && p.transactions.length === 1;
    })(),
    "a missing indicator means the sign is unknown, and a guess is a wrong total");
  check("a file with no Stmt is refused",
    (() => {
      const p = parseCamt053("<Document><Other/></Document>");
      return !p.ok && p.detail === "no_Stmt";
    })());
  check("a file with no entries is refused rather than reported as empty success",
    (() => {
      const p = parseCamt053('<Document xmlns="camt.053"><BkToCstmrStmt><Stmt><Id>X</Id></Stmt></BkToCstmrStmt></Document>');
      return !p.ok && p.reason === "no_transactions";
    })());
}

console.log("\n-- the XML reader --");
{
  const doc = parseXml("<a><b>one</b><b>two</b><c><b>three</b></c></a>");
  check("nesting is preserved", findAll(doc, "b").length === 3);
  check("text is read", findOne(doc, "b")?.text === "one");
  check("namespaces are stripped",
    findOne(parseXml("<ns:Doc><ns:Amt>5</ns:Amt></ns:Doc>"), "Amt")?.text === "5");
  check("self-closing elements do not break nesting",
    findAll(parseXml("<a><b/><c>x</c></a>"), "c").length === 1);
  check("entities are decoded",
    findOne(parseXml("<a><b>A &amp; B</b></a>"), "b")?.text === "A & B");
  check("comments are ignored",
    findAll(parseXml("<a><!-- <b/> --><b>real</b></a>"), "b").length === 1);
  check("CDATA is read as text",
    findOne(parseXml("<a><b><![CDATA[raw & text]]></b></a>"), "b")?.text === "raw & text");
}

console.log("\n-- MT940 (SWIFT) --");
{
  const r = parseMt940(MT940);
  check("it parses", r.ok, JSON.stringify(r).slice(0, 200));
  if (r.ok) {
    check("all three statement lines are read", r.transactions.length === 3);
    const [debit, credit, atm] = r.transactions;
    check("D is money out", debit.amount === -19.76);
    check("C is money in", credit.amount === 27.3);
    check("the entry date is used for booking, the value date kept separately",
      debit.bookedOn === "2026-12-09" && debit.valueOn === "2026-12-09");
    check("the account and currency come from :25: and :60F:",
      r.account.iban === "NL00BANK0123456789" && r.account.currency === "EUR");
    check("the reference stops at the // separator", debit.bankRef === "REF-BBB-1",
      "what follows is the bank's own reference, not the customer's");
    check(":86: becomes the description",
      debit.description === "CORNER SHOP MEDELLIN");
    check("the transaction type code is kept", debit.typeCode === "NTRF");
    check("the ATM line is read too", atm.amount === -200);
  }

  check("a reversal of a debit is money coming BACK",
    (() => {
      const rev = parseMt940([":20:X", ":25:NL00", ":60F:C261208EUR100,00",
        ":61:261209D50,00NTRFREF1", ":61:261209RD50,00NTRFREF2"].join("\n"));
      if (!rev.ok) return false;
      return rev.transactions[0].amount === -50 && rev.transactions[1].amount === 50;
    })(),
    "RD reverses a debit; reading it as another debit doubles the charge");
  check("a multi-line :86: is joined",
    (() => {
      const r2 = parseMt940([":20:X", ":25:NL00", ":60F:C261208EUR1,00",
        ":61:261209D1,00NTRFREF", ":86:LINE ONE", "LINE TWO"].join("\n"));
      return r2.ok && r2.transactions[0].description === "LINE ONE LINE TWO";
    })());
  check("a file with no :61: is refused",
    (() => {
      const p = parseMt940(":20:X\n:25:NL00\n:62F:C261211EUR0,00");
      return !p.ok && p.detail === "no_61";
    })());
}

console.log("\n-- amounts: the separator that costs a factor of 1000 --");
{
  check("1.234,56 (European)", parseStatementAmount("1.234,56") === 1234.56);
  check("1,234.56 (Anglo)", parseStatementAmount("1,234.56") === 1234.56);
  check("45.000 is forty-five thousand", parseStatementAmount("45.000") === 45000);
  check("19,76 is nineteen and a bit", parseStatementAmount("19,76") === 19.76);
  check("a leading minus", parseStatementAmount("-19,76") === -19.76);
  check("a TRAILING minus, as several European exports write it",
    parseStatementAmount("19,76-") === -19.76);
  check("a leading plus is harmless", parseStatementAmount("+19,76") === 19.76);
  check("junk is null, never zero", parseStatementAmount("n/a") === null,
    "zero would silently import a transaction that did not happen");
  check("empty is null", parseStatementAmount("") === null);
}

console.log("\n-- dates: never guess day-vs-month --");
{
  check("ISO", parseStatementDate("2026-12-09") === "2026-12-09");
  check("YYYYMMDD", parseStatementDate("20261209") === "2026-12-09");
  check("unambiguous day-first", parseStatementDate("13/12/2026") === "2026-12-13");
  check("unambiguous month-first", parseStatementDate("12/13/2026") === "2026-12-13");
  check("AMBIGUOUS is refused rather than assumed",
    parseStatementDate("01/02/2026") === null,
    "the wrong reading puts real money on the wrong side of a month");
  check("but an explicit order resolves it",
    parseStatementDate("01/02/2026", "dmy") === "2026-02-01" &&
    parseStatementDate("01/02/2026", "mdy") === "2026-01-02");
  check("an impossible date is null", parseStatementDate("45/45/2026") === null);
  check("junk is null", parseStatementDate("last Tuesday") === null);
}

console.log("\n-- delimited files: detected, then CONFIRMED by a person --");
{
  const csv = [
    "Date;Amount;Currency;Description;Counterparty",
    "2026-12-09;-19,76;EUR;CORNER SHOP;Corner Shop",
    "2026-12-10;27,30;EUR;REFUND;Tram Company",
  ].join("\n");
  const table = readDelimited(csv);
  check("the delimiter is detected", table.delimiter === ";");
  check("headers are recognised as headers",
    table.hasHeaders && table.headers[0] === "Date" && table.rows.length === 2);

  const mapping = suggestMapping(table.headers);
  check("the date column is suggested", mapping.bookedOn === 0);
  check("the amount column is suggested", mapping.amount === 1);
  check("the currency column is suggested", mapping.currency === 2);
  check("the description column is suggested", mapping.description === 3);

  const r = applyMapping(table, mapping, "EUR");
  check("it reads both rows", r.ok && r.transactions.length === 2);
  if (r.ok) {
    check("signs are taken from the data, not invented",
      r.transactions[0].amount === -19.76 && r.transactions[1].amount === 27.3);
  }

  check("Dutch headers are suggested too",
    (() => {
      const m = suggestMapping(["Datum", "Bedrag", "Valuta", "Omschrijving"]);
      return m.bookedOn === 0 && m.amount === 1 && m.currency === 2 && m.description === 3;
    })(),
    "the files this household will actually upload are Dutch");

  check("a file with no headers still reads, with positional names",
    (() => {
      const t = readDelimited("2026-12-09;-19,76;Shop\n2026-12-10;27,30;Refund");
      return !t.hasHeaders && t.rows.length === 2 && t.headers[0] === "Column 1";
    })());

  check("separate debit and credit columns are handled",
    (() => {
      const t = readDelimited("Date;Credit;Debit\n2026-12-09;;19,76\n2026-12-10;27,30;");
      const m = suggestMapping(t.headers);
      const res = applyMapping(t, m, "EUR");
      if (!res.ok) return false;
      return res.transactions[0].amount === -19.76 && res.transactions[1].amount === 27.3;
    })(),
    "an 'out' column means the other column holds money in");

  check("unreadable rows are skipped, and an all-bad file is refused",
    (() => {
      const t = readDelimited("Date;Amount\nnonsense;nonsense\nalso;junk");
      const res = applyMapping(t, suggestMapping(t.headers), "EUR");
      return !res.ok && res.reason === "no_transactions";
    })(),
    "silently importing nothing looks the same as importing correctly");

  check("quoted fields protect the delimiter",
    splitDelimited('a;"b;c";d', ";").join("|") === "a|b;c|d");
  check("doubled quotes are a literal quote",
    splitDelimited('a;"say ""hi""";c', ";")[1] === 'say "hi"');
}

console.log("\n-- what a statement line means --");
{
  const tx = (over: Partial<StatementTransaction> = {}): StatementTransaction => ({
    bookedOn: "2026-12-09", valueOn: null, amount: -10, currency: "EUR",
    description: "", counterparty: null, bankRef: null,
    originalAmount: null, originalCurrency: null, exchangeRate: null,
    typeCode: null, ...over,
  });

  check("an ordinary debit is a purchase", classifyStatementKind(tx()) === "purchase");
  check("an ordinary credit is a refund",
    classifyStatementKind(tx({ amount: 10 })) === "refund");
  check("a cash machine, by the bank's own wording",
    classifyStatementKind(tx({ description: "GELDAUTOMAAT CRA49 MEDELLIN" })) === "atm_withdrawal");
  check("and in English", classifyStatementKind(tx({ description: "ATM WITHDRAWAL" })) === "atm_withdrawal");
  check("a bank charge is a fee",
    classifyStatementKind(tx({ description: "Kosten betalingsverkeer" })) === "fee");
  check("a card bill is a repayment, not spending",
    classifyStatementKind(tx({ description: "INCASSO CREDITCARD 1234" })) === "card_repayment",
    "the purchases it pays for were already counted when the card was used");
  check("a move between your own accounts is a transfer",
    classifyStatementKind(tx({ description: "Overboeking eigen rekening" })) === "transfer");
  check("a FEE code is honoured", classifyStatementKind(tx({ typeCode: "NCHG" })) === "fee");
  check("an ATM code is honoured",
    classifyStatementKind(tx({ typeCode: "CCRD-CWDL" })) === "atm_withdrawal");
  check("SWIFT's GENERIC codes are NOT read as transfers",
    classifyStatementKind(tx({ typeCode: "NTRF" })) === "purchase" &&
    classifyStatementKind(tx({ typeCode: "NMSC" })) === "purchase",
    "Dutch banks stamp NTRF on ordinary card payments; reading it as a " +
    "transfer would silently remove real spending from every total");
  check("a merchant NAME never decides it",
    classifyStatementKind(tx({ description: "TRANSFERWISE PAYMENTS", counterparty: "Wise" })) === "purchase",
    "a wrong 'transfer' silently removes real spending from every total");
}

console.log("\n-- the idempotency key --");
{
  const base: StatementTransaction = {
    bookedOn: "2026-12-09", valueOn: null, amount: -19.76, currency: "EUR",
    description: "CORNER SHOP", counterparty: null, bankRef: null,
    originalAmount: null, originalCurrency: null, exchangeRate: null, typeCode: null,
  };

  const withRef = { ...base, bankRef: "REF-AAA-1" };
  check("the bank's reference is used when there is one",
    await statementEventId("acc-1", withRef) === "acc-1:REF-AAA-1",
    "overlapping statements repeat it exactly, which is the whole problem");
  check("the same line in two statements gives the same id",
    await statementEventId("acc-1", withRef) ===
    await statementEventId("acc-1", { ...withRef, description: "CORNER SHOP MEDELLIN" }),
    "a bank may print the description differently; the reference is the identity");

  const a = await statementEventId("acc-1", base);
  check("without a reference, a digest of the facts", a.startsWith("acc-1:") && a.length > 10);
  check("re-importing the same file is a no-op",
    a === await statementEventId("acc-1", { ...base }));
  check("a different amount is a different line",
    a !== await statementEventId("acc-1", { ...base, amount: -19.77 }));
  check("a different day is a different line",
    a !== await statementEventId("acc-1", { ...base, bookedOn: "2026-12-10" }));
  check("the same line on a DIFFERENT account is a different line",
    a !== await statementEventId("acc-2", base),
    "two accounts can be charged the same amount by the same shop");
  check("two identical lines on one day collide, by design",
    a === await statementEventId("acc-1", { ...base }),
    "a bank that prints no reference gives nothing to tell them apart; " +
    "the preview shows the count so a person can see it");
}

console.log("\n-- the entry point --");
{
  const camt = parseStatement(CAMT);
  check("CAMT routes to the CAMT parser",
    camt.ok && camt.format === "camt053" && camt.transactions.length === 2);
  const mt = parseStatement(MT940);
  check("MT940 routes to the MT940 parser",
    mt.ok && mt.format === "mt940" && mt.transactions.length === 3);
  const csv = parseStatement("Date;Amount\n2026-12-09;-5,00", { currency: "EUR" });
  check("a CSV routes to the delimited reader",
    csv.ok && csv.format === "delimited" && csv.transactions.length === 1);
  const junk = parseStatement("hello there");
  check("anything else is refused with a reason",
    !junk.ok && junk.format === "unknown" && junk.reason === "unrecognised");
}

// ---------------------------------------------------------------------------
console.log("\n-- the period a statement covers, and who says so --");
// ---------------------------------------------------------------------------
//
// This is the distinction the control centre's coverage rests on. A file that
// STATES its period lets "that week was quiet" be the bank's word. A file
// that states nothing can only offer the span of the rows it happens to
// contain, which says nothing about either end -- and presenting the two as
// equal would turn a gap nobody has checked into a reassuring green line.
{
  // MT940 states it in the balance fields: :60F: opens on 261208 and :62F:
  // closes on 261211.
  const mt = parseMt940(MT940);
  check("MT940's period comes from its opening and closing balances",
    mt.ok && mt.period?.start === "2026-12-08" && mt.period?.end === "2026-12-11",
    JSON.stringify(mt.ok ? mt.period : null));
  check("and is marked as STATED by the file",
    mt.ok && mt.period?.source === "stated");
  // The entries run 12-09..12-11, so a stated period really is wider than
  // the rows -- which is the whole point.
  check("the stated period is wider than the rows it contains",
    mt.ok && mt.period!.start < mt.transactions[0].bookedOn);

  // A CAMT.053 with the ISO 20022 FrToDt header.
  const dated = CAMT.replace("<Id>STMT-1</Id>",
    "<Id>STMT-1</Id><FrToDt><FrDtTm>2026-12-01T00:00:00</FrDtTm>" +
    "<ToDtTm>2026-12-31T23:59:59</ToDtTm></FrToDt>");
  const c1 = parseCamt053(dated);
  check("CAMT.053 reads FrToDt when the bank sends it",
    c1.ok && c1.period?.start === "2026-12-01" && c1.period?.end === "2026-12-31",
    JSON.stringify(c1.ok ? c1.period : null));
  check("and marks it stated", c1.ok && c1.period?.source === "stated");

  // Without it, the span of the entries — honestly labelled.
  const c2 = parseCamt053(CAMT);
  check("without FrToDt the period is inferred from the entries",
    c2.ok && c2.period?.start === "2026-12-09" && c2.period?.end === "2026-12-10",
    JSON.stringify(c2.ok ? c2.period : null));
  check("and is marked INFERRED, not stated",
    c2.ok && c2.period?.source === "inferred");

  // Half a declared period is not one. Filling the other half in from the
  // rows would present a guess under the bank's name.
  const halfOnly = CAMT.replace("<Id>STMT-1</Id>",
    "<Id>STMT-1</Id><FrToDt><FrDtTm>2026-12-01T00:00:00</FrDtTm></FrToDt>");
  const c3 = parseCamt053(halfOnly);
  check("one end of a declared period is not a declared period",
    c3.ok && c3.period?.source === "inferred");

  // A reversed range is not trusted either.
  const backwards = CAMT.replace("<Id>STMT-1</Id>",
    "<Id>STMT-1</Id><FrToDt><FrDtTm>2026-12-31T00:00:00</FrDtTm>" +
    "<ToDtTm>2026-12-01T00:00:00</ToDtTm></FrToDt>");
  check("nor is a backwards one",
    (() => { const r = parseCamt053(backwards); return r.ok && r.period?.source === "inferred"; })());

  // A CSV can never state a period.
  const csv = parseStatement(
    "Date;Amount\n2026-11-03;-5,00\n2026-11-20;-7,50", { currency: "EUR" });
  check("a delimited file's period is always inferred",
    csv.ok && csv.period?.source === "inferred");
  check("from the first and last booking date in it",
    csv.ok && csv.period?.start === "2026-11-03" && csv.period?.end === "2026-11-20",
    JSON.stringify(csv.ok ? csv.period : null));
  check("in sorted order, whatever order the rows arrived in",
    (() => {
      const r = parseStatement(
        "Date;Amount\n2026-11-20;-7,50\n2026-11-03;-5,00", { currency: "EUR" });
      return r.ok && r.period?.start === "2026-11-03" && r.period?.end === "2026-11-20";
    })());
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
