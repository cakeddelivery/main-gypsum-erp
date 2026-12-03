import type { Prisma, PrismaClient, ProductVariant } from "@prisma/client";
import { diagnoseSinglePack } from "./singlePackDiag";
import { SINGLE_PACK_VARIANTS } from "./singlePackFix";
import { locationOfType, locationSettings } from "./stock";
import { shiftEndAt } from "./shiftReport";

/**
 * Diagnosis READ-ONLY alur Single Pack per series: barang mana yang MENERIMA hasil (masuk), barang mana yang DIPAKAI Packing (keluar),
 * apa saja mutasi ber-ref SETUP:* (tanggal, catatan), dan keluaran tugas borongan Assembling. Jawab: apakah hasil produksi masuk ke barang
 * lain daripada yang dipakai Packing, dan apakah pemakaian berlanjut ke barang lama SETELAH penyatuan (SETUP:SATUKAN-SP).
 */
type Db = PrismaClient | Prisma.TransactionClient;
const r3 = (n: number) => Math.round(n * 1000) / 1000;
const WORD: Record<string, RegExp> = { HEWAN: /hewan/i, COWOK: /cowok/i, CEWEK: /cewek/i, TRANSPORTASI: /transport/i };

export type RefFlow = { ref: string; masuk: number; keluar: number; pertama: string; terakhir: string; catatan: string | null };
export type Pasangan = { sku: string; name: string; active: boolean; arah: "masuk" | "keluar"; qty: number; tanggal: string; saldo: { lokasi: string; qty: number }[] };
export type ItemAlur = { id: string; avgCost: number; sku: string; name: string; type: string; active: boolean; saldo: { lokasiId: string; lokasi: string; qty: number }[]; flows: RefFlow[]; /** Keluar (bukan SETUP/REKON) bertanggal SETELAH mutasi SETUP terakhir barang ini */ keluarSetelahSetup: number; /** Terakhir ada mutasi SETUP */ setupTerakhir: string | null; usedBy: string[]; flowItem: boolean;
  /** Stok awal (ref AWAL/CUTOVER/STOK_AWAL): tanggal dan jumlah; keluar (pemakaian bukan SETUP/REKON) sebelum vs sesudah tanggal itu; saldo bila hanya dihitung sejak stok awal */
  awal: { tanggal: string; qty: number } | null; keluarSebelumAwal: number; keluarSesudahAwal: number; saldoSejakAwal: number | null;
  /** Pasangan mutasi SETUP:SATUKAN-SP (barang lawan: arah dari sisi BARANG LAWAN) beserta saldonya sekarang */
  pasangan: Pasangan[] };
export type TugasKeluaran = { code: string; name: string; outputSku: string | null; outputName: string | null; setoran: number };
export type AlurVariant = { variant: ProductVariant; items: ItemAlur[]; tugas: TugasKeluaran[]; vonis: string[] };

/** Kunci ref yang dikelompokkan: "SETUP:SATUKAN-SP" tetap utuh; "LPH:abc:1" → "LPH"; "PND:001" → "PND" */
const refKey = (ref: string | null) => (!ref ? "(tanpa ref)" : /^(SETUP|REKON|OPT):[^:]+/i.test(ref) ? ref.replace(/^BATAL[ -]/i, "BATAL ").split(":").slice(0, 2).join(":") : (/^[A-Za-z]+/.exec(ref.replace(/^BATAL[ -]/i, ""))?.[0]?.toUpperCase() ?? "(lain)"));

export async function diagnosaSinglePackAlur(db: Db): Promise<AlurVariant[]> {
  const diag = await diagnoseSinglePack(db as never);
  const out: AlurVariant[] = [];
  const avg = new Map((await db.item.findMany({ where: { id: { in: diag.flatMap((d) => d.items.map((i) => i.id)) } }, select: { id: true, avgCost: true } })).map((i) => [i.id, i.avgCost]));
  const locName = new Map((await db.location.findMany({ select: { id: true, name: true } })).map((l) => [l.id, l.name]));
  for (const d of diag) {
    const items: ItemAlur[] = [];
    for (const it of d.items) {
      const mvs = await db.stockMovement.findMany({ where: { itemId: it.id }, select: { ref: true, qty: true, date: true, note: true, fromLocationId: true, toLocationId: true }, orderBy: { date: "asc" } });
      const per = new Map<string, RefFlow>();
      const bal = new Map<string, number>();
      let setupAt: Date | null = null;
      for (const m of mvs) {
        const k = refKey(m.ref), q = Number(m.qty);
        const f = per.get(k) ?? { ref: k, masuk: 0, keluar: 0, pertama: m.date.toISOString().slice(0, 10), terakhir: "", catatan: null };
        if (m.toLocationId) { f.masuk += q; bal.set(m.toLocationId, (bal.get(m.toLocationId) ?? 0) + q); }
        if (m.fromLocationId) { f.keluar += q; bal.set(m.fromLocationId, (bal.get(m.fromLocationId) ?? 0) - q); }
        f.terakhir = m.date.toISOString().slice(0, 10);
        if (!f.catatan && m.note && /^SETUP|^REKON/i.test(k)) f.catatan = m.note.slice(0, 120);
        per.set(k, f);
        if (/^SETUP:SATUKAN/i.test(k)) setupAt = m.date;
      }
      const isAwal = (m: { ref: string | null }) => /^(AWAL|CUTOVER|STOK_AWAL)\b/i.test(refKey(m.ref));
      const awalMv = mvs.filter((m) => m.toLocationId && isAwal(m));
      const awalAt = awalMv.length ? awalMv.reduce((a, m) => (m.date < a ? m.date : a), awalMv[0].date) : null;
      const awalQty = awalMv.reduce((a, m) => a + Number(m.qty), 0);
      const pakai = (m: { ref: string | null; fromLocationId: string | null; toLocationId: string | null }) => !!m.fromLocationId && !m.toLocationId && !/^(SETUP|REKON)/i.test(refKey(m.ref));
      const sebelum = awalAt ? mvs.filter((m) => pakai(m) && m.date < awalAt).reduce((a, m) => a + Number(m.qty), 0) : 0;
      const sesudah = awalAt ? mvs.filter((m) => pakai(m) && m.date >= awalAt).reduce((a, m) => a + Number(m.qty), 0) : 0;
      const pasangan: Pasangan[] = [];
      for (const m of mvs.filter((x) => /^SETUP:SATUKAN/i.test(refKey(x.ref)) && x.ref)) {
        const lawan = await db.stockMovement.findMany({ where: { ref: m.ref, date: m.date, itemId: { not: it.id } }, select: { itemId: true, qty: true, fromLocationId: true, toLocationId: true, item: { select: { sku: true, name: true, active: true } } } });
        for (const l of lawan) {
          const sal = await db.stockMovement.findMany({ where: { itemId: l.itemId }, select: { qty: true, fromLocationId: true, toLocationId: true } });
          const b = new Map<string, number>();
          for (const x of sal) { if (x.toLocationId) b.set(x.toLocationId, (b.get(x.toLocationId) ?? 0) + Number(x.qty)); if (x.fromLocationId) b.set(x.fromLocationId, (b.get(x.fromLocationId) ?? 0) - Number(x.qty)); }
          pasangan.push({ sku: l.item.sku, name: l.item.name, active: l.item.active, arah: l.toLocationId ? "masuk" : "keluar", qty: r3(Number(l.qty)), tanggal: m.date.toISOString().slice(0, 10), saldo: [...b].filter(([, q]) => Math.abs(q) > 0.0005).map(([lid, q]) => ({ lokasi: locName.get(lid) ?? lid, qty: r3(q) })) });
        }
      }
      const after = setupAt ? mvs.filter((m) => m.date > setupAt! && m.fromLocationId && !m.toLocationId && !/^(SETUP|REKON)/i.test(refKey(m.ref))).reduce((a, m) => a + Number(m.qty), 0) : 0;
      items.push({
        id: it.id, avgCost: Number(avg.get(it.id) ?? 0), sku: it.sku, name: it.name, type: it.type, active: it.active, usedBy: it.usedBy, flowItem: it.id === d.flowItemId,
        saldo: [...bal].filter(([, q]) => Math.abs(q) > 0.0005).map(([l, q]) => ({ lokasiId: l, lokasi: locName.get(l) ?? l, qty: r3(q) })),
        flows: [...per.values()].map((f) => ({ ...f, masuk: r3(f.masuk), keluar: r3(f.keluar) })).sort((a, b) => b.masuk + b.keluar - (a.masuk + a.keluar)),
        awal: awalAt ? { tanggal: awalAt.toISOString().slice(0, 10), qty: r3(awalQty) } : null, keluarSebelumAwal: r3(sebelum), keluarSesudahAwal: r3(sesudah), saldoSejakAwal: awalAt ? r3(awalQty - sesudah) : null, pasangan,
        keluarSetelahSetup: r3(after), setupTerakhir: setupAt ? setupAt.toISOString().slice(0, 10) : null,
      });
    }
    // Tugas borongan Assembling untuk series ini: barang keluarannya + total setoran
    const w = WORD[d.variant];
    const tasks = await db.pieceTask.findMany({ select: { id: true, code: true, name: true, outputItem: { select: { sku: true, name: true } } } });
    const tugas: TugasKeluaran[] = [];
    for (const t of tasks.filter((x) => w.test(x.name) && !/cat/i.test(x.name))) {
      const sum = await db.boronganResult.aggregate({ where: { taskId: t.id }, _sum: { qty: true } });
      tugas.push({ code: t.code, name: t.name, outputSku: t.outputItem?.sku ?? null, outputName: t.outputItem?.name ?? null, setoran: Number(sum._sum.qty ?? 0) });
    }
    const vonis: string[] = [];
    const masukLPH = items.filter((i) => i.flows.some((f) => f.ref === "LPH" && f.masuk > 0));
    const pakai = items.filter((i) => i.flows.some((f) => f.ref === "LPH" && f.keluar > 0));
    if (!masukLPH.length) vonis.push(`Tidak ada barang kandidat yang menerima hasil lewat LPH (laporan shift)${tugas.some((t) => t.setoran > 0) ? `; hasil Assembling masuk lewat setoran borongan (${tugas.map((t) => `${t.code}→${t.outputSku ?? "tanpa barang keluaran"} ${t.setoran}`).join(", ")})` : ""}`);
    for (const p of pakai) {
      const sumber = tugas.filter((t) => t.outputSku && t.outputSku !== p.sku && t.setoran > 0);
      if (sumber.length) vonis.push(`${p.sku} dipakai Packing (LPH keluar) tetapi hasil borongan Assembling masuk ke ${sumber.map((t) => t.outputSku).join(", ")}: barang hasil ≠ barang dipakai`);
      else if (!tugas.some((t) => t.outputSku === p.sku)) vonis.push(`${p.sku} dipakai Packing tetapi bukan barang keluaran tugas borongan mana pun${tugas.length ? "" : " (tugas Assembling series ini tidak ditemukan)"}: stok tidak pernah bertambah dari hasil`);
    }
    for (const i of items.filter((x) => x.keluarSetelahSetup > 0)) vonis.push(`${i.sku}: setelah penyatuan (${i.setupTerakhir}) masih ada pemakaian ${i.keluarSetelahSetup} pcs ke barang ini${i.flowItem ? "" : " padahal bukan flowItem laporan shift sekarang (BOM / resep / laporan lama masih menunjuk ke sini)"}`);
    for (const i of items.filter((x) => x.awal && x.keluarSebelumAwal > 0)) vonis.push(`${i.sku}: stok awal ${i.awal!.qty} bertanggal ${i.awal!.tanggal}, tetapi pemakaian ${i.keluarSebelumAwal} pcs tercatat SEBELUM tanggal itu: bila stok awal = hitungan fisik pada tanggal itu, pemakaian sebelumnya terhitung dobel (saldo sejak stok awal ${i.saldoSejakAwal})`);
    for (const i of items) for (const q of i.pasangan.filter((x) => x.arah === "masuk")) vonis.push(`${i.sku}: penyatuan SETUP memindahkan ${q.qty} pcs KE ${q.sku} "${q.name}" (${q.active ? "aktif" : "nonaktif"}); saldo ${q.sku} sekarang ${q.saldo.map((x) => `${x.lokasi} ${x.qty}`).join(", ") || "0"}`);
    out.push({ variant: d.variant, items, tugas, vonis });
  }
  return out;
}
export { SINGLE_PACK_VARIANTS };

export type PindahSaldo = { variant: ProductVariant; dari: ItemAlur; ke: ItemAlur; lokasiId: string; lokasi: string; qty: number; sameValue: boolean };
export type PetaTugas = { variant: ProductVariant; code: string; dari: string | null; ke: string };

/**
 * Rencana koreksi: (1) flowItem laporan shift (barang yang dipakai Packing) minus di suatu lokasi sedangkan barang Single Pack LAIN seri yang sama plus di lokasi itu
 * → pindahkan sebesar min(minus, plus) lewat penyesuaian berpasangan (ref SETUP:SATUKAN-SP-LANJUT); (2) tugas borongan Assembling seri ini yang barang keluarannya
 * bukan flowItem → arahkan ke flowItem agar hasil berikutnya masuk ke barang yang dipakai Packing.
 */
export async function planSinglePackSaldo(db: Db): Promise<{ pindah: PindahSaldo[]; peta: PetaTugas[]; alur: AlurVariant[] }> {
  const alur = await diagnosaSinglePackAlur(db);
  const pindah: PindahSaldo[] = [];
  const peta: PetaTugas[] = [];
  for (const v of alur) {
    const target = v.items.find((i) => i.flowItem);
    if (!target) continue;
    for (const neg of target.saldo.filter((s) => s.qty < -0.0005)) {
      let need = -neg.qty;
      for (const src of v.items.filter((i) => i.id !== target.id)) {
        const pos = src.saldo.find((s) => s.lokasiId === neg.lokasiId && s.qty > 0.0005);
        if (!pos || need <= 0.0005) continue;
        const q = r3(Math.min(need, pos.qty));
        pindah.push({ variant: v.variant, dari: src, ke: target, lokasiId: neg.lokasiId, lokasi: neg.lokasi, qty: q, sameValue: src.avgCost === target.avgCost });
        need = r3(need - q);
      }
    }
    for (const t of v.tugas) if (t.outputSku && t.outputSku !== target.sku) peta.push({ variant: v.variant, code: t.code, dari: t.outputSku, ke: target.sku });
  }
  return { pindah, peta, alur };
}

export type MutasiSesudah = { tanggal: string; ref: string | null; qty: number; lokasi: string };
export type OpnameSP = {
  variant: ProductVariant; item: ItemAlur; /** Lokasi benar menurut jenis barang (locationOfType); penyesuaian dibukukan di sini */ lokasiId: string; lokasi: string;
  /** TOTAL semua gudang (bahan + setengah jadi + barang jadi), bukan satu lokasi */ sekarang: number; fisik: number; delta: number; nilai: number;
  /** Saldo per gudang (hanya yang tidak nol) */ gudang: { lokasiId: string; lokasi: string; qty: number }[];
  /** Saldo di gudang BUKAN lokasi benar: stok terbelah, jalankan koreksi:lokasi-stok dulu sebelum opname disimpan */ terbelah: boolean;
  /** Saldo titik borongan / driver / divisi (tidak dihitung dalam total gudang) */ titik: number;
  /** Waktu hitungan fisik (laporan shift / --waktu-hitung); null = dianggap dihitung SEKARANG */ waktu: Date | null;
  /** Mutasi gudang SESUDAH waktu hitung (bukan opname sebelumnya; transfer antar gudang yang netto 0 tidak ditampilkan) dan jumlah bersihnya */ mutasiSesudah: MutasiSesudah[]; netSesudah: number;
  /** Saldo gudang yang diharapkan sekarang bila hitungan benar = fisik + mutasi sesudahnya */ diharapkan: number };
export type OpnameCek = { variant: ProductVariant; item: ItemAlur; sekarang: number; fisik: number; terbelah: boolean; gudang: { lokasi: string; qty: number }[]; waktu: Date | null; mutasiSesudah: MutasiSesudah[]; netSesudah: number; diharapkan: number };

/**
 * Opname Single Pack per karakter: TOTAL saldo semua gudang barang yang dipakai Packing (flowItem) disamakan dengan hitungan fisik; penyesuaian
 * dibukukan di lokasi yang benar menurut jenis barang. Bila total sudah = fisik tidak ada baris (walau saldo terbelah antar gudang: itu urusan koreksi:lokasi-stok).
 * WAKTU HITUNG: hitungan fisik berlaku pada waktu tertentu (selesai shift laporan / --waktu-hitung). Mutasi gudang SESUDAH waktu itu (setoran, penerimaan, penjualan,
 * laporan lain) bukan selisih: saldo yang diharapkan sekarang = fisik + mutasi sesudahnya, selisih = diharapkan − saldo sekarang. Tanpa waktu, hitungan dianggap SEKARANG.
 * Opname sebelumnya (ref OPN:SP:*) tidak dihitung sebagai mutasi sesudah (idempoten). Nilai = selisih × harga rata-rata (jurnal selisih persediaan).
 * `cek` (opsional) diisi semua seri yang dihitung (termasuk yang sudah sama) agar pratinjau bisa menjelaskan kenapa tidak ada penyesuaian.
 */
export async function planOpnameSinglePack(db: Db, fisik: Partial<Record<ProductVariant, number>>, cek?: OpnameCek[], waktu: Partial<Record<ProductVariant, Date | null>> = {}): Promise<OpnameSP[]> {
  const alur = await diagnosaSinglePackAlur(db);
  const locs = await locationSettings(db as never);
  const wh = new Set([locs.raw, locs.wip, locs.finished].filter((x): x is string => !!x));
  const names = new Map((await db.location.findMany({ select: { id: true, name: true } })).map((l) => [l.id, l.name]));
  const out: OpnameSP[] = [];
  for (const v of alur) {
    const f = fisik[v.variant];
    if (f === undefined) continue;
    const item = v.items.find((i) => i.flowItem);
    if (!item) continue;
    const canon = locationOfType(item.type, locs);
    if (!canon) continue;
    const lokasi = names.get(canon) ?? canon;
    const gudang = item.saldo.filter((x) => wh.has(x.lokasiId) && Math.abs(x.qty) > 0.0005);
    const sekarang = r3(gudang.reduce((a, x) => a + x.qty, 0));
    const titik = r3(item.saldo.filter((x) => !wh.has(x.lokasiId)).reduce((a, x) => a + x.qty, 0));
    const terbelah = gudang.some((x) => x.lokasiId !== canon);
    const w = waktu[v.variant] ?? null;
    const mutasiSesudah: MutasiSesudah[] = [];
    let netSesudah = 0;
    if (w) {
      const after = await db.stockMovement.findMany({ where: { itemId: item.id, date: { gt: w }, NOT: { ref: { startsWith: "OPN:SP:" } } }, orderBy: { date: "asc" }, select: { date: true, ref: true, qty: true, fromLocationId: true, toLocationId: true } });
      for (const m of after) {
        const q = Number(m.qty);
        const net = (m.toLocationId && wh.has(m.toLocationId) ? q : 0) - (m.fromLocationId && wh.has(m.fromLocationId) ? q : 0);
        if (Math.abs(net) < 0.0005) continue;
        netSesudah += net;
        mutasiSesudah.push({ tanggal: m.date.toISOString().slice(0, 16).replace("T", " "), ref: m.ref, qty: r3(net), lokasi: names.get((net > 0 ? m.toLocationId : m.fromLocationId) ?? "") ?? "?" });
      }
      netSesudah = r3(netSesudah);
    }
    const diharapkan = r3(f + netSesudah);
    const delta = r3(diharapkan - sekarang);
    cek?.push({ variant: v.variant, item, sekarang, fisik: f, terbelah, gudang: gudang.map((x) => ({ lokasi: x.lokasi, qty: x.qty })), waktu: w, mutasiSesudah, netSesudah, diharapkan });
    if (Math.abs(delta) > 0.0005) out.push({ variant: v.variant, item, lokasiId: canon, lokasi, sekarang, fisik: f, delta, nilai: Math.round(delta * item.avgCost), gudang, terbelah, titik, waktu: w, mutasiSesudah, netSesudah, diharapkan });
  }
  return out;
}

export type FisikLaporan = { variant: ProductVariant; itemSku: string; qty: number; sumber: string; /** Selesai shift laporan = waktu hitungan fisik */ waktu: Date };

/**
 * Hitungan fisik dari stok akhir (work._hasil) laporan shift TERAKHIR (Packing/Assembling, bukan draf) yang memuat barang Single Pack tiap seri.
 * `sampai` (YYYY-MM-DD) membatasi tanggal laporan; kosong = paling baru. Seri tanpa laporan yang memuat barangnya tidak muncul.
 */
export async function fisikDariLaporan(db: Prisma.TransactionClient, sampai?: string): Promise<FisikLaporan[]> {
  const { storedCounts } = await import("./shiftResultCount");
  const alur = await diagnosaSinglePackAlur(db);
  const reports = await db.shiftReport.findMany({
    where: { status: { not: "DRAFT" }, division: { reportTemplate: { in: ["PACKING", "ASSEMBLING"] } }, ...(sampai ? { date: { lte: new Date(`${sampai}T00:00:00Z`) } } : {}) },
    orderBy: [{ date: "desc" }, { createdAt: "desc" }], take: 200, include: { shift: { select: { name: true, startTime: true, endTime: true } }, division: { select: { name: true, reportTemplate: true } } },
  });
  const counts = new Map<string, Map<string, number>>();
  for (const r of reports) {
    const m = await storedCounts((r.work ?? {}) as never, r.division.reportTemplate, db);
    // Hitungan stok akhir shift format lama / bahan divisi (ShiftReport.stockCount = [{itemId, qty}]) ikut dibaca bila barang tidak ada di _hasil
    if (Array.isArray(r.stockCount)) for (const x of r.stockCount as { itemId?: string; qty?: number | null }[]) if (x?.itemId && typeof x.qty === "number" && !m.has(x.itemId)) m.set(x.itemId, x.qty);
    counts.set(r.id, m);
  }
  const out: FisikLaporan[] = [];
  for (const v of alur) {
    const item = v.items.find((i) => i.flowItem);
    if (!item) continue;
    const r = reports.find((x) => counts.get(x.id)?.has(item.id));
    if (r) out.push({ variant: v.variant, itemSku: item.sku, qty: counts.get(r.id)!.get(item.id)!, sumber: `laporan ${r.division.name} ${r.shift.name} ${r.date.toISOString().slice(0, 10)}`, waktu: shiftEndAt(r.date, r.shift) });
  }
  return out;
}
