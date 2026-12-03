import { Prisma } from "@prisma/client";
import { prisma } from "./db";
import { audit } from "./audit";
import { catatKas, editKas, hapusKas, kasMulai, KasError } from "./kas";
import { nextNumber } from "./numbering";
import { analisaSaldoUtang, parseUtangCsv, type CsvRow } from "./saldoUtang";
import { dateOnly, dateStr } from "./time";

/**
 * BUKU HUTANG SEDERHANA (mode sederhana): daftar pihak (dikelola Owner), saldo awal per "tanggal mulai buku hutang", catatan tambah hutang & pembayaran.
 * Pembayaran (dan uang pinjaman yang diterima) otomatis membuat catatan di Kas & Bank bila rekening dipilih dan tanggalnya sudah masuk buku kas.
 * Rekap per pihak: saldo awal + tambah − bayar = sisa. Bukan jurnal akuntansi; hapus = soft delete + audit.
 */
type Tx = Prisma.TransactionClient | typeof prisma;
type Actor = { id: string; name: string };
export class HutangError extends Error {}

export const HUTANG_MULAI_SETTING = "hutang_mulai";
export const HUTANG_MULAI_DEFAULT = "2026-12-01";
/** Tanggal acuan usulan saldo awal dari ERP (saldo terakhir yang terkonfirmasi); perubahan sesudahnya sampai tanggal mulai dikoreksi Owner */
export const HUTANG_USULAN_TANGGAL = "2026-11-28";
export async function hutangMulai(db: Tx = prisma): Promise<string> {
  const v = (await db.setting.findUnique({ where: { key: HUTANG_MULAI_SETTING } }))?.value?.trim();
  return v && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : HUTANG_MULAI_DEFAULT;
}
export async function setHutangMulai(tanggal: string, actor: Actor) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(tanggal)) throw new HutangError("Tanggal mulai tidak valid (YYYY-MM-DD)");
  return prisma.$transaction(async (tx) => {
    const lama = await hutangMulai(tx);
    const sebelum = await tx.hutangCatatan.count({ where: { deletedAt: null, date: { lt: dateOnly(tanggal) } } });
    if (sebelum > 0) throw new HutangError(`Sudah ada ${sebelum} catatan hutang bertanggal sebelum ${tanggal}.`);
    await tx.setting.upsert({ where: { key: HUTANG_MULAI_SETTING }, create: { key: HUTANG_MULAI_SETTING, value: tanggal }, update: { value: tanggal } });
    await audit(actor, "HUTANG_MULAI", "Setting", HUTANG_MULAI_SETTING, { lama, baru: tanggal }, tx);
    return tanggal;
  });
}

const nm = (s: string) => {
  const v = s.trim().replace(/\s+/g, " ");
  if (v.length < 2) throw new HutangError("Nama pihak minimal 2 huruf");
  if (v.length > 80) throw new HutangError("Nama pihak maksimal 80 huruf");
  return v;
};
const KIND = ["SUPPLIER", "MODAL", "LAIN"];

export async function simpanPihak(input: { id?: string | null; name: string; kind?: string; note?: string | null; active?: boolean; opening?: number | null }, actor: Actor) {
  const name = nm(input.name);
  const kind = KIND.includes(input.kind ?? "") ? input.kind! : "SUPPLIER";
  if (input.opening != null && (!Number.isInteger(input.opening) || input.opening < 0)) throw new HutangError("Saldo awal harus bilangan bulat ≥ 0");
  return prisma.$transaction(async (tx) => {
    const dupe = await tx.hutangPihak.findFirst({ where: { name: { equals: name, mode: "insensitive" }, ...(input.id ? { id: { not: input.id } } : {}) } });
    if (dupe) throw new HutangError(`Pihak "${name}" sudah ada`);
    const data = { name, kind, note: input.note?.trim() || null, ...(input.active != null ? { active: input.active } : {}) };
    const p = input.id ? await tx.hutangPihak.update({ where: { id: input.id }, data }) : await tx.hutangPihak.create({ data });
    if (input.opening != null && BigInt(input.opening) !== p.openingBalance) {
      await tx.hutangPihak.update({ where: { id: p.id }, data: { openingBalance: BigInt(input.opening), openingSetAt: new Date(), openingSetBy: actor.name } });
      await audit(actor, "HUTANG_SALDO_AWAL", "HutangPihak", p.id, { pihak: name, lama: Number(p.openingBalance), baru: input.opening, mulai: await hutangMulai(tx) }, tx);
    }
    await audit(actor, input.id ? "HUTANG_PIHAK_DIUBAH" : "HUTANG_PIHAK_BARU", "HutangPihak", p.id, data, tx);
    return p;
  });
}

export type CatatHutangInput = { date: string; pihakId: string; type: "TAMBAH" | "BAYAR"; amount: number; note?: string | null; dueDate?: string | null; installment?: string | null; rekeningId?: string | null };

/** Catat tambah hutang / pembayaran. BAYAR: rekening dipilih → catatan keluar otomatis di Kas & Bank (bila tanggal ≥ tanggal mulai buku kas); TAMBAH + rekening = uang pinjaman diterima (catatan masuk). */
export async function catatHutang(input: CatatHutangInput, actor: Actor) {
  if (input.type !== "TAMBAH" && input.type !== "BAYAR") throw new HutangError("Pilih tambah hutang atau pembayaran");
  if (!Number.isInteger(input.amount) || input.amount <= 0) throw new HutangError("Jumlah harus bilangan bulat lebih dari 0");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.date)) throw new HutangError("Tanggal tidak valid");
  if (input.dueDate && !/^\d{4}-\d{2}-\d{2}$/.test(input.dueDate)) throw new HutangError("Jatuh tempo tidak valid");
  return prisma.$transaction(async (tx) => {
    const mulai = await hutangMulai(tx);
    if (input.date < mulai) throw new HutangError(`Tanggal ${input.date} sebelum tanggal mulai buku hutang (${mulai}): sudah tercakup saldo awal`);
    const pihak = await tx.hutangPihak.findUnique({ where: { id: input.pihakId } });
    if (!pihak || !pihak.active) throw new HutangError("Pilih pihak yang aktif");
    const number = await nextNumber(tx, "HTG", dateOnly(input.date));
    const c = await tx.hutangCatatan.create({
      data: { number, date: dateOnly(input.date), pihakId: pihak.id, type: input.type, amount: BigInt(input.amount), note: input.note?.trim().slice(0, 300) || null, dueDate: input.dueDate ? dateOnly(input.dueDate) : null, installment: input.type === "TAMBAH" ? input.installment?.trim().slice(0, 100) || null : null, createdBy: actor.name },
    });
    let kasNumber: string | null = null;
    let kasId: string | null = null;
    const kMulai = await kasMulai(tx);
    if (input.rekeningId && input.date >= kMulai) {
      const k = await catatKas({ date: input.date, rekeningId: input.rekeningId, direction: input.type === "BAYAR" ? "KELUAR" : "MASUK", amount: input.amount, note: `${input.type === "BAYAR" ? "Bayar hutang" : "Pinjaman diterima"} ${pihak.name}${input.note ? ` · ${input.note}` : ""}`.slice(0, 300), refType: input.type === "BAYAR" ? "HUTANG_BAYAR" : "HUTANG_TAMBAH", refId: c.id }, actor, tx as Prisma.TransactionClient);
      await tx.hutangCatatan.update({ where: { id: c.id }, data: { kasId: k.id } });
      kasNumber = k.number;
      kasId = k.id;
    } else if (input.type === "BAYAR" && !input.rekeningId && input.date >= kMulai) {
      throw new HutangError("Pilih rekening pembayaran agar tercatat di Kas & Bank");
    }
    await audit(actor, "HUTANG_DICATAT", "HutangCatatan", c.id, { number, pihak: pihak.name, type: input.type, amount: input.amount, kas: kasNumber }, tx);
    return { ...c, kasId, kasNumber };
  });
}

/** Edit catatan hutang (tanggal, jumlah, keterangan, jatuh tempo); catatan Kas tertaut ikut berubah (tanggal / jumlah). Beraudit lama → baru. */
export async function editHutang(id: string, patch: { date?: string; amount?: number; note?: string | null; dueDate?: string | null; installment?: string | null }, actor: Actor) {
  return prisma.$transaction(async (tx) => {
    const c = await tx.hutangCatatan.findUniqueOrThrow({ where: { id }, include: { pihak: true } });
    if (c.deletedAt) throw new HutangError(`${c.number} sudah dihapus`);
    const date = patch.date ?? dateStr(c.date);
    const amount = patch.amount ?? Number(c.amount);
    if (!Number.isInteger(amount) || amount <= 0) throw new HutangError("Jumlah harus bilangan bulat lebih dari 0");
    const mulai = await hutangMulai(tx);
    if (date < mulai) throw new HutangError(`Tanggal sebelum tanggal mulai buku hutang (${mulai})`);
    if (c.kasId) {
      try { await editKas(c.kasId, { date, amount }, actor, tx as Prisma.TransactionClient); } catch (e) { if (e instanceof KasError) throw new HutangError(`Catatan Kas tertaut: ${e.message}`); throw e; }
    }
    await tx.hutangCatatan.update({ where: { id }, data: { date: dateOnly(date), amount: BigInt(amount), ...(patch.note !== undefined ? { note: patch.note?.trim().slice(0, 300) || null } : {}), ...(patch.dueDate !== undefined ? { dueDate: patch.dueDate ? dateOnly(patch.dueDate) : null } : {}), ...(patch.installment !== undefined ? { installment: patch.installment?.trim().slice(0, 100) || null } : {}), updatedBy: actor.name } });
    await audit(actor, "HUTANG_DIUBAH", "HutangCatatan", id, { nomor: c.number, pihak: c.pihak.name, lama: { date: dateStr(c.date), amount: Number(c.amount), note: c.note }, baru: { date, amount, note: patch.note } }, tx);
    return tx.hutangCatatan.findUniqueOrThrow({ where: { id } });
  });
}

export async function hapusHutang(id: string, reason: string, actor: Actor) {
  if (!reason?.trim()) throw new HutangError("Alasan penghapusan wajib diisi");
  return prisma.$transaction(async (tx) => {
    const c = await tx.hutangCatatan.findUniqueOrThrow({ where: { id }, include: { pihak: true } });
    if (c.deletedAt) throw new HutangError(`${c.number} sudah dihapus`);
    if (c.kasId) { const k = await tx.kasCatatan.findUnique({ where: { id: c.kasId }, select: { deletedAt: true } }); if (k && !k.deletedAt) await hapusKas(c.kasId, `Hutang ${c.number} dihapus: ${reason.trim()}`.slice(0, 200), actor, tx as Prisma.TransactionClient); }
    await tx.hutangCatatan.update({ where: { id }, data: { deletedAt: new Date(), deletedBy: actor.name, deleteReason: reason.trim().slice(0, 200) } });
    await audit(actor, "HUTANG_DIHAPUS", "HutangCatatan", id, { nomor: c.number, pihak: c.pihak.name, type: c.type, amount: Number(c.amount), kasId: c.kasId, alasan: reason.trim() }, tx);
    return true;
  });
}

export type RekapPihak = { id: string; name: string; kind: string; active: boolean; opening: number; tambah: number; bayar: number; sisa: number; jatuhTempo: string | null };
export type RekapHutang = { pihak: RekapPihak[]; opening: number; tambah: number; bayar: number; sisa: number };

/** Rekap per pihak: saldo awal + tambah − bayar = sisa (catatan aktif; sampai tanggal bila diberikan). jatuhTempo = jatuh tempo terdekat yang belum lewat (atau yang paling awal) di catatan TAMBAH. */
export async function rekapHutang(db: Tx = prisma, opt: { sampai?: string } = {}): Promise<RekapHutang> {
  const pihak = await db.hutangPihak.findMany({ orderBy: [{ sortOrder: "asc" }, { name: "asc" }] });
  const g = await db.hutangCatatan.groupBy({ by: ["pihakId", "type"], where: { deletedAt: null, ...(opt.sampai ? { date: { lte: dateOnly(opt.sampai) } } : {}) }, _sum: { amount: true } });
  const due = await db.hutangCatatan.findMany({ where: { deletedAt: null, type: "TAMBAH", dueDate: { not: null } }, select: { pihakId: true, dueDate: true }, orderBy: { dueDate: "asc" } });
  const rows = pihak.map((p) => {
    const t = Number(g.find((x) => x.pihakId === p.id && x.type === "TAMBAH")?._sum.amount ?? 0);
    const b = Number(g.find((x) => x.pihakId === p.id && x.type === "BAYAR")?._sum.amount ?? 0);
    const opening = Number(p.openingBalance);
    const dues = due.filter((d) => d.pihakId === p.id).map((d) => dateStr(d.dueDate!));
    return { id: p.id, name: p.name, kind: p.kind, active: p.active, opening, tambah: t, bayar: b, sisa: opening + t - b, jatuhTempo: dues[0] ?? null };
  });
  return { pihak: rows, opening: rows.reduce((a, r) => a + r.opening, 0), tambah: rows.reduce((a, r) => a + r.tambah, 0), bayar: rows.reduce((a, r) => a + r.bayar, 0), sisa: rows.reduce((a, r) => a + r.sisa, 0) };
}

// ---------------- Impor saldo awal ----------------

export type ImporRow = { pihak: string; kind: string; saldo: number; sumber: string; sudahAda: boolean; catatan?: string };

/** Usulan saldo awal dari ERP lengkap per tanggal (bawaan 28 Nov: perubahan setelahnya sampai tanggal mulai buku dikoreksi Owner per pihak): memakai analisa saldo utang (UTG supplier / pinjaman modal per nama vendor). Hanya usulan: Owner mengoreksi sebelum disimpan. */
export async function usulanDariErp(db: Tx, tanggal?: string): Promise<ImporRow[]> {
  const t = tanggal ?? HUTANG_USULAN_TANGGAL;
  const pay = await db.payable.findMany({ select: { vendor: true, kind: true } });
  const uniq = new Map<string, "supplier" | "modal">();
  for (const p of pay) { const k = p.vendor.trim(); if (k && !uniq.has(k.toLowerCase())) uniq.set(k.toLowerCase(), p.kind === "PINJAMAN" ? "modal" : "supplier"); }
  const vendors = [...new Map(pay.map((p) => [p.vendor.trim().toLowerCase(), p.vendor.trim()])).values()].filter(Boolean);
  const rows: CsvRow[] = vendors.map((v) => ({ pihak: v, aliases: [v], jenis: uniq.get(v.toLowerCase()) ?? "supplier", sisa: 0, tanggal: t }));
  const hasil = await analisaSaldoUtang(db as never, rows);
  const ada = new Set((await db.hutangPihak.findMany({ select: { name: true } })).map((p) => p.name.toLowerCase()));
  return hasil.filter((a) => a.saldoSistem > 0).map((a) => ({ pihak: a.row.pihak, kind: a.row.jenis === "modal" ? "MODAL" : "SUPPLIER", saldo: Math.round(a.saldoSistem), sumber: `ERP per ${t}`, sudahAda: ada.has(a.row.pihak.toLowerCase()), catatan: a.setelahTarget.length ? `${a.setelahTarget.length} transaksi setelah tanggal tidak dihitung` : undefined })).sort((x, y) => y.saldo - x.saldo);
}

/** Impor dari CSV user (format koreksi:saldo-utang: pihak,jenis,sisa,tanggal; di LUAR repo) */
export function imporDariCsv(text: string): ImporRow[] {
  return parseUtangCsv(text).map((r) => ({ pihak: r.pihak, kind: r.jenis === "modal" ? "MODAL" : "SUPPLIER", saldo: r.sisa, sumber: `CSV${r.tanggal ? ` per ${r.tanggal}` : ""}`, sudahAda: false }));
}

/** Simpan hasil impor: pihak baru dibuat dengan saldo awal; pihak yang sudah ada TIDAK ditimpa kecuali menimpa = true */
export async function terapkanImpor(rows: ImporRow[], actor: Actor, opt: { timpa?: boolean } = {}) {
  let baru = 0, diperbarui = 0, dilewati = 0;
  for (const r of rows) {
    const ada = await prisma.hutangPihak.findFirst({ where: { name: { equals: r.pihak, mode: "insensitive" } } });
    if (ada && !opt.timpa) { dilewati++; continue; }
    await simpanPihak({ id: ada?.id, name: r.pihak, kind: r.kind, opening: Math.round(r.saldo) }, actor);
    if (ada) diperbarui++; else baru++;
  }
  return { baru, diperbarui, dilewati };
}
