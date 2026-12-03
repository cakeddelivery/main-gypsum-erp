import type { Prisma } from "@prisma/client";
import { prisma } from "./db";
import { audit } from "./audit";
import { catatKas, editKas, hapusKas, kasMulai, KasError } from "./kas";
import { nextNumber } from "./numbering";
import { dateOnly, dateStr } from "./time";

/**
 * BORONGAN SEDERHANA (mode sederhana): catat hasil kerja per pekerja → hak upah (tanpa stok, tanpa jurnal), catat pembayaran upah / fee
 * (otomatis keluar di Kas & Bank), rekap hak vs dibayar vs sisa. Memakai master BoronganPerson / PieceTask yang ada (hanya dibaca).
 * Upah pekerja dibayar lewat koordinatornya (satu pembayaran ke koordinator = upah pekerja + fee koordinator); rekap per pekerja tetap ada.
 * Pekerja tanpa koordinator dibayar langsung; driver dibayar terpisah. Hapus = soft delete + alasan + audit.
 */
type Tx = Prisma.TransactionClient | typeof prisma;
type Actor = { id: string; name: string };
export class BoronganSederhanaError extends Error {}
const E = (m: string) => new BoronganSederhanaError(m);
const isDate = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s);
const int = (n: number, label: string, min = 0) => { if (!Number.isInteger(n) || n < min) throw E(`${label} harus bilangan bulat ≥ ${min}`); return n; };

export type CatatUpahInput = {
  date: string; workerId: string; taskId?: string | null; itemName?: string | null; qty: number;
  /** Kosong = ikut tarif tugas (bila memakai tugas) / koordinator & driver dari master pekerja */
  workerRate?: number | null; coordinatorRate?: number | null; driverRate?: number | null;
  coordinatorId?: string | null; driverId?: string | null; note?: string | null;
};

/** Catat hasil kerja satu pekerja. Tarif disalin (snapshot) dari tugas master bila tidak diisi; koordinator mengikuti master pekerja (kosong bila "tanpa koordinator"). */
export async function catatUpah(input: CatatUpahInput, actor: Actor) {
  if (!isDate(input.date)) throw E("Tanggal tidak valid");
  int(input.qty, "Jumlah", 1);
  return prisma.$transaction(async (tx) => {
    const mulai = await kasMulai(tx);
    if (input.date < mulai) throw E(`Tanggal ${input.date} sebelum tanggal mulai buku (${mulai})`);
    const worker = await tx.boronganPerson.findUnique({ where: { id: input.workerId } });
    if (!worker || !worker.active || worker.role !== "PEKERJA") throw E("Pilih pekerja yang aktif");
    const task = input.taskId ? await tx.pieceTask.findUnique({ where: { id: input.taskId } }) : null;
    if (input.taskId && !task) throw E("Tugas tidak ditemukan");
    const itemName = (input.itemName?.trim() || task?.name || "").slice(0, 120);
    if (!itemName) throw E("Isi nama barang / pekerjaan atau pilih tugas");
    const coordinatorId = input.coordinatorId !== undefined ? input.coordinatorId : worker.noCoordinator ? null : worker.coordinatorId;
    if (coordinatorId) {
      const c = await tx.boronganPerson.findUnique({ where: { id: coordinatorId } });
      if (!c || c.role !== "KOORDINATOR") throw E("Koordinator tidak valid");
    }
    if (input.driverId) {
      const d = await tx.boronganPerson.findUnique({ where: { id: input.driverId } });
      if (!d || d.role !== "DRIVER") throw E("Driver tidak valid");
    }
    const wr = int(input.workerRate ?? Number(task?.workerRate ?? 0), "Tarif pekerja");
    const cr = coordinatorId ? int(input.coordinatorRate ?? Number(task?.coordinatorRate ?? 0), "Tarif koordinator") : 0;
    const dr = input.driverId ? int(input.driverRate ?? Number(task?.driverRate ?? 0), "Tarif driver") : 0;
    if (wr + cr + dr <= 0) throw E("Tarif belum ada: isi tarif pekerja (atau pilih tugas yang bertarif)");
    const number = await nextNumber(tx, "BUP", dateOnly(input.date));
    const u = await tx.boronganUpah.create({
      data: { number, date: dateOnly(input.date), workerId: worker.id, coordinatorId: coordinatorId ?? null, driverId: input.driverId ?? null, taskId: task?.id ?? null, itemName, qty: input.qty, workerRate: BigInt(wr), coordinatorRate: BigInt(cr), driverRate: BigInt(dr), note: input.note?.trim().slice(0, 300) || null, createdBy: actor.name },
    });
    await audit(actor, "BORONGAN_UPAH_DICATAT", "BoronganUpah", u.id, { number, pekerja: worker.name, itemName, qty: input.qty, wr, cr, dr }, tx);
    return u;
  });
}

export async function editUpah(id: string, patch: { date?: string; qty?: number; workerRate?: number; coordinatorRate?: number; driverRate?: number; note?: string | null }, actor: Actor) {
  return prisma.$transaction(async (tx) => {
    const u = await tx.boronganUpah.findUniqueOrThrow({ where: { id } });
    if (u.deletedAt) throw E(`${u.number} sudah dihapus`);
    const date = patch.date ?? dateStr(u.date);
    if (!isDate(date)) throw E("Tanggal tidak valid");
    const mulai = await kasMulai(tx);
    if (date < mulai) throw E(`Tanggal sebelum tanggal mulai buku (${mulai})`);
    const qty = int(patch.qty ?? u.qty, "Jumlah", 1);
    const wr = int(patch.workerRate ?? Number(u.workerRate), "Tarif pekerja");
    const cr = int(patch.coordinatorRate ?? Number(u.coordinatorRate), "Tarif koordinator");
    const dr = int(patch.driverRate ?? Number(u.driverRate), "Tarif driver");
    await tx.boronganUpah.update({ where: { id }, data: { date: dateOnly(date), qty, workerRate: BigInt(wr), coordinatorRate: BigInt(cr), driverRate: BigInt(dr), ...(patch.note !== undefined ? { note: patch.note?.trim().slice(0, 300) || null } : {}), updatedBy: actor.name } });
    await audit(actor, "BORONGAN_UPAH_DIUBAH", "BoronganUpah", id, { nomor: u.number, lama: { date: dateStr(u.date), qty: u.qty, wr: Number(u.workerRate), cr: Number(u.coordinatorRate), dr: Number(u.driverRate) }, baru: { date, qty, wr, cr, dr } }, tx);
    return tx.boronganUpah.findUniqueOrThrow({ where: { id } });
  });
}

export async function hapusUpah(id: string, reason: string, actor: Actor) {
  if (!reason?.trim()) throw E("Alasan penghapusan wajib diisi");
  return prisma.$transaction(async (tx) => {
    const u = await tx.boronganUpah.findUniqueOrThrow({ where: { id } });
    if (u.deletedAt) throw E(`${u.number} sudah dihapus`);
    await tx.boronganUpah.update({ where: { id }, data: { deletedAt: new Date(), deletedBy: actor.name, deleteReason: reason.trim().slice(0, 200) } });
    await audit(actor, "BORONGAN_UPAH_DIHAPUS", "BoronganUpah", id, { nomor: u.number, qty: u.qty, alasan: reason.trim() }, tx);
    return true;
  });
}

/** Bayar upah / fee ke satu orang (koordinator, pekerja tanpa koordinator, atau driver) → otomatis catatan keluar di Kas & Bank */
export async function catatBayar(input: { date: string; payeeId: string; amount: number; rekeningId: string; note?: string | null }, actor: Actor) {
  if (!isDate(input.date)) throw E("Tanggal tidak valid");
  int(input.amount, "Jumlah", 1);
  return prisma.$transaction(async (tx) => {
    const p = await tx.boronganPerson.findUnique({ where: { id: input.payeeId } });
    if (!p) throw E("Penerima tidak ditemukan");
    if (!input.rekeningId) throw E("Pilih rekening pembayaran");
    const number = await nextNumber(tx, "BBY", dateOnly(input.date));
    const b = await tx.boronganBayar.create({ data: { number, date: dateOnly(input.date), payeeId: p.id, amount: BigInt(input.amount), note: input.note?.trim().slice(0, 300) || null, createdBy: actor.name } });
    let kas;
    try {
      kas = await catatKas({ date: input.date, rekeningId: input.rekeningId, direction: "KELUAR", amount: input.amount, note: `Upah borongan ${p.name}${input.note ? ` · ${input.note}` : ""}`.slice(0, 300), refType: "BORONGAN_BAYAR", refId: b.id }, actor, tx as Prisma.TransactionClient);
    } catch (e) { if (e instanceof KasError) throw E(e.message); throw e; }
    await tx.boronganBayar.update({ where: { id: b.id }, data: { kasId: kas.id } });
    await audit(actor, "BORONGAN_BAYAR_DICATAT", "BoronganBayar", b.id, { number, penerima: p.name, amount: input.amount, kas: kas.number }, tx);
    return { ...b, kasId: kas.id, kasNumber: kas.number };
  });
}

export async function editBayar(id: string, patch: { date?: string; amount?: number; note?: string | null }, actor: Actor) {
  return prisma.$transaction(async (tx) => {
    const b = await tx.boronganBayar.findUniqueOrThrow({ where: { id } });
    if (b.deletedAt) throw E(`${b.number} sudah dihapus`);
    const date = patch.date ?? dateStr(b.date);
    const amount = int(patch.amount ?? Number(b.amount), "Jumlah", 1);
    if (b.kasId) { try { await editKas(b.kasId, { date, amount }, actor, tx as Prisma.TransactionClient); } catch (e) { if (e instanceof KasError) throw E(`Catatan Kas tertaut: ${e.message}`); throw e; } }
    await tx.boronganBayar.update({ where: { id }, data: { date: dateOnly(date), amount: BigInt(amount), ...(patch.note !== undefined ? { note: patch.note?.trim().slice(0, 300) || null } : {}), updatedBy: actor.name } });
    await audit(actor, "BORONGAN_BAYAR_DIUBAH", "BoronganBayar", id, { nomor: b.number, lama: { date: dateStr(b.date), amount: Number(b.amount) }, baru: { date, amount } }, tx);
    return tx.boronganBayar.findUniqueOrThrow({ where: { id } });
  });
}

export async function hapusBayar(id: string, reason: string, actor: Actor) {
  if (!reason?.trim()) throw E("Alasan penghapusan wajib diisi");
  return prisma.$transaction(async (tx) => {
    const b = await tx.boronganBayar.findUniqueOrThrow({ where: { id } });
    if (b.deletedAt) throw E(`${b.number} sudah dihapus`);
    if (b.kasId) { const k = await tx.kasCatatan.findUnique({ where: { id: b.kasId }, select: { deletedAt: true } }); if (k && !k.deletedAt) await hapusKas(b.kasId, `Borongan ${b.number} dihapus: ${reason.trim()}`.slice(0, 200), actor, tx as Prisma.TransactionClient); }
    await tx.boronganBayar.update({ where: { id }, data: { deletedAt: new Date(), deletedBy: actor.name, deleteReason: reason.trim().slice(0, 200) } });
    await audit(actor, "BORONGAN_BAYAR_DIHAPUS", "BoronganBayar", id, { nomor: b.number, amount: Number(b.amount), alasan: reason.trim() }, tx);
    return true;
  });
}

export type BarisPekerja = { id: string; name: string; qty: number; upah: number; lewat: string | null };
export type BarisPenerima = { id: string; name: string; role: string; upahSendiri: number; titipan: number; fee: number; driver: number; hak: number; dibayar: number; sisa: number };
export type RekapBorongan = { pekerja: BarisPekerja[]; penerima: BarisPenerima[]; hak: number; dibayar: number; sisa: number };

/**
 * Rekap hak vs dibayar vs sisa. Per pekerja: qty & upah (dan lewat siapa dibayar). Per penerima: hak = upah sendiri (tanpa koordinator)
 * + titipan upah pekerja (koordinator) + fee koordinator + upah driver; dibayar = pembayaran aktif; sisa = hak − dibayar.
 */
export async function rekapBorongan(db: Tx = prisma, opt: { dari?: string; sampai?: string } = {}): Promise<RekapBorongan> {
  const range = { ...(opt.dari ? { gte: dateOnly(opt.dari) } : {}), ...(opt.sampai ? { lte: dateOnly(opt.sampai) } : {}) };
  const where = { deletedAt: null, ...(opt.dari || opt.sampai ? { date: range } : {}) };
  const rows = await db.boronganUpah.findMany({ where });
  const pays = await db.boronganBayar.groupBy({ by: ["payeeId"], where, _sum: { amount: true } });
  const ids = new Set<string>([...rows.flatMap((r) => [r.workerId, r.coordinatorId, r.driverId].filter(Boolean) as string[]), ...pays.map((p) => p.payeeId)]);
  const people = await db.boronganPerson.findMany({ where: { id: { in: [...ids] } }, select: { id: true, name: true, role: true } });
  const P = new Map(people.map((p) => [p.id, p]));
  const pk = new Map<string, BarisPekerja>();
  const pr = new Map<string, BarisPenerima>();
  const rec = (id: string) => { let r = pr.get(id); if (!r) { const p = P.get(id); r = { id, name: p?.name ?? "(dihapus)", role: p?.role ?? "-", upahSendiri: 0, titipan: 0, fee: 0, driver: 0, hak: 0, dibayar: 0, sisa: 0 }; pr.set(id, r); } return r; };
  for (const r of rows) {
    const q = r.qty;
    const w = Number(r.workerRate) * q, c = Number(r.coordinatorRate) * q, d = Number(r.driverRate) * q;
    let b = pk.get(r.workerId);
    if (!b) { b = { id: r.workerId, name: P.get(r.workerId)?.name ?? "(dihapus)", qty: 0, upah: 0, lewat: null }; pk.set(r.workerId, b); }
    b.qty += q; b.upah += w;
    if (r.coordinatorId) { b.lewat = P.get(r.coordinatorId)?.name ?? null; rec(r.coordinatorId).titipan += w; rec(r.coordinatorId).fee += c; } else rec(r.workerId).upahSendiri += w;
    if (r.driverId) rec(r.driverId).driver += d;
  }
  for (const p of pays) rec(p.payeeId).dibayar += Number(p._sum.amount ?? 0);
  const penerima = [...pr.values()].map((x) => { x.hak = x.upahSendiri + x.titipan + x.fee + x.driver; x.sisa = x.hak - x.dibayar; return x; }).sort((a, b) => a.name.localeCompare(b.name));
  const sum = (f: (x: BarisPenerima) => number) => penerima.reduce((s, x) => s + f(x), 0);
  return { pekerja: [...pk.values()].sort((a, b) => a.name.localeCompare(b.name)), penerima, hak: sum((x) => x.hak), dibayar: sum((x) => x.dibayar), sisa: sum((x) => x.sisa) };
}
