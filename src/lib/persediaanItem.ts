import type { Prisma, PrismaClient } from "@prisma/client";
import { INVENTORY_COA } from "./stock";

type Db = PrismaClient | Prisma.TransactionClient;
const r0 = (n: number) => Math.round(n);
const INV = Object.values(INVENTORY_COA);
const grup = (ref: string | null) => (ref ? /^[A-Za-z]+/.exec(ref.replace(/^BATAL[ -]/i, ""))?.[0]?.toUpperCase() ?? "(lain)" : "(tanpa ref)");

export type PersediaanRow = { grup: string; akun: string; /** nilai mutasi stok (masuk +, keluar −) = qty × harga mutasi */ mutasi: number; /** jurnal persediaan yang menempel ke barang ini (Dr − Cr) */ jurnal: number; selisih: number };
export type PersediaanItem = {
  sku: string; name: string; type: string; akunJenis: string; avgCost: number; qty: number; nilaiStok: number;
  rows: PersediaanRow[];
  /** Saldo GL yang menempel ke barang ini per akun persediaan (STOK + BORONGAN + pembaliknya) */ glPerAkun: Record<string, number>; glTotal: number;
  /** Jenis sekarang ≠ akun tempat nilainya tercatat: saldo GL yang perlu direklas ke akun jenis sekarang (+ = Dr akun jenis sekarang / Cr akun lama) */ reklas: { dari: string; ke: string; nilai: number }[];
  catatan: string[];
  /** PERKIRAAN bagian stok awal (ref AWAL / CUTOVER / STOK_AWAL / SALDO) yang dibukukan sebagai jurnal massal (tidak menempel per barang) = nilai mutasi stok awal − jurnal yang sudah menempel */
  awalEstimasi: number;
  /** Saldo GL menempel + perkiraan stok awal */ glDenganAwal: number;
  /** Nilai stok − glDenganAwal: + = GL (dengan stok awal) lebih kecil dari stok (persediaan kurang), − = GL lebih besar dari stok */ selisihNilai: number;
  /** Nilai HPP yang dibukukan lewat keluaran barang ini (LPH / JUAL / OPN …) = batas koreksi HPP berlebih */ hppKeluar: number;
};

/**
 * READ-ONLY. Per barang: nilai mutasi stok vs jurnal persediaan yang MENEMPEL ke barang itu, per jenis referensi dan akun (1-1401/1-1402/1-1403).
 * Jurnal yang menempel: (a) jurnal mutasi (source STOK, StockMovement.journalId); (b) jurnal setoran borongan (source BORONGAN, ref HSB:<id>): debit akun persediaan
 * = kapitalisasi barang hasil (bahan + upah + overhead); (c) jurnal pembalik keduanya. TIDAK menempel per barang: jurnal laporan shift (LAPORAN_SHIFT: nilai bahan
 * resep, setengah jadi bernilai resep) dan stok awal massal — ditampilkan sebagai catatan, bukan angka.
 */
export async function diagnosaPersediaanItem(db: Db, skus: string[]): Promise<PersediaanItem[]> {
  const items = await db.item.findMany({ where: { sku: { in: skus } }, orderBy: { sku: "asc" } });
  const accs = await db.coaAccount.findMany({ where: { code: { in: INV } }, select: { id: true, code: true } });
  const codeOf = new Map(accs.map((a) => [a.id, a.code]));
  const out: PersediaanItem[] = [];
  for (const it of items) {
    const mvs = await db.stockMovement.findMany({ where: { itemId: it.id }, select: { id: true, ref: true, qty: true, unitCost: true, fromLocationId: true, toLocationId: true, journalId: true } });
    const mutasi = new Map<string, number>(); // `${akun}|${grup}`
    const jurnal = new Map<string, number>();
    const akunJenis = INVENTORY_COA[it.type];
    let qty = 0;
    for (const m of mvs) {
      const q = Number(m.qty);
      if (m.toLocationId) qty += q;
      if (m.fromLocationId) qty -= q;
      const sign = m.toLocationId && !m.fromLocationId ? 1 : m.fromLocationId && !m.toLocationId ? -1 : 0;
      if (!sign) continue;
      const k = `${akunJenis}|${grup(m.ref)}`;
      mutasi.set(k, (mutasi.get(k) ?? 0) + sign * r0(q * Number(m.unitCost)));
    }
    const addJ = (akun: string, g: string, v: number) => jurnal.set(`${akun}|${g}`, (jurnal.get(`${akun}|${g}`) ?? 0) + v);
    const attributed = new Set<string>();
    // (a) jurnal mutasi
    const jIds = mvs.map((m) => m.journalId).filter((x): x is string => !!x);
    const gOfJ = new Map(mvs.filter((m) => m.journalId).map((m) => [m.journalId!, grup(m.ref)]));
    for (const l of jIds.length ? await db.journalLine.findMany({ where: { journalId: { in: jIds }, accountId: { in: accs.map((a) => a.id) } }, select: { journalId: true, accountId: true, debit: true, credit: true } }) : []) {
      addJ(codeOf.get(l.accountId)!, gOfJ.get(l.journalId) ?? "(lain)", Number(l.debit) - Number(l.credit));
      attributed.add(l.journalId);
    }
    // (b) jurnal setoran borongan: ref HSB:<resultId>; hanya baris DEBIT persediaan (kapitalisasi barang hasil) dari mutasi masuk barang ini
    const hsb = [...new Set(mvs.filter((m) => m.toLocationId && !m.fromLocationId && /^HSB:/.test(m.ref ?? "")).map((m) => m.ref!.slice(4)))];
    const bor = hsb.length ? await db.journal.findMany({ where: { source: "BORONGAN", sourceId: { in: hsb } }, select: { id: true } }) : [];
    for (const l of bor.length ? await db.journalLine.findMany({ where: { journalId: { in: bor.map((j) => j.id) }, accountId: { in: accs.map((a) => a.id) }, debit: { gt: 0 } }, select: { accountId: true, debit: true } }) : []) addJ(codeOf.get(l.accountId)!, "HSB", Number(l.debit));
    // (c) pembalik: jurnal mutasi (semua baris persediaan, tanda terbalik sudah di baris) & pembalik borongan (hanya kredit persediaan)
    const parents = [...jIds, ...bor.map((j) => j.id)];
    const borIds = new Set(bor.map((j) => j.id));
    const revs = parents.length ? await db.journal.findMany({ where: { reversalOfId: { in: parents } }, select: { id: true, reversalOfId: true } }) : [];
    for (const l of revs.length ? await db.journalLine.findMany({ where: { journalId: { in: revs.map((j) => j.id) }, accountId: { in: accs.map((a) => a.id) } }, select: { journalId: true, accountId: true, debit: true, credit: true } }) : []) {
      const parent = revs.find((r) => r.id === l.journalId)!.reversalOfId!;
      if (borIds.has(parent)) { if (Number(l.credit) > 0) addJ(codeOf.get(l.accountId)!, "HSB", -Number(l.credit)); }
      else addJ(codeOf.get(l.accountId)!, gOfJ.get(parent) ?? "(lain)", Number(l.debit) - Number(l.credit));
    }
    // (d) reklas jenis barang (koreksi:reklas-tipe / ganti jenis lewat Master data): jurnal source KOREKSI_TIPE_ITEM, sourceId diawali id barang
    const rk = await db.journal.findMany({ where: { source: "KOREKSI_TIPE_ITEM", sourceId: { startsWith: `${it.id}:` } }, select: { id: true } });
    for (const l of rk.length ? await db.journalLine.findMany({ where: { journalId: { in: rk.map((j) => j.id) }, accountId: { in: accs.map((a) => a.id) } }, select: { accountId: true, debit: true, credit: true } }) : []) addJ(codeOf.get(l.accountId)!, "REKLAS", Number(l.debit) - Number(l.credit));
    // (e) koreksi HPP Single Pack (koreksi:hpp-single-pack)
    const kh = await db.journal.findMany({ where: { source: "KOREKSI_HPP_SINGLE_PACK", sourceId: { startsWith: `${it.id}:` } }, select: { id: true } });
    for (const l of kh.length ? await db.journalLine.findMany({ where: { journalId: { in: kh.map((j) => j.id) }, accountId: { in: accs.map((a) => a.id) } }, select: { accountId: true, debit: true, credit: true } }) : []) addJ(codeOf.get(l.accountId)!, "KOREKSI-HPP", Number(l.debit) - Number(l.credit));
    const keys = new Set([...mutasi.keys(), ...jurnal.keys()]);
    const rows: PersediaanRow[] = [...keys].map((k) => {
      const [akun, g] = [k.slice(0, k.indexOf("|")), k.slice(k.indexOf("|") + 1)];
      const mu = mutasi.get(k) ?? 0, jr = jurnal.get(k) ?? 0;
      return { grup: g, akun, mutasi: mu, jurnal: jr, selisih: jr - mu };
    }).filter((r) => r.mutasi !== 0 || r.jurnal !== 0).sort((a, b) => a.akun.localeCompare(b.akun) || Math.abs(b.selisih) - Math.abs(a.selisih));
    const glPerAkun: Record<string, number> = {};
    for (const [k, v] of jurnal) { const a = k.slice(0, k.indexOf("|")); glPerAkun[a] = (glPerAkun[a] ?? 0) + v; }
    const glTotal = Object.values(glPerAkun).reduce((a, b) => a + b, 0);
    const reklas = Object.entries(glPerAkun).filter(([a, v]) => a !== akunJenis && Math.abs(v) > 1).map(([a, v]) => ({ dari: a, ke: akunJenis, nilai: r0(v) }));
    const catatan = ["Jurnal laporan shift (LAPORAN_SHIFT: nilai bahan resep, setengah jadi bernilai resep) dan stok awal massal tidak menempel per barang: tidak ikut di kolom jurnal.", "Kolom mutasi memakai harga SAAT mutasi (bukan harga rata-rata sekarang); nilai stok = qty × harga rata-rata sekarang."];
    if (reklas.length) catatan.push(`Nilai tercatat di akun selain akun jenis (${akunJenis}): reklas ${reklas.map((r) => `${r.dari} → ${r.ke} Rp ${r.nilai.toLocaleString("id-ID")}`).join(", ")}.`);
    const AWAL = new Set(["AWAL", "CUTOVER", "STOK_AWAL", "SALDO"]);
    const awalEstimasi = Math.max(0, rows.filter((r) => AWAL.has(r.grup)).reduce((a, r) => a + r.mutasi - r.jurnal, 0));
    const nilaiStok = r0(qty * Number(it.avgCost));
    const hppKeluar = Math.abs(rows.filter((r) => ["LPH", "JUAL", "OPN"].includes(r.grup) && r.mutasi < 0).reduce((a, r) => a + r.mutasi, 0));
    out.push({ sku: it.sku, name: it.name, type: it.type, akunJenis, avgCost: Number(it.avgCost), qty: Math.round(qty * 1000) / 1000, nilaiStok, rows, glPerAkun, glTotal, reklas, catatan, awalEstimasi, glDenganAwal: glTotal + awalEstimasi, selisihNilai: nilaiStok - (glTotal + awalEstimasi), hppKeluar });
  }
  return out;
}
