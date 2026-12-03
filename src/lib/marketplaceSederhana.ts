import type { Prisma } from "@prisma/client";
import { prisma } from "./db";
import { audit } from "./audit";
import { kasMulai } from "./kas";
import { dateStr } from "./time";

/**
 * LAPORAN MARKETPLACE SEDERHANA (mode sederhana): baca-saja dari data Excel yang sudah diimpor (pesanan, penghasilan, penarikan).
 * Per toko & channel untuk satu periode: pesanan, omzet kotor, biaya platform, dana cair, saldo tertahan, penarikan ke rekening.
 * Penarikan ditautkan ke catatan MASUK di Kas & Bank (otomatis: nominal sama & tanggal berdekatan; atau manual); yang belum cocok ditandai.
 * Tidak membuat jurnal, stok, maupun mengubah data impor.
 */
type Tx = Prisma.TransactionClient | typeof prisma;
type Actor = { id: string; name: string };
export class MarketplaceSederhanaError extends Error {}
const n = (v: bigint | number | null | undefined) => Number(v ?? 0);
const WIB = 7 * 3600_000;
const wibDay = (d: Date) => new Date(d.getTime() + WIB).toISOString().slice(0, 10);
const startOf = (s: string) => new Date(`${s}T00:00:00+07:00`);
const endOf = (s: string) => new Date(startOf(s).getTime() + 86400000);
const WD = { txType: { contains: "withdraw", mode: "insensitive" as const } };
export const WD_TOLERANSI_HARI = 4;

export type BarisMarketplace = {
  storeId: string; storeName: string; channel: string;
  pesanan: number; omzetKotor: number; batalRetur: number;
  biaya: number; refund: number; danaCair: number;
  penarikan: number; penarikanJumlah: number; belumCocok: number; belumCocokNominal: number;
  /** Dana cair − penarikan, kumulatif sampai akhir periode (perkiraan dari file impor) */
  saldoTertahan: number;
  /** Saldo hasil cek manual terbaru sampai akhir periode (bila ada) */
  cekTerakhir: { tanggal: string; amount: number } | null;
};
export type Laporan = { dari: string; sampai: string; baris: BarisMarketplace[]; total: Omit<BarisMarketplace, "storeId" | "storeName" | "channel" | "cekTerakhir"> };

const CH: Record<string, string> = { SHP: "Shopee", TTS: "TikTok Shop" };
export const namaChannel = (c: string) => CH[c] ?? c;

/** Penarikan (dari file) pada periode, dengan status tautan ke Kas & Bank */
export async function daftarPenarikan(db: Tx, o: { dari: string; sampai: string; storeId?: string; channel?: string }) {
  const mulai = await kasMulai(db);
  const rows = await db.marketplaceWithdrawal.findMany({
    where: { ...WD, ...(o.storeId ? { storeId: o.storeId } : {}), ...(o.channel ? { channel: o.channel } : {}), OR: [{ doneAt: { gte: startOf(o.dari), lt: endOf(o.sampai) } }, { doneAt: null, requestedAt: { gte: startOf(o.dari), lt: endOf(o.sampai) } }] },
    orderBy: [{ requestedAt: "asc" }, { refId: "asc" }],
  });
  const links = await db.marketplaceWdKas.findMany({ where: { withdrawalId: { in: rows.map((r) => r.id) } } });
  const kas = await db.kasCatatan.findMany({ where: { id: { in: links.map((l) => l.kasId) } }, select: { id: true, number: true, date: true, deletedAt: true } });
  return rows.map((r) => {
    const t = r.doneAt ?? r.requestedAt;
    const l = links.find((x) => x.withdrawalId === r.id);
    const k = l ? kas.find((x) => x.id === l.kasId) : undefined;
    const aktif = !!k && !k.deletedAt;
    const date = t ? wibDay(t) : null;
    return { id: r.id, storeId: r.storeId, channel: r.channel, refId: r.refId, date, amount: Math.abs(n(r.amount)), status: r.status, kasId: aktif ? k!.id : null, kasNumber: aktif ? k!.number : null, via: aktif ? l!.via : null, sebelumBuku: !!date && date < mulai };
  });
}

export async function laporanMarketplace(db: Tx = prisma, o: { dari: string; sampai: string }): Promise<Laporan> {
  const from = startOf(o.dari), to = endOf(o.sampai);
  const stores = await db.store.findMany({ select: { id: true, name: true } });
  const sName = new Map(stores.map((s) => [s.id, s.name]));
  const key = (s: string, c: string) => `${s}|${c}`;
  const map = new Map<string, BarisMarketplace>();
  const row = (s: string, c: string) => {
    let r = map.get(key(s, c));
    if (!r) { r = { storeId: s, storeName: sName.get(s) ?? s, channel: c, pesanan: 0, omzetKotor: 0, batalRetur: 0, biaya: 0, refund: 0, danaCair: 0, penarikan: 0, penarikanJumlah: 0, belumCocok: 0, belumCocokNominal: 0, saldoTertahan: 0, cekTerakhir: null }; map.set(key(s, c), r); }
    return r;
  };
  const orders = await db.marketplaceOrder.groupBy({ by: ["storeId", "channel", "status"], where: { orderedAt: { gte: from, lt: to } }, _count: { _all: true }, _sum: { subtotal: true, discount: true } });
  for (const g of orders) {
    const r = row(g.storeId, g.channel);
    const gross = n(g._sum.subtotal) - n(g._sum.discount);
    if (g.status === "BATAL" || g.status === "RETUR") { r.batalRetur += g._count._all; continue; }
    r.pesanan += g._count._all; r.omzetKotor += gross;
  }
  const ev = await db.marketplaceIncomeEvent.findMany({ where: { releasedAt: { gte: from, lt: to }, income: { kind: { not: "ADSUSE" } } }, select: { released: true, fees: true, refundAmt: true, income: { select: { storeId: true, channel: true } } } });
  for (const e of ev) { const r = row(e.income.storeId, e.income.channel); r.danaCair += n(e.released); r.biaya += n(e.fees); r.refund += n(e.refundAmt); }
  const wd = await daftarPenarikan(db, o);
  for (const w of wd) {
    const r = row(w.storeId, w.channel);
    r.penarikan += w.amount; r.penarikanJumlah++;
    if (!w.kasId && !w.sebelumBuku) { r.belumCocok++; r.belumCocokNominal += w.amount; }
  }
  // saldo tertahan kumulatif sampai akhir periode (semua tanggal, bukan hanya periode)
  const cairAll = await db.$queryRaw<{ storeId: string; channel: string; s: bigint }[]>`
    SELECT i."storeId", i."channel", COALESCE(SUM(e."released"),0)::bigint AS s FROM "MarketplaceIncomeEvent" e JOIN "MarketplaceIncome" i ON i."id" = e."incomeId"
    WHERE e."releasedAt" < ${to} AND i."kind" <> 'ADSUSE' GROUP BY i."storeId", i."channel"`;
  const wdAll = await db.marketplaceWithdrawal.groupBy({ by: ["storeId", "channel"], where: { ...WD, OR: [{ doneAt: { lt: to } }, { doneAt: null, requestedAt: { lt: to } }] }, _sum: { amount: true } });
  const keys = new Set([...map.keys(), ...cairAll.map((c) => key(c.storeId, c.channel)), ...wdAll.map((w) => key(w.storeId, w.channel))]);
  for (const k of keys) { const [s, c] = k.split("|"); row(s, c); }
  for (const r of map.values()) {
    const cair = n(cairAll.find((c) => c.storeId === r.storeId && c.channel === r.channel)?.s);
    const tarik = Math.abs(n(wdAll.find((w) => w.storeId === r.storeId && w.channel === r.channel)?._sum.amount));
    r.saldoTertahan = cair - tarik;
    const ck = await db.marketplaceWalletCheck.findFirst({ where: { storeId: r.storeId, channel: r.channel, asOf: { lt: to } }, orderBy: [{ asOf: "desc" }, { createdAt: "desc" }] });
    r.cekTerakhir = ck ? { tanggal: dateStr(ck.asOf), amount: n(ck.amount) } : null;
  }
  const baris = [...map.values()].filter((r) => r.pesanan || r.batalRetur || r.danaCair || r.penarikanJumlah || r.saldoTertahan).sort((a, b) => a.storeName.localeCompare(b.storeName) || a.channel.localeCompare(b.channel));
  const z = { pesanan: 0, omzetKotor: 0, batalRetur: 0, biaya: 0, refund: 0, danaCair: 0, penarikan: 0, penarikanJumlah: 0, belumCocok: 0, belumCocokNominal: 0, saldoTertahan: 0 };
  for (const r of baris) for (const k of Object.keys(z) as (keyof typeof z)[]) z[k] += r[k];
  return { dari: o.dari, sampai: o.sampai, baris, total: z };
}

/**
 * Cocokkan otomatis penarikan yang belum bertaut dengan catatan MASUK di Kas & Bank: nominal sama persis, tanggal kas 0..N hari sesudah penarikan
 * (toleransi WD_TOLERANSI_HARI), yang belum dipakai penarikan lain; yang terdekat dulu. Hanya membuat penanda tautan.
 */
export async function cocokkanOtomatis(o: { dari: string; sampai: string; storeId?: string; channel?: string }, actor: Actor) {
  return prisma.$transaction(async (tx) => {
    const wd = (await daftarPenarikan(tx, o)).filter((w) => !w.kasId && !w.sebelumBuku && w.date && w.amount > 0);
    const dipakai = new Set((await tx.marketplaceWdKas.findMany({ select: { kasId: true } })).map((l) => l.kasId));
    const masuk = await tx.kasCatatan.findMany({ where: { deletedAt: null, direction: "MASUK", transferId: null, date: { gte: startOf(o.dari), lt: new Date(endOf(o.sampai).getTime() + (WD_TOLERANSI_HARI + 1) * 86400000) } }, orderBy: [{ date: "asc" }, { number: "asc" }] });
    const bebas = masuk.filter((k) => !dipakai.has(k.id));
    let ok = 0;
    for (const w of wd) {
      const t = Date.parse(`${w.date}T00:00:00Z`);
      const cand = bebas.filter((k) => n(k.amount) === w.amount && !dipakai.has(k.id)).map((k) => ({ k, d: Math.round((Date.parse(`${dateStr(k.date)}T00:00:00Z`) - t) / 86400000) })).filter((x) => x.d >= 0 && x.d <= WD_TOLERANSI_HARI).sort((a, b) => a.d - b.d);
      const pick = cand[0];
      if (!pick) continue;
      await tx.marketplaceWdKas.create({ data: { withdrawalId: w.id, kasId: pick.k.id, via: "AUTO", createdBy: actor.name } });
      dipakai.add(pick.k.id); ok++;
    }
    await audit(actor, "MARKETPLACE_WD_COCOK_OTOMATIS", "MarketplaceWdKas", `${o.dari}..${o.sampai}`, { dicek: wd.length, cocok: ok }, tx);
    return { dicek: wd.length, cocok: ok, sisa: wd.length - ok };
  });
}

/** Catatan Kas & Bank MASUK yang belum bertaut (kandidat tautan manual) */
export async function kandidatKas(db: Tx, o: { dari: string; sampai: string }) {
  const dipakai = new Set((await db.marketplaceWdKas.findMany({ select: { kasId: true } })).map((l) => l.kasId));
  const rows = await db.kasCatatan.findMany({ where: { deletedAt: null, direction: "MASUK", transferId: null, date: { gte: startOf(o.dari), lt: new Date(endOf(o.sampai).getTime() + (WD_TOLERANSI_HARI + 1) * 86400000) } }, orderBy: [{ date: "desc" }, { number: "desc" }], take: 200 });
  return rows.filter((k) => !dipakai.has(k.id)).map((k) => ({ id: k.id, number: k.number, date: dateStr(k.date), amount: n(k.amount), note: k.note }));
}

export async function tautkanManual(withdrawalId: string, kasId: string, actor: Actor) {
  return prisma.$transaction(async (tx) => {
    const w = await tx.marketplaceWithdrawal.findUnique({ where: { id: withdrawalId } });
    if (!w) throw new MarketplaceSederhanaError("Penarikan tidak ditemukan");
    const k = await tx.kasCatatan.findUnique({ where: { id: kasId } });
    if (!k || k.deletedAt || k.direction !== "MASUK") throw new MarketplaceSederhanaError("Pilih catatan Kas & Bank yang aktif dan berjenis masuk");
    if (await tx.marketplaceWdKas.findFirst({ where: { OR: [{ withdrawalId }, { kasId }] } })) throw new MarketplaceSederhanaError("Penarikan atau catatan kas itu sudah bertaut");
    await tx.marketplaceWdKas.create({ data: { withdrawalId, kasId, via: "MANUAL", createdBy: actor.name } });
    await audit(actor, "MARKETPLACE_WD_TAUT", "MarketplaceWdKas", withdrawalId, { refId: w.refId, nominal: Math.abs(n(w.amount)), kas: k.number, selisih: n(k.amount) - Math.abs(n(w.amount)) }, tx);
    return true;
  });
}

export async function lepasTautan(withdrawalId: string, actor: Actor) {
  return prisma.$transaction(async (tx) => {
    const l = await tx.marketplaceWdKas.findUnique({ where: { withdrawalId } });
    if (!l) throw new MarketplaceSederhanaError("Penarikan ini belum bertaut");
    await tx.marketplaceWdKas.delete({ where: { id: l.id } });
    await audit(actor, "MARKETPLACE_WD_LEPAS", "MarketplaceWdKas", withdrawalId, { kasId: l.kasId, via: l.via }, tx);
    return true;
  });
}
