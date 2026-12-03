import { Prisma } from "@prisma/client";
import { prisma } from "./db";
import { audit } from "./audit";
import { nextNumber } from "./numbering";
import { dateOnly, dateStr } from "./time";

/**
 * BUKU KAS & BANK SEDERHANA (mode sederhana). Bukan jurnal akuntansi terkunci: catatan masuk / keluar per rekening, transfer antar rekening,
 * saldo per rekening, cocokkan saldo dengan aplikasi bank, hitung saldo awal mundur, cashflow bulanan per kategori.
 * Rekening & kategori dikelola Owner lewat UI (tidak ada nama / nomor rekening di kode). Tidak ada kas tunai: hanya rekening yang diisi user.
 * Catatan bertanggal sebelum "tanggal mulai buku" (setting kas_mulai) ditolak: sudah tercakup saldo awal. Edit / hapus beraudit (hapus = soft delete).
 */
type Tx = Prisma.TransactionClient | typeof prisma;
type Actor = { id: string; name: string };

export class KasError extends Error {}

export const KAS_MULAI_SETTING = "kas_mulai";
export const KAS_MULAI_DEFAULT = "2026-12-01";

export async function kasMulai(db: Tx = prisma): Promise<string> {
  const v = (await db.setting.findUnique({ where: { key: KAS_MULAI_SETTING } }))?.value?.trim();
  return v && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : KAS_MULAI_DEFAULT;
}

/** Ubah tanggal mulai buku (Owner). Ditolak bila sudah ada catatan aktif bertanggal sebelum tanggal baru. */
export async function setKasMulai(tanggal: string, actor: Actor) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(tanggal)) throw new KasError("Tanggal mulai tidak valid (YYYY-MM-DD)");
  return prisma.$transaction(async (tx) => {
    const lama = await kasMulai(tx);
    const sebelum = await tx.kasCatatan.count({ where: { deletedAt: null, date: { lt: dateOnly(tanggal) } } });
    if (sebelum > 0) throw new KasError(`Sudah ada ${sebelum} catatan bertanggal sebelum ${tanggal}. Hapus / pindahkan dulu, atau pilih tanggal lebih awal.`);
    await tx.setting.upsert({ where: { key: KAS_MULAI_SETTING }, create: { key: KAS_MULAI_SETTING, value: tanggal }, update: { value: tanggal } });
    await audit(actor, "KAS_MULAI", "Setting", KAS_MULAI_SETTING, { lama, baru: tanggal }, tx);
    return tanggal;
  });
}

const rp = (n: number | bigint) => Number(n).toLocaleString("id-ID");
const name2 = (s: string, label: string) => {
  const v = s.trim().replace(/\s+/g, " ");
  if (v.length < 2) throw new KasError(`${label} minimal 2 huruf`);
  if (v.length > 60) throw new KasError(`${label} maksimal 60 huruf`);
  return v;
};

// ---------------- Rekening & kategori (dikelola Owner) ----------------

export async function simpanRekening(input: { id?: string | null; name: string; kind?: string; note?: string | null; active?: boolean; sortOrder?: number }, actor: Actor) {
  const name = name2(input.name, "Nama rekening");
  const kind = input.kind === "EWALLET" ? "EWALLET" : "BANK";
  return prisma.$transaction(async (tx) => {
    const dupe = await tx.kasRekening.findFirst({ where: { name: { equals: name, mode: "insensitive" }, ...(input.id ? { id: { not: input.id } } : {}) } });
    if (dupe) throw new KasError(`Rekening "${name}" sudah ada`);
    const data = { name, kind, note: input.note?.trim() || null, ...(input.active != null ? { active: input.active } : {}), ...(input.sortOrder != null ? { sortOrder: input.sortOrder } : {}) };
    const r = input.id ? await tx.kasRekening.update({ where: { id: input.id }, data }) : await tx.kasRekening.create({ data });
    await audit(actor, input.id ? "KAS_REKENING_DIUBAH" : "KAS_REKENING_BARU", "KasRekening", r.id, data, tx);
    return r;
  });
}

export async function simpanKategori(input: { id?: string | null; name: string; direction: string; active?: boolean; sortOrder?: number }, actor: Actor) {
  const name = name2(input.name, "Nama kategori");
  if (input.direction !== "MASUK" && input.direction !== "KELUAR") throw new KasError("Arah kategori: MASUK atau KELUAR");
  return prisma.$transaction(async (tx) => {
    const dupe = await tx.kasKategori.findFirst({ where: { name: { equals: name, mode: "insensitive" }, direction: input.direction, ...(input.id ? { id: { not: input.id } } : {}) } });
    if (dupe) throw new KasError(`Kategori "${name}" (${input.direction.toLowerCase()}) sudah ada`);
    if (input.id) {
      const cur = await tx.kasKategori.findUniqueOrThrow({ where: { id: input.id } });
      if (cur.direction !== input.direction && (await tx.kasCatatan.count({ where: { kategoriId: input.id, deletedAt: null } }))) throw new KasError("Arah kategori tidak bisa diganti karena sudah dipakai catatan");
    }
    const data = { name, direction: input.direction, ...(input.active != null ? { active: input.active } : {}), ...(input.sortOrder != null ? { sortOrder: input.sortOrder } : {}) };
    const k = input.id ? await tx.kasKategori.update({ where: { id: input.id }, data }) : await tx.kasKategori.create({ data });
    await audit(actor, input.id ? "KAS_KATEGORI_DIUBAH" : "KAS_KATEGORI_BARU", "KasKategori", k.id, data, tx);
    return k;
  });
}

// ---------------- Catatan ----------------

export type CatatInput = {
  date: string; rekeningId: string; direction: "MASUK" | "KELUAR"; kategoriId?: string | null; amount: number; note?: string | null;
  photoPath?: string | null; photoMime?: string | null; refType?: string | null; refId?: string | null;
};

async function cekTanggal(tx: Tx, date: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new KasError("Tanggal tidak valid");
  const mulai = await kasMulai(tx);
  if (date < mulai) throw new KasError(`Tanggal ${date} sebelum tanggal mulai buku (${mulai}): sudah tercakup saldo awal, tidak perlu dicatat`);
}
function cekJumlah(amount: number) {
  if (!Number.isInteger(amount) || amount <= 0) throw new KasError("Jumlah harus bilangan bulat lebih dari 0");
  if (amount > 100_000_000_000) throw new KasError("Jumlah terlalu besar");
}

/** Catat satu kas masuk / keluar (bisa dipanggil modul lain dengan refType/refId, mis. pembayaran hutang / fee borongan → catatan keluar) */
export async function catatKas(input: CatatInput, actor: Actor, tx0?: Prisma.TransactionClient) {
  const run = async (tx: Tx) => {
    if (input.direction !== "MASUK" && input.direction !== "KELUAR") throw new KasError("Pilih masuk atau keluar");
    cekJumlah(input.amount);
    await cekTanggal(tx, input.date);
    const rek = await tx.kasRekening.findUnique({ where: { id: input.rekeningId } });
    if (!rek || !rek.active) throw new KasError("Pilih rekening yang aktif");
    if (input.kategoriId) {
      const k = await tx.kasKategori.findUnique({ where: { id: input.kategoriId } });
      if (!k || !k.active) throw new KasError("Kategori tidak ditemukan / nonaktif");
      if (k.direction !== input.direction) throw new KasError(`Kategori "${k.name}" untuk kas ${k.direction.toLowerCase()}`);
    } else if (!input.refType) throw new KasError("Pilih kategori");
    const number = await nextNumber(tx, "KAS", dateOnly(input.date));
    const c = await tx.kasCatatan.create({
      data: {
        number, date: dateOnly(input.date), rekeningId: rek.id, direction: input.direction, kategoriId: input.kategoriId ?? null, amount: BigInt(input.amount),
        note: input.note?.trim().slice(0, 300) || null, photoPath: input.photoPath ?? null, photoMime: input.photoMime ?? null, refType: input.refType ?? null, refId: input.refId ?? null, createdBy: actor.name,
      },
    });
    await audit(actor, "KAS_DICATAT", "KasCatatan", c.id, { number, rekening: rek.name, direction: input.direction, amount: input.amount, ref: input.refType ? `${input.refType}:${input.refId}` : undefined }, tx);
    return c;
  };
  return tx0 ? run(tx0) : prisma.$transaction(run);
}

/** Transfer antar rekening: dua baris (keluar dari asal, masuk ke tujuan) ber-transferId sama; bukan pemasukan / pengeluaran di cashflow */
export async function transferKas(input: { date: string; dariId: string; keId: string; amount: number; note?: string | null }, actor: Actor) {
  if (input.dariId === input.keId) throw new KasError("Rekening asal dan tujuan harus berbeda");
  cekJumlah(input.amount);
  return prisma.$transaction(async (tx) => {
    await cekTanggal(tx, input.date);
    const [a, b] = await Promise.all([tx.kasRekening.findUnique({ where: { id: input.dariId } }), tx.kasRekening.findUnique({ where: { id: input.keId } })]);
    if (!a?.active || !b?.active) throw new KasError("Pilih rekening asal & tujuan yang aktif");
    const transferId = crypto.randomUUID();
    const mk = async (rekeningId: string, direction: "MASUK" | "KELUAR", note: string) =>
      tx.kasCatatan.create({ data: { number: await nextNumber(tx, "KAS", dateOnly(input.date)), date: dateOnly(input.date), rekeningId, direction, amount: BigInt(input.amount), note, transferId, refType: "TRANSFER", createdBy: actor.name } });
    const note = input.note?.trim().slice(0, 300) || "";
    const out = await mk(a.id, "KELUAR", `Transfer ke ${b.name}${note ? ` · ${note}` : ""}`);
    const inn = await mk(b.id, "MASUK", `Transfer dari ${a.name}${note ? ` · ${note}` : ""}`);
    await audit(actor, "KAS_TRANSFER", "KasCatatan", transferId, { dari: a.name, ke: b.name, amount: input.amount, nomor: [out.number, inn.number] }, tx);
    return { transferId, keluar: out, masuk: inn };
  });
}

/** Edit catatan (tanggal, kategori, jumlah, keterangan; rekening untuk catatan biasa). Transfer: tanggal, jumlah, keterangan di kedua baris. Beraudit (nilai lama → baru). */
export async function editKas(id: string, patch: { date?: string; rekeningId?: string; kategoriId?: string | null; amount?: number; note?: string | null }, actor: Actor, tx0?: Prisma.TransactionClient) {
  const run = async (tx: Prisma.TransactionClient) => {
    const c = await tx.kasCatatan.findUniqueOrThrow({ where: { id } });
    if (c.deletedAt) throw new KasError(`${c.number} sudah dihapus`);
    const date = patch.date ?? dateStr(c.date);
    await cekTanggal(tx, date);
    const amount = patch.amount ?? Number(c.amount);
    cekJumlah(amount);
    if (c.transferId) {
      if (patch.rekeningId && patch.rekeningId !== c.rekeningId) throw new KasError("Rekening transfer tidak bisa diubah: hapus lalu buat transfer baru");
      await tx.kasCatatan.updateMany({ where: { transferId: c.transferId, deletedAt: null }, data: { date: dateOnly(date), amount: BigInt(amount), updatedBy: actor.name } });
      if (patch.note !== undefined) await tx.kasCatatan.update({ where: { id }, data: { note: patch.note?.trim().slice(0, 300) || null } });
    } else {
      if (patch.rekeningId) {
        const rek = await tx.kasRekening.findUnique({ where: { id: patch.rekeningId } });
        if (!rek?.active) throw new KasError("Pilih rekening yang aktif");
      }
      const kategoriId = patch.kategoriId === undefined ? c.kategoriId : patch.kategoriId;
      if (kategoriId) {
        const k = await tx.kasKategori.findUnique({ where: { id: kategoriId } });
        if (!k) throw new KasError("Kategori tidak ditemukan");
        if (k.direction !== c.direction) throw new KasError(`Kategori "${k.name}" untuk kas ${k.direction.toLowerCase()}`);
      } else if (!c.refType) throw new KasError("Pilih kategori");
      await tx.kasCatatan.update({ where: { id }, data: { date: dateOnly(date), amount: BigInt(amount), rekeningId: patch.rekeningId ?? c.rekeningId, kategoriId: kategoriId ?? null, ...(patch.note !== undefined ? { note: patch.note?.trim().slice(0, 300) || null } : {}), updatedBy: actor.name } });
    }
    await audit(actor, "KAS_DIUBAH", "KasCatatan", id, { nomor: c.number, lama: { date: dateStr(c.date), amount: Number(c.amount), rekeningId: c.rekeningId, kategoriId: c.kategoriId, note: c.note }, baru: { date, amount, rekeningId: patch.rekeningId ?? c.rekeningId, kategoriId: patch.kategoriId, note: patch.note } }, tx);
    return tx.kasCatatan.findUniqueOrThrow({ where: { id } });
  };
  return tx0 ? run(tx0) : prisma.$transaction(run);
}

/** Hapus catatan = soft delete (tidak hilang dari database), alasan wajib; transfer dihapus kedua barisnya */
export async function hapusKas(id: string, reason: string, actor: Actor, tx0?: Prisma.TransactionClient) {
  if (!reason?.trim()) throw new KasError("Alasan penghapusan wajib diisi");
  const run = async (tx: Prisma.TransactionClient) => {
    const c = await tx.kasCatatan.findUniqueOrThrow({ where: { id } });
    if (c.deletedAt) throw new KasError(`${c.number} sudah dihapus`);
    const where = c.transferId ? { transferId: c.transferId, deletedAt: null } : { id };
    const n = await tx.kasCatatan.updateMany({ where, data: { deletedAt: new Date(), deletedBy: actor.name, deleteReason: reason.trim().slice(0, 200) } });
    await audit(actor, "KAS_DIHAPUS", "KasCatatan", id, { nomor: c.number, amount: Number(c.amount), direction: c.direction, transfer: !!c.transferId, baris: n.count, alasan: reason.trim() }, tx);
    return n.count;
  };
  return tx0 ? run(tx0) : prisma.$transaction(run);
}

// ---------------- Saldo, cocokkan, saldo awal mundur ----------------

export type SaldoRekening = { id: string; name: string; kind: string; note: string | null; active: boolean; opening: number; masuk: number; keluar: number; saldo: number };

/** Saldo per rekening = saldo awal + masuk − keluar (catatan aktif, sampai tanggal `sampai` bila diberikan) */
export async function saldoRekening(db: Tx = prisma, opt: { sampai?: string; rekeningId?: string } = {}): Promise<SaldoRekening[]> {
  const rek = await db.kasRekening.findMany({ where: opt.rekeningId ? { id: opt.rekeningId } : {}, orderBy: [{ sortOrder: "asc" }, { name: "asc" }] });
  const g = await db.kasCatatan.groupBy({ by: ["rekeningId", "direction"], where: { deletedAt: null, ...(opt.sampai ? { date: { lte: dateOnly(opt.sampai) } } : {}) }, _sum: { amount: true } });
  return rek.map((r) => {
    const m = Number(g.find((x) => x.rekeningId === r.id && x.direction === "MASUK")?._sum.amount ?? 0);
    const k = Number(g.find((x) => x.rekeningId === r.id && x.direction === "KELUAR")?._sum.amount ?? 0);
    const opening = Number(r.openingBalance);
    return { id: r.id, name: r.name, kind: r.kind, note: r.note, active: r.active, opening, masuk: m, keluar: k, saldo: opening + m - k };
  });
}

/** Cocokkan saldo: bandingkan saldo sistem (sampai tanggal itu) dengan saldo di aplikasi bank; selisih disimpan sebagai riwayat */
export async function cocokkanSaldo(input: { rekeningId: string; saldoReal: number; tanggal: string; note?: string | null }, actor: Actor) {
  if (!Number.isInteger(input.saldoReal)) throw new KasError("Saldo di aplikasi bank harus bilangan bulat (Rp)");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.tanggal)) throw new KasError("Tanggal tidak valid");
  return prisma.$transaction(async (tx) => {
    const [s] = await saldoRekening(tx, { rekeningId: input.rekeningId, sampai: input.tanggal });
    if (!s) throw new KasError("Rekening tidak ditemukan");
    const selisih = input.saldoReal - s.saldo;
    const c = await tx.kasCocok.create({ data: { rekeningId: s.id, tanggal: dateOnly(input.tanggal), saldoSistem: BigInt(s.saldo), saldoReal: BigInt(input.saldoReal), selisih: BigInt(selisih), note: input.note?.trim().slice(0, 200) || null, createdBy: actor.name } });
    await audit(actor, "KAS_COCOK", "KasRekening", s.id, { rekening: s.name, tanggal: input.tanggal, saldoSistem: s.saldo, saldoReal: input.saldoReal, selisih }, tx);
    return { ...c, rekening: s.name, saldoSistem: s.saldo, selisih };
  });
}

export type AwalMundur = { rekeningId: string; rekening: string; saldoSekarang: number; tanggal: string; mulai: string; masuk: number; keluar: number; awal: number; rumus: string };

/** Hitung saldo awal mundur: saldo awal = saldo sekarang (dari aplikasi bank) − masuk + keluar, catatan aktif sejak tanggal mulai buku s/d tanggal saldo. Hanya menghitung (tidak menyimpan). */
export async function hitungAwalMundur(db: Tx, input: { rekeningId: string; saldoSekarang: number; tanggal: string }): Promise<AwalMundur> {
  if (!Number.isInteger(input.saldoSekarang)) throw new KasError("Saldo sekarang harus bilangan bulat (Rp)");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.tanggal)) throw new KasError("Tanggal saldo tidak valid");
  const rek = await db.kasRekening.findUniqueOrThrow({ where: { id: input.rekeningId } });
  const mulai = await kasMulai(db);
  if (input.tanggal < mulai) throw new KasError(`Tanggal saldo sebelum tanggal mulai buku (${mulai})`);
  const g = await db.kasCatatan.groupBy({ by: ["direction"], where: { rekeningId: rek.id, deletedAt: null, date: { gte: dateOnly(mulai), lte: dateOnly(input.tanggal) } }, _sum: { amount: true } });
  const masuk = Number(g.find((x) => x.direction === "MASUK")?._sum.amount ?? 0);
  const keluar = Number(g.find((x) => x.direction === "KELUAR")?._sum.amount ?? 0);
  const awal = input.saldoSekarang - masuk + keluar;
  return { rekeningId: rek.id, rekening: rek.name, saldoSekarang: input.saldoSekarang, tanggal: input.tanggal, mulai, masuk, keluar, awal, rumus: `Saldo awal = saldo ${input.tanggal} Rp ${rp(input.saldoSekarang)} − masuk Rp ${rp(masuk)} + keluar Rp ${rp(keluar)} (catatan ${mulai} s/d ${input.tanggal}) = Rp ${rp(awal)}` };
}

/** Tetapkan saldo awal rekening (Owner). Dihitung ulang bila ada catatan yang terlewat. */
export async function tetapkanSaldoAwal(rekeningId: string, awal: number, actor: Actor) {
  if (!Number.isInteger(awal)) throw new KasError("Saldo awal harus bilangan bulat (Rp)");
  return prisma.$transaction(async (tx) => {
    const r = await tx.kasRekening.findUniqueOrThrow({ where: { id: rekeningId } });
    const upd = await tx.kasRekening.update({ where: { id: rekeningId }, data: { openingBalance: BigInt(awal), openingSetAt: new Date(), openingSetBy: actor.name } });
    await audit(actor, "KAS_SALDO_AWAL", "KasRekening", rekeningId, { rekening: r.name, lama: Number(r.openingBalance), baru: awal, mulai: await kasMulai(tx) }, tx);
    return upd;
  });
}

// ---------------- Cashflow ----------------

export type CashflowKategori = { kategoriId: string | null; nama: string; masuk: number; keluar: number };

/** Cashflow bulanan per kategori (transfer antar rekening tidak dihitung). bulan = "YYYY-MM" */
export async function cashflowBulanan(db: Tx, bulan: string): Promise<{ bulan: string; kategori: CashflowKategori[]; masuk: number; keluar: number; bersih: number }> {
  if (!/^\d{4}-\d{2}$/.test(bulan)) throw new KasError("Bulan tidak valid (YYYY-MM)");
  const [y, m] = bulan.split("-").map(Number);
  const start = new Date(Date.UTC(y, m - 1, 1)), end = new Date(Date.UTC(y, m, 1));
  const g = await db.kasCatatan.groupBy({ by: ["kategoriId", "direction"], where: { deletedAt: null, transferId: null, date: { gte: start, lt: end } }, _sum: { amount: true } });
  const names = new Map((await db.kasKategori.findMany({ select: { id: true, name: true } })).map((k) => [k.id, k.name]));
  const by = new Map<string, CashflowKategori>();
  for (const x of g) {
    const key = x.kategoriId ?? "-";
    const cur = by.get(key) ?? { kategoriId: x.kategoriId, nama: x.kategoriId ? names.get(x.kategoriId) ?? "(kategori dihapus)" : "(otomatis / tanpa kategori)", masuk: 0, keluar: 0 };
    if (x.direction === "MASUK") cur.masuk += Number(x._sum.amount ?? 0); else cur.keluar += Number(x._sum.amount ?? 0);
    by.set(key, cur);
  }
  const kategori = [...by.values()].sort((a, b) => b.masuk + b.keluar - (a.masuk + a.keluar));
  const masuk = kategori.reduce((a, k) => a + k.masuk, 0), keluar = kategori.reduce((a, k) => a + k.keluar, 0);
  return { bulan, kategori, masuk, keluar, bersih: masuk - keluar };
}
