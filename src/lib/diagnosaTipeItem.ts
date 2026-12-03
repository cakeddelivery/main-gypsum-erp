import type { ItemType, Prisma, PrismaClient } from "@prisma/client";
import { postJournal } from "./accounting";
import { audit } from "./audit";
import { REKLAS_TIPE_SOURCE } from "./itemTypeChange";
import { INVENTORY_COA, locationOfType, locationSettings } from "./stock";

type Db = PrismaClient | Prisma.TransactionClient;
const EPS = 0.0005;
const r3 = (n: number) => Math.round(n * 1000) / 1000;
const hari = (d: Date) => d.toISOString().slice(0, 16).replace("T", " ");

export type PostingLokasi = { laporanId: string; versi: { ref: string; tanggal: string; lokasi: string; masuk: number; keluar: number }[]; lokasiBerbeda: boolean };
export type TipeItemDiag = {
  sku: string; name: string; type: ItemType; avgCost: number; lokasiBenar: string | null;
  saldo: { lokasi: string; qty: number; gudang: boolean }[]; totalGudang: number; terbelah: boolean;
  /** Jejak audit log barang ini (ITEM_DIUBAH / ITEM_TIPE_BERUBAH) yang menyebut jenis */ jejakTipe: string[];
  /** Mutasi SETUP/REKON yang memindahkan gudang karena jenis berubah */ jejakSetup: string[];
  /** Per laporan shift: tiap versi posting (LPH) dan lokasinya; lokasiBerbeda = versi lama & baru di gudang berbeda (jenis berubah di antaranya) */ posting: PostingLokasi[];
  /** Jurnal STOK (mutasi bernilai) barang ini per akun persediaan: nilai bersih Dr − Cr */ jurnalStok: Record<string, number>;
  nilaiStok: number; vonis: string[];
};

/** READ-ONLY. Mengapa saldo barang terbelah antar gudang & kapan/siapa mengubah jenisnya (audit log, mutasi SETUP, versi posting laporan shift) */
export async function diagnosaTipeItem(db: Db, skus: string[]): Promise<TipeItemDiag[]> {
  const items = await db.item.findMany({ where: { sku: { in: skus } }, orderBy: { sku: "asc" } });
  const locs = await locationSettings(db as never);
  const wh = new Set([locs.raw, locs.wip, locs.finished].filter((x): x is string => !!x));
  const names = new Map((await db.location.findMany({ select: { id: true, name: true } })).map((l) => [l.id, l.name]));
  const out: TipeItemDiag[] = [];
  for (const it of items) {
    const mvs = await db.stockMovement.findMany({ where: { itemId: it.id }, orderBy: { date: "asc" }, select: { id: true, ref: true, qty: true, date: true, note: true, fromLocationId: true, toLocationId: true } });
    const bal = new Map<string, number>();
    for (const m of mvs) { const q = Number(m.qty); if (m.toLocationId) bal.set(m.toLocationId, (bal.get(m.toLocationId) ?? 0) + q); if (m.fromLocationId) bal.set(m.fromLocationId, (bal.get(m.fromLocationId) ?? 0) - q); }
    const saldo = [...bal].map(([id, qty]) => ({ id, lokasi: names.get(id) ?? id, qty: r3(qty), gudang: wh.has(id) })).filter((x) => Math.abs(x.qty) > EPS);
    const canon = locationOfType(it.type, locs);
    const totalGudang = r3(saldo.filter((x) => x.gudang).reduce((a, x) => a + x.qty, 0));
    const terbelah = saldo.some((x) => x.gudang && x.id !== canon);

    const logs = await db.auditLog.findMany({ where: { entity: "Item", entityId: it.id }, orderBy: { at: "asc" } });
    const jejakTipe: string[] = [];
    for (const l of logs) {
      const d = (l.data ?? {}) as Record<string, unknown>;
      if (l.action === "ITEM_TIPE_BERUBAH") jejakTipe.push(`${hari(l.at)} ${l.actorName ?? "?"}: ${String(d.dari)} → ${String(d.ke)} (reklas Rp ${d.nilaiReklas ?? 0})`);
      else if (l.action === "ITEM_DIUBAH" && (d.tipeLama || d.type)) jejakTipe.push(`${hari(l.at)} ${l.actorName ?? "?"} lewat Master data: ${d.tipeLama ? `${String(d.tipeLama)} → ${String(d.type)}` : `jenis ${String(d.type)} (dicatat tanpa jenis lama)`}`);
    }
    const jejakSetup = mvs.filter((m) => /^(SETUP|REKON)/i.test(m.ref ?? "") && /pindah gudang|jenis|tipe|lokasi/i.test(m.note ?? "")).map((m) => `${hari(m.date)} ${m.ref}: ${m.note} (${Number(m.qty)})`);

    // Versi posting laporan shift: LPH:<laporan>:<versi> (dan pembaliknya BATAL-LPH:...)
    const per = new Map<string, PostingLokasi["versi"]>();
    for (const m of mvs) {
      const x = /^(?:BATAL[ -])?LPH:([^:]+):(\d+)/i.exec(m.ref ?? "");
      if (!x) continue;
      const arr = per.get(x[1]) ?? [];
      arr.push({ ref: m.ref!, tanggal: hari(m.date), lokasi: names.get((m.toLocationId ?? m.fromLocationId)!) ?? "?", masuk: m.toLocationId ? Number(m.qty) : 0, keluar: m.fromLocationId ? Number(m.qty) : 0 });
      per.set(x[1], arr);
    }
    const posting: PostingLokasi[] = [...per].map(([laporanId, versi]) => ({ laporanId, versi, lokasiBerbeda: new Set(versi.filter((v) => !/^BATAL/i.test(v.ref) && v.keluar > 0).map((v) => v.lokasi)).size > 1 }));

    // Nilai persediaan bernilai per akun menurut jurnal mutasi (source STOK)
    const jur = mvs.length ? await db.journal.findMany({ where: { source: "STOK", sourceId: { in: mvs.map((m) => m.id) } }, select: { lines: { select: { debit: true, credit: true, account: { select: { code: true } } } } } }) : [];
    const jurnalStok: Record<string, number> = {};
    for (const j of jur) for (const l of j.lines) if ([...Object.values(INVENTORY_COA)].includes(l.account.code)) jurnalStok[l.account.code] = (jurnalStok[l.account.code] ?? 0) + Number(l.debit) - Number(l.credit);
    const nilaiStok = Math.round(saldo.reduce((a, x) => a + x.qty, 0) * Number(it.avgCost));

    const vonis: string[] = [];
    if (terbelah) vonis.push(`Saldo TERBELAH: ${saldo.filter((x) => x.gudang).map((x) => `${x.lokasi} ${x.qty}`).join(" + ")} (lokasi benar menurut jenis ${it.type}: ${canon ? names.get(canon) : "?"}); total gudang ${totalGudang}. Perbaiki: npm run koreksi:lokasi-stok -- --sku=${it.sku} (pratinjau, lalu --jalankan).`);
    for (const p of posting.filter((x) => x.lokasiBerbeda)) vonis.push(`Laporan ${p.laporanId}: versi posting berbeda gudang (${[...new Set(p.versi.map((v) => v.lokasi))].join(" ≠ ")}) → jenis barang berubah di antara dua posting (revisi laporan membalik di lokasi lama, memposting di lokasi baru).`);
    if (jejakTipe.length) vonis.push(`Perubahan jenis tercatat di audit log: ${jejakTipe.length} entri (lihat jejak).`);
    else if (jejakSetup.length) vonis.push("Perubahan jenis TIDAK ada di audit log, tetapi ada mutasi SETUP/REKON pemindah gudang (skrip setup:produk-hpp / koreksi) — jenis diubah lewat skrip, bukan layar.");
    else vonis.push("Tidak ada jejak perubahan jenis di audit log maupun mutasi SETUP (jenis diubah langsung lewat skrip/DB tanpa jejak, atau sudah begitu sejak dibuat). Cek riwayat skrip yang dijalankan di server (history / log PM2).");
    const akunBaru = INVENTORY_COA[it.type];
    const lain = Object.entries(jurnalStok).filter(([k, v]) => k !== akunBaru && Math.abs(v) > 1);
    if (lain.length) vonis.push(`Nilai stok barang ini tercatat di akun lain daripada akun jenis sekarang (${akunBaru}): ${lain.map(([k, v]) => `${k} Rp ${Math.round(v).toLocaleString("id-ID")}`).join(", ")}. Reklas: npm run koreksi:reklas-tipe -- --sku=${it.sku} --dari=<JENIS_LAMA>.`);
    out.push({ sku: it.sku, name: it.name, type: it.type, avgCost: Number(it.avgCost), lokasiBenar: canon ? names.get(canon) ?? canon : null, saldo: saldo.map((x) => ({ lokasi: x.lokasi, qty: x.qty, gudang: x.gudang })), totalGudang, terbelah, jejakTipe, jejakSetup, posting, jurnalStok, nilaiStok, vonis });
  }
  return out;
}

export type ReklasRow = { itemId: string; sku: string; name: string; dari: ItemType; ke: ItemType; qty: number; avgCost: number; /** + = Dr akun jenis baru / Cr akun jenis lama; − = kebalikannya (saldo GL barang di akun lama negatif) */ nilai: number; sudah: boolean; dasar: "stok" | "gl" };

/** Rencana reklas jurnal persediaan untuk barang yang jenisnya sudah berubah (nilai = total qty × harga rata-rata). Idempoten (sourceId tetap per barang & arah). */
export async function planReklasTipe(db: Db, skus: string[], dari: ItemType, dasar: "stok" | "gl" = "stok"): Promise<ReklasRow[]> {
  const gl = dasar === "gl" ? new Map((await (await import("./persediaanItem")).diagnosaPersediaanItem(db, skus)).map((r) => [r.sku, r.glPerAkun])) : null;
  const items = await db.item.findMany({ where: { sku: { in: skus } }, orderBy: { sku: "asc" } });
  const rows: ReklasRow[] = [];
  for (const it of items) {
    if (it.type === dari) continue;
    const [masuk, keluar] = await Promise.all([
      db.stockMovement.aggregate({ where: { itemId: it.id, toLocationId: { not: null } }, _sum: { qty: true } }),
      db.stockMovement.aggregate({ where: { itemId: it.id, fromLocationId: { not: null } }, _sum: { qty: true } }),
    ]);
    const qty = r3(Number(masuk._sum.qty ?? 0) - Number(keluar._sum.qty ?? 0));
    const sudah = !!(await db.journal.findFirst({ where: { source: REKLAS_TIPE_SOURCE, sourceId: `${it.id}:${dari}>${it.type}` }, select: { id: true } }));
    rows.push({ itemId: it.id, sku: it.sku, name: it.name, dari, ke: it.type, qty, avgCost: Number(it.avgCost), nilai: gl ? Math.round(gl.get(it.sku)?.[INVENTORY_COA[dari]] ?? 0) : qty > 0 ? Math.round(qty * Number(it.avgCost)) : 0, sudah, dasar });
  }
  return rows;
}

export async function terapkanReklasTipe(tx: Prisma.TransactionClient, rows: ReklasRow[], actor: { id: string; name: string }) {
  let n = 0;
  for (const r of rows) {
    if (r.sudah || r.nilai === 0 || (r.dasar === "stok" && r.nilai < 0) || INVENTORY_COA[r.dari] === INVENTORY_COA[r.ke]) continue;
    const v = Math.abs(r.nilai);
    await postJournal(tx, {
      date: new Date(), description: `Reklasifikasi persediaan ${r.sku} ${r.name}: jenis ${r.dari} → ${r.ke}${r.dasar === "gl" ? " (saldo GL barang)" : ""}`, source: REKLAS_TIPE_SOURCE, sourceId: `${r.itemId}:${r.dari}>${r.ke}`, actor,
      lines: r.nilai > 0 ? [{ accountCode: INVENTORY_COA[r.ke], debit: v }, { accountCode: INVENTORY_COA[r.dari], credit: v }] : [{ accountCode: INVENTORY_COA[r.dari], debit: v }, { accountCode: INVENTORY_COA[r.ke], credit: v }],
    });
    await audit(actor, "REKLAS_TIPE_ITEM", "Item", r.itemId, { sku: r.sku, dari: r.dari, ke: r.ke, nilai: r.nilai }, tx);
    n++;
  }
  return n;
}
