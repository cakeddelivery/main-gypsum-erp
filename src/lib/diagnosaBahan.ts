import type { Prisma, PrismaClient } from "@prisma/client";
import { locationSettings } from "./stock";

type Db = PrismaClient | Prisma.TransactionClient;
const EPS = 0.0005;
const r3 = (n: number) => Math.round(n * 1000) / 1000;
const hari = (d: Date) => d.toISOString().slice(0, 16).replace("T", " ");
const grup = (ref: string | null) => (ref ? /^[A-Za-z]+/.exec(ref.replace(/^BATAL[ -]/i, ""))?.[0]?.toUpperCase() ?? "(lain)" : "(tanpa ref)");

export type BahanDiag = {
  sku: string; name: string; unit: string; hppUnit: string | null; hppFactor: number; divisi: string | null;
  saldo: { lokasi: string; qty: number; gudang: boolean }[]; saldoGudang: number; total: number;
  /** Barang masuk yang diinput divisi di laporan shift tetapi belum ditautkan ke Pembelian: FISIK ada, stok sistem belum bertambah */
  pending: { nomor: string; qty: number; waktu: string; pemasok: string | null; laporan: string }[]; pendingQty: number;
  /** Saldo gudang + barang masuk belum tertaut = perkiraan fisik di gudang */ perkiraanFisik: number;
  mutasi: { grup: string; masuk: number; keluar: number }[];
  hitungan: { tanggal: string; laporan: string; qty: number }[];
  opnameTerakhir: { waktu: string; qty: number; arah: string; lokasi: string; ref: string | null }[];
  krm30hari: number; keluarBesar: { waktu: string; ref: string | null; qty: number; lokasi: string }[];
  vonis: string[];
};

/** READ-ONLY. Mengapa stok bahan (mis. cat kiloan) minus di gudang bahan baku: barang masuk belum tertaut, satuan salah, lokasi hitungan, pemakaian. */
export async function diagnosaBahan(db: Db, opt: { skus?: string[]; nama?: string }): Promise<BahanDiag[]> {
  const items = await db.item.findMany({
    where: { type: "BAHAN_BAKU", OR: [...(opt.skus?.length ? [{ sku: { in: opt.skus } }] : []), ...(opt.nama ? [{ name: { contains: opt.nama, mode: "insensitive" as const } }] : [])] },
    orderBy: { sku: "asc" }, include: { division: { select: { name: true } } },
  });
  const locs = await locationSettings(db as never);
  const names = new Map((await db.location.findMany({ select: { id: true, name: true } })).map((l) => [l.id, l.name]));
  const out: BahanDiag[] = [];
  for (const it of items) {
    const mvs = await db.stockMovement.findMany({ where: { itemId: it.id }, orderBy: { date: "asc" }, select: { date: true, ref: true, qty: true, note: true, type: true, fromLocationId: true, toLocationId: true } });
    const bal = new Map<string, number>();
    const per = new Map<string, { masuk: number; keluar: number }>();
    for (const m of mvs) {
      const q = Number(m.qty);
      const g = grup(m.ref);
      const p = per.get(g) ?? { masuk: 0, keluar: 0 };
      if (m.toLocationId) { bal.set(m.toLocationId, (bal.get(m.toLocationId) ?? 0) + q); if (!m.fromLocationId) p.masuk += q; }
      if (m.fromLocationId) { bal.set(m.fromLocationId, (bal.get(m.fromLocationId) ?? 0) - q); if (!m.toLocationId) p.keluar += q; }
      per.set(g, p);
    }
    const saldo = [...bal].map(([id, qty]) => ({ id, lokasi: names.get(id) ?? id, qty: r3(qty), gudang: id === locs.raw })).filter((x) => Math.abs(x.qty) > EPS);
    const saldoGudang = r3(bal.get(locs.raw ?? "") ?? 0);
    const total = r3([...bal.values()].reduce((a, b) => a + b, 0));
    const pend = await db.shiftReceipt.findMany({ where: { itemId: it.id, purchaseId: null }, orderBy: { receivedAt: "asc" }, include: { report: { include: { division: { select: { name: true } }, shift: { select: { name: true } } } } } });
    const pendingQty = r3(pend.reduce((a, x) => a + Number(x.qty), 0));
    const reports = it.divisionId ? await db.shiftReport.findMany({ where: { divisionId: it.divisionId, status: { not: "DRAFT" } }, orderBy: [{ date: "desc" }, { createdAt: "desc" }], take: 5, include: { shift: { select: { name: true } } } }) : [];
    const hitungan: BahanDiag["hitungan"] = [];
    for (const r of reports) {
      const row = (Array.isArray(r.stockCount) ? (r.stockCount as { itemId?: string; qty?: number | null }[]) : []).find((x) => x?.itemId === it.id);
      if (row && typeof row.qty === "number") hitungan.push({ tanggal: r.date.toISOString().slice(0, 10), laporan: `${r.shift.name}${r.stockApplied ? "" : " (stok belum diterapkan)"}`, qty: row.qty });
    }
    const opn = mvs.filter((m) => /^LAP:/i.test(m.ref ?? "")).slice(-5).map((m) => ({ waktu: hari(m.date), qty: Number(m.qty), arah: m.toLocationId ? "+" : "−", lokasi: names.get((m.toLocationId ?? m.fromLocationId)!) ?? "?", ref: m.ref }));
    const since = Date.now() - 30 * 86400_000;
    const krm30hari = r3(mvs.filter((m) => /^KRM/i.test(m.ref ?? "") && m.date.getTime() >= since && !/^BATAL/i.test(m.ref ?? "") && m.toLocationId && m.toLocationId !== locs.raw).reduce((a, m) => a + Number(m.qty), 0));
    const keluar = mvs.filter((m) => m.fromLocationId && !m.toLocationId).map((m) => ({ waktu: hari(m.date), ref: m.ref, qty: Number(m.qty), lokasi: names.get(m.fromLocationId!) ?? "?" }));
    const keluarBesar = [...keluar].sort((a, b) => b.qty - a.qty).slice(0, 5);
    const f = Number(it.hppFactor);

    const vonis: string[] = [];
    if (saldoGudang < -EPS) {
      if (pendingQty > EPS) vonis.push(`Gudang bahan MINUS ${saldoGudang} ${it.unit}, tetapi ada ${pend.length} barang masuk laporan shift BELUM TERTAUT ke Pembelian (${pendingQty} ${it.unit}, fisik sudah ada). Saldo gudang + barang masuk = ${r3(saldoGudang + pendingQty)} ${it.unit}${saldoGudang + pendingQty >= -EPS ? " → minus hanya karena belum ditautkan: tautkan di Stok › Pembelian (butuh Owner/Admin)" : " → masih minus walau semuanya ditautkan: ada pemakaian/KRM/satuan yang tidak tercatat"}.`);
      else vonis.push(`Gudang bahan MINUS ${saldoGudang} ${it.unit} dan TIDAK ada barang masuk laporan yang belum tertaut: penyebab bukan barang masuk. Periksa keluaran besar (KRM/KONSUMSI/HSB/LPH) dan satuan di bawah, serta hitungan stok akhir (LAP) yang belum diterapkan.`);
    }
    if (pendingQty > EPS && saldoGudang >= -EPS) vonis.push(`Ada ${pend.length} barang masuk laporan belum tertaut (${pendingQty} ${it.unit}): stok sistem gudang kurang sebesar itu dibanding fisik sampai ditautkan ke Pembelian.`);
    if (f > 1 && it.hppUnit) {
      const salah = keluar.filter((x) => /^(HSB|LPH|KRM|BGI)/i.test(grup(x.ref)) && x.qty >= f);
      if (salah.length) vonis.push(`Satuan: stok dalam ${it.unit}, resep dalam ${it.hppUnit} (1 ${it.unit} = ${f} ${it.hppUnit}). ${salah.length} pengeluaran bernilai ≥ ${f} (mis. ${salah[0].qty} pada ${salah[0].waktu} ${salah[0].ref ?? ""}) — bila angka itu sebenarnya ${it.hppUnit}, satuan tercatat salah (nilai harus dibagi ${f}).`);
    }
    const nonRaw = saldo.filter((x) => !x.gudang && x.qty < -EPS);
    if (nonRaw.length) vonis.push(`Saldo minus di lokasi lain: ${nonRaw.map((x) => `${x.lokasi} ${x.qty}`).join(", ")} (titik/driver: pemakaian lebih besar dari kiriman).`);
    const lap = opn[opn.length - 1];
    if (lap && lap.lokasi !== (names.get(locs.raw ?? "") ?? "")) vonis.push(`Penyesuaian hitungan laporan terakhir (LAP) dibukukan di ${lap.lokasi}, bukan gudang bahan baku (${names.get(locs.raw ?? "") ?? "?"}).`);
    if (!hitungan.length && it.divisionId) vonis.push("Tidak ada hitungan stok akhir bahan ini di 5 laporan terakhir divisinya.");
    out.push({ sku: it.sku, name: it.name, unit: it.unit, hppUnit: it.hppUnit, hppFactor: f, divisi: it.division?.name ?? null, saldo: saldo.map((x) => ({ lokasi: x.lokasi, qty: x.qty, gudang: x.gudang })), saldoGudang, total,
      pending: pend.map((x) => ({ nomor: x.number, qty: Number(x.qty), waktu: hari(x.receivedAt), pemasok: x.supplierName, laporan: `${x.report.division.name} ${x.report.shift.name} ${x.report.date.toISOString().slice(0, 10)}` })), pendingQty, perkiraanFisik: r3(saldoGudang + pendingQty),
      mutasi: [...per].map(([g, v]) => ({ grup: g, masuk: r3(v.masuk), keluar: r3(v.keluar) })).sort((a, b) => b.keluar + b.masuk - (a.keluar + a.masuk)), hitungan, opnameTerakhir: opn, krm30hari, keluarBesar, vonis });
  }
  return out;
}

export type BarangMasukRow = { nomor: string; item: string; qty: number; unit: string; pemasok: string | null; waktu: string; tertaut: string | null; mutasiStok: boolean; catatan: string };
export type BarangMasukLaporan = { id: string; divisi: string; tanggal: string; shift: string; status: string; stokDiterapkan: boolean; barangMasuk: BarangMasukRow[]; hitungan: { item: string; qty: number }[]; lap: { item: string; arah: string; qty: number }[]; vonis: string[] };

/** READ-ONLY. Barang masuk yang diinput divisi lewat laporan shift per laporan: tersimpan? tertaut ke Pembelian? menghasilkan mutasi stok? */
export async function diagnosaBarangMasuk(db: Db, opt: { divisi?: string; terakhir: number }): Promise<{ laporan: BarangMasukLaporan[]; belumTertaut: { divisi: string; jumlah: number; hariTertua: number }[] }> {
  const q = opt.divisi?.trim();
  const divs = await db.division.findMany({ where: q ? { OR: [{ name: { contains: q, mode: "insensitive" } }, { code: { contains: q, mode: "insensitive" } }] } : {}, select: { id: true, name: true } });
  const reports = await db.shiftReport.findMany({ where: { divisionId: { in: divs.map((d) => d.id) } }, orderBy: [{ date: "desc" }, { createdAt: "desc" }], take: opt.terakhir, include: { shift: true, division: { select: { name: true } } } });
  const laporan: BarangMasukLaporan[] = [];
  for (const r of reports) {
    const rc = await db.shiftReceipt.findMany({ where: { reportId: r.id }, orderBy: { number: "asc" }, include: { item: { select: { name: true, unit: true } } } });
    const purchases = new Map((await db.purchase.findMany({ where: { id: { in: rc.map((x) => x.purchaseId).filter((x): x is string => !!x) } }, select: { id: true, number: true } })).map((p) => [p.id, p.number]));
    const rows: BarangMasukRow[] = [];
    for (const x of rc) {
      const nomor = x.purchaseId ? purchases.get(x.purchaseId) ?? null : null;
      const mv = nomor ? await db.stockMovement.count({ where: { itemId: x.itemId, ref: nomor, type: "PENERIMAAN" } }) : 0;
      rows.push({ nomor: x.number, item: x.item.name, qty: Number(x.qty), unit: x.item.unit, pemasok: x.supplierName, waktu: hari(x.receivedAt), tertaut: nomor, mutasiStok: mv > 0, catatan: !x.purchaseId ? "BELUM tertaut: tidak ada mutasi stok" : mv > 0 ? "tertaut, stok masuk" : "tertaut tetapi tidak ada mutasi PENERIMAAN (periksa pesanan/penerimaan)" });
    }
    const lapMv = await db.stockMovement.findMany({ where: { ref: `LAP:${r.id}` }, select: { itemId: true, qty: true, toLocationId: true, item: { select: { name: true } } } });
    const cnt = (Array.isArray(r.stockCount) ? (r.stockCount as { itemId?: string; name?: string; qty?: number | null }[]) : []).filter((x) => typeof x?.qty === "number").map((x) => ({ item: x.name ?? x.itemId ?? "?", qty: x.qty as number }));
    const vonis: string[] = [];
    const belum = rows.filter((x) => !x.tertaut);
    if (belum.length) vonis.push(`${belum.length} barang masuk belum tertaut ke Pembelian → TIDAK ada mutasi stok; stok sistem kurang sebesar jumlahnya sampai Owner/Admin menautkan (Stok › Pembelian).`);
    if (rows.some((x) => x.tertaut && !x.mutasiStok)) vonis.push("Ada barang masuk tertaut ke pembelian tetapi tanpa mutasi PENERIMAAN (pesanan belum diterima?).");
    if (!rows.length && !r.stockApplied) vonis.push("Tidak ada barang masuk tercatat dan stok akhir belum diterapkan (laporan draf?).");
    laporan.push({ id: r.id, divisi: r.division.name, tanggal: r.date.toISOString().slice(0, 10), shift: r.shift.name, status: r.status, stokDiterapkan: r.stockApplied, barangMasuk: rows, hitungan: cnt, lap: lapMv.map((m) => ({ item: m.item.name, arah: m.toLocationId ? "+" : "−", qty: Number(m.qty) })), vonis });
  }
  const unl = await db.shiftReceipt.findMany({ where: { purchaseId: null }, select: { divisionId: true, receivedAt: true } });
  const nm = new Map((await db.division.findMany({ select: { id: true, name: true } })).map((d) => [d.id, d.name]));
  const agg = new Map<string, { jumlah: number; tertua: number }>();
  for (const u of unl) { const a = agg.get(u.divisionId) ?? { jumlah: 0, tertua: Infinity }; a.jumlah++; a.tertua = Math.min(a.tertua, u.receivedAt.getTime()); agg.set(u.divisionId, a); }
  return { laporan, belumTertaut: [...agg].map(([id, a]) => ({ divisi: nm.get(id) ?? id, jumlah: a.jumlah, hariTertua: Math.floor((Date.now() - a.tertua) / 86400_000) })).sort((a, b) => b.jumlah - a.jumlah) };
}

