import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import ExcelJS from "exceljs";
import { normName, type Lookups } from "../src/lib/budget-import-core";
import {
  parseDateFlexible, parseRealizationReport, planRealizationImport,
  type BudgetItemRef, type MasterMaps, type RawRow, type StageVersion,
} from "../src/lib/realization-import-core";
import { SEED_ACCOUNTS, SEED_PPTK_NAMES, SEED_SUB_ACTIVITIES } from "../src/data/master-bapersuda";

/** Pembaca sel sama dengan readTable (src/lib/spreadsheet.ts), tanpa "server-only" agar dapat diuji. */
const cellText = (v: ExcelJS.CellValue): string => (v == null ? "" : typeof v === "string" ? v.trim() : typeof v === "number" ? String(v) : v instanceof Date ? v.toISOString().slice(0, 10) : "");
async function readXlsx(file: string): Promise<string[][]> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(readFileSync(path.join(__dirname, "fixtures", file)) as unknown as ExcelJS.Buffer);
  const ws = wb.worksheets[0]!;
  const rows: string[][] = [];
  ws.eachRow({ includeEmpty: false }, (row) => {
    const c: string[] = [];
    for (let i = 1; i <= ws.columnCount; i++) c.push(cellText(row.getCell(i).value));
    if (c.some((x) => x !== "")) rows.push(c);
  });
  return rows;
}

const table = await readXlsx("template_realisasi.xlsx");
const parsed = parseRealizationReport(table);
const rows: RawRow[] = parsed.ok ? parsed.rows : [];

const V: StageVersion[] = [
  { id: "VM", stage: "murni", versionNo: 1, status: "superseded", dpaDate: "2026-01-02" },
  { id: "VP", stage: "pergeseran", versionNo: 1, status: "active", dpaDate: "2026-03-16" },
  { id: "VU", stage: "perubahan", versionNo: 1, status: "draft", dpaDate: null },
];

function buildMaps(): MasterMaps {
  const subs = new Map(SEED_SUB_ACTIVITIES.map((s) => [s.code.toLowerCase(), `S:${s.code}`]));
  const accounts = new Map(SEED_ACCOUNTS.map((a) => [a.code.toLowerCase(), `A:${a.code}`]));
  const subsByName = new Map<string, string[]>(), accsByName = new Map<string, string[]>();
  for (const s of SEED_SUB_ACTIVITIES) subsByName.set(normName(s.name), [...(subsByName.get(normName(s.name)) ?? []), `S:${s.code}`]);
  for (const a of SEED_ACCOUNTS) accsByName.set(normName(a.name), [...(accsByName.get(normName(a.name)) ?? []), `A:${a.code}`]);
  const pptk = SEED_PPTK_NAMES.map((n, i) => ({ id: `U${i}`, fullName: n }));
  const look: Lookups = { subs, accounts, fundingByCode: new Map([["pad", "F-PAD"], ["dbh-cht", "F-CHT"]]), fundingByName: new Map([["pad", "F-PAD"], ["dbh cht", "F-CHT"]]), pptkByUsername: new Map(), pptk };
  const items: BudgetItemRef[] = [];
  const seen = new Set<string>();
  for (const r of rows) {
    const subId = subsByName.get(normName(r.subName))![0]!, accId = accsByName.get(normName(r.accName))![0]!;
    const fundId = look.fundingByName.get(normName(r.funding))!;
    const p = pptk.find((x) => normName(x.fullName).startsWith(normName(r.pptk)))!.id;
    const k = `${subId}|${accId}|${fundId}|${p}`;
    if (seen.has(k)) continue;
    seen.add(k);
    items.push({ id: `I${items.length}`, subId, accId, fundId, pptkId: p, description: null, hasRup: false });
  }
  const itemsInVersion = new Map(["VM", "VP"].map((v) => [v, new Set(items.map((i) => i.id))]));
  const paguByVersionItem = new Map<string, { pagu: number; used: number }>();
  for (const v of ["VM", "VP"]) for (const i of items) paguByVersionItem.set(`${v}|${i.id}`, { pagu: 1e12, used: 0 });
  return { look, subsByName, accsByName, items, itemsInVersion, paguByVersionItem };
}
const plan = () => planRealizationImport(rows, buildMaps(), { versions: V, year: 2026, today: "2026-12-05", basis: "transaksi", userId: "ADMIN", isAdmin: true, existingKeys: new Set(), existingSimilar: new Set(), includeSimilar: false });

describe("templat realisasi (judul: # | Tgl | ... | Nominal | Tgl SP2D | PPTK)", () => {
  it("judul kolom dikenali dan seluruh 210 baris terbaca tanpa galat bentuk", () => {
    expect(parsed.ok).toBe(true);
    expect(rows).toHaveLength(210);
    expect(rows.filter((r) => r.parseError)).toHaveLength(0);
    expect(rows[0]).toMatchObject({ no: "1", txDate: "2026-01-23", sp2dDate: "2026-02-10", amount: 560000, method: "Swakelola", funding: "PAD", pptk: "SARI ANAS PUTRI" });
    expect(Math.round(rows.reduce((a, r) => a + r.amount, 0))).toBe(538629033);
  });
  it('Tgl SP2D "-" dibaca sebagai belum SP2D (19 baris, Rp114.614.097)', () => {
    const pending = rows.filter((r) => !r.sp2dDate);
    expect(pending).toHaveLength(19);
    expect(pending.reduce((a, r) => a + r.amount, 0)).toBe(114614097);
  });
  it("judul lama (No | Tgl Transaksi | Nominal (Rp)) tetap diterima", () => {
    const p = parseRealizationReport([
      ["No", "Tgl Transaksi", "Uraian", "Sub Kegiatan", "Nama Belanja", "Sumber Dana", "Metode Pemilihan", "Nominal (Rp)", "Tgl SP2D", "PPTK"],
      ["1", "23/01/2026", "x", "a", "b", "PAD", "Swakelola", "560.000", "10/02/2026", "p"],
    ]);
    expect(p.ok && p.rows[0]).toMatchObject({ txDate: "2026-01-23", sp2dDate: "2026-02-10", amount: 560000 });
  });
  it("strip/kosong -> tanpa tanggal; tanggal ngawur tetap ditolak", () => {
    expect(parseDateFlexible("-")).toBeNull();
    expect(parseDateFlexible(" – ")).toBeNull();
    expect(parseDateFlexible("")).toBeNull();
    expect(parseDateFlexible("2026-02-30")).toBeUndefined();
    expect(parseDateFlexible("abc")).toBeUndefined();
  });
  it("seluruh sub kegiatan, belanja, sumber dana dan PPTK cocok dengan Data Master bawaan; hanya baris 189 ditolak", () => {
    const out = plan();
    expect(out.counts.baru).toBe(209);
    expect(out.counts.galat).toBe(1);
    const bad = out.rows.find((r) => r.status === "galat")!;
    expect(bad.no).toBe("189");
    expect(bad.message).toContain("setelah tanggal SP2D");
    expect(out.total.count).toBe(209);
    expect(out.total.amount).toBe(538629033 - 169500);
  });
});
