import type { Prisma, PrismaClient } from "@prisma/client";
import { COA, defaultStoreId, postJournal } from "./accounting";
import { nextNumber } from "./numbering";
import { createLoanRecord } from "./payables";
import { REKON_SOURCE } from "./rekonPersediaan";

/**
 * Saldo utang per pihak dari data konfirmasi user (CSV di luar repo: `pihak,jenis(supplier|modal),sisa,tanggal`; alias pihak dipisah `|`).
 * HANYA tampilan + usulan; koreksi hanya dengan flag eksplisit per pihak. Tidak ada data nyata di kode/tes.
 *  - supplier: saldo sistem = Σ sisa UTG yang cocok nama; pembayaran Finance yang cocok nama (sebelum/sesudah tanggal UTG, bertaut/tidak, akun debitnya)
 *    → saldo sistem setelah koreksi utang-awal (pembayaran ≥ tanggal UTG yang mendebit persediaan mengurangi UTG) → selisih terhadap target.
 *  - modal: pinjaman (Payable PINJAMAN) cocok nama + transaksi Finance yang menyebut pihak itu.
 */
type Db = PrismaClient | Prisma.TransactionClient;
const INV = [COA.PERSEDIAAN_BAHAN, COA.PERSEDIAAN_BDP, COA.PERSEDIAAN_JADI] as string[];
const TOL = 500;

export type CsvRow = { pihak: string; aliases: string[]; jenis: "supplier" | "modal"; sisa: number; tanggal: string };

export function parseUtangCsv(text: string): CsvRow[] {
  const out: CsvRow[] = [];
  for (const raw of text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#"))) {
    const c = raw.split(",").map((x) => x.trim().replace(/^"|"$/g, ""));
    if (c.length < 3 || /^pihak$/i.test(c[0])) continue; // baris judul
    const jenis = c[1].toLowerCase();
    if (jenis !== "supplier" && jenis !== "modal") throw new Error(`Jenis harus supplier|modal: "${raw.slice(0, 40)}"`);
    const sisa = Number(c[2].replace(/[^0-9]/g, ""));
    if (!Number.isFinite(sisa) || sisa < 0) throw new Error(`Sisa tidak valid: "${raw.slice(0, 40)}"`);
    const aliases = c[0].split("|").map((x) => x.trim()).filter(Boolean);
    out.push({ pihak: aliases[0] ?? c[0], aliases, jenis, sisa, tanggal: (c[3] ?? "").slice(0, 10) });
  }
  return out;
}

const words = (s: string) => s.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 3);
/** Alias cocok bila semua kata alias (≥3 huruf) ada di teks */
export const namaCocok = (teks: string, aliases: string[]) => {
  const tw = new Set(words(teks));
  return aliases.some((a) => { const aw = words(a); return aw.length > 0 && aw.every((w) => tw.has(w)); });
};

/** Akhir hari tanggal target (WIB); kosong = tanpa batas */
const akhirHari = (t: string) => (/^\d{4}-\d{2}-\d{2}$/.test(t) ? new Date(`${t}T23:59:59.999+07:00`) : null);
/** Catatan payable buatan koreksi (saldo awal / sinkron): selalu ikut saldo walau tanggalnya setelah tanggal target */
const KOREKSI_NOTE = /Utang lama \(saldo awal\)|Saldo awal \(konfirmasi user\)|Penyesuaian sinkron saldo/i;

export type TxLepas = { txNumber: string; date: Date; arah: string; nominal: number; teks: string; diinput?: Date };
export type PembayaranRow = { txNumber: string; txId: string; date: Date; nominal: number; teks: string; bertaut: string | null; debit: { akun: string; nominal: number }[]; sebelumUtg: boolean };
export type UtgRow = { number: string; id: string; date: Date; amount: number; paid: number; sisa: number; vendor: string };
export type Usulan = { jenis: "RECLAS_BAYAR" | "UTANG_LAMA" | "KURANGI_UTANG_LAMA" | "TAUTKAN_BAYAR" | "SALDO_AWAL_MODAL" | "KONFIRMASI"; amount: number; keterangan: string; txNumber?: string; akunCr?: string; txId?: string };
export type PihakAnalisa = {
  row: CsvRow; utg: UtgRow[]; pembayaran: PembayaranRow[]; modal: UtgRow[]; saldoSistem: number; efekKoreksiAwal: number; saldoSetelahKoreksi: number; selisih: number; usulan: Usulan[];
  transaksiModal: { txNumber: string; date: Date; arah: string; nominal: number; teks: string }[];
  /** Pembayaran Finance ke pihak modal yang SUDAH mendebit akun kewajiban (2-xxxx) tetapi belum bertaut ke pinjaman: mengurangi saldo, tidak boleh dihitung dua kali */
  bayarModal: { txNumber: string; txId: string; date: Date; nominal: number }[];
  /** Saldo akhir bila semua usulan diterapkan (harus = target) */
  saldoAkhir: number;
  /** Transaksi cocok nama bertanggal SETELAH tanggal target: tidak dihitung */
  setelahTarget: TxLepas[];
  /** Waktu koreksi saldo pertama dibuat (UTG/pinjaman buatan koreksi) dan transaksi bertanggal ≤ tanggal target yang diinput SETELAH itu: saldo koreksi belum memperhitungkannya (jalankan --sinkron) */
  koreksiAt: Date | null;
  susulan: TxLepas[];
};

export async function analisaSaldoUtang(db: Db, rows: CsvRow[]): Promise<PihakAnalisa[]> {
  const payables = await db.payable.findMany({ include: { supplier: { select: { name: true, aliases: true } } }, orderBy: { date: "asc" } });
  const txs = await db.financeTransaction.findMany({ where: { status: "DIBUKUKAN", deletedAt: null, origin: null }, select: { id: true, number: true, date: true, createdAt: true, amount: true, direction: true, note: true, rawText: true, counterparty: true, payableId: true, journalId: true } });
  const jl = txs.length ? await db.journalLine.findMany({ where: { journalId: { in: txs.map((t) => t.journalId).filter((x): x is string => !!x) }, debit: { gt: 0 } }, select: { journalId: true, debit: true, account: { select: { code: true } } } }) : [];
  const payNum = new Map(payables.map((p) => [p.id, p.number]));
  const out: PihakAnalisa[] = [];
  for (const row of rows) {
    const batas = akhirHari(row.tanggal);
    // Pembayaran ber-UTG bertanggal SETELAH tanggal target belum terjadi pada tanggal itu: tidak mengurangi saldo per tanggal target
    const lewat = new Map<string, number>();
    if (batas) for (const t of txs) if (t.payableId && t.direction === "KELUAR" && t.date > batas) lewat.set(t.payableId, (lewat.get(t.payableId) ?? 0) + Number(t.amount));
    const mine = payables.filter((p) => (!batas || p.date <= batas || KOREKSI_NOTE.test(p.note ?? "")) && namaCocok([p.vendor, p.supplier?.name, ...(p.supplier?.aliases ?? [])].filter(Boolean).join(" "), row.aliases) || row.aliases.some((a) => namaCocok(p.vendor, [a])));
    const toUtg = (p: (typeof payables)[number]): UtgRow => ({ number: p.number, id: p.id, date: p.date, amount: Number(p.amount), paid: Math.max(0, Number(p.paid) - (lewat.get(p.id) ?? 0)), sisa: Number(p.amount) - Math.max(0, Number(p.paid) - (lewat.get(p.id) ?? 0)), vendor: p.vendor });
    const utg = mine.filter((p) => p.kind === "USAHA").map(toUtg);
    const modal = mine.filter((p) => p.kind === "PINJAMAN").map(toUtg);
    const own = row.jenis === "supplier" ? utg : modal;
    const saldoSistem = own.reduce((a, u) => a + u.sisa, 0);
    const firstUtg = utg.length ? Math.min(...utg.map((u) => u.date.getTime())) : null;
    const cocok = txs.filter((t) => namaCocok([t.note, t.rawText, t.counterparty].filter(Boolean).join(" "), row.aliases));
    const matched = cocok.filter((t) => !batas || t.date <= batas);
    const lepas = (t: (typeof txs)[number]): TxLepas => ({ txNumber: t.number, date: t.date, arah: t.direction, nominal: Number(t.amount), teks: [t.note, t.rawText, t.counterparty].filter(Boolean).join(" · "), diinput: t.createdAt });
    const setelahTarget = batas ? cocok.filter((t) => t.date > batas).map(lepas) : [];
    const koreksiPay = mine.filter((p) => KOREKSI_NOTE.test(p.note ?? ""));
    const kj = await db.journal.findMany({ where: { OR: ["KURANG", "LAMA", "TAUT"].map((k) => ({ sourceId: `SALDO-UTANG-${k}:${row.pihak}` })).concat([{ sourceId: `SALDO-AWAL-MODAL:${row.pihak}` }]).concat({ sourceId: { startsWith: `SALDO-UTANG-SINKRON:${row.pihak}:` } } as never) }, select: { createdAt: true } });
    const stamps = [...koreksiPay.map((p) => p.createdAt.getTime()), ...kj.map((j) => j.createdAt.getTime())];
    const koreksiAt = stamps.length ? new Date(Math.min(...stamps)) : null;
    const susulan = koreksiAt ? matched.filter((t) => t.createdAt > koreksiAt).map(lepas) : [];
    const pembayaran: PembayaranRow[] = row.jenis === "supplier" ? matched.filter((t) => t.direction === "KELUAR").map((t) => ({
      txNumber: t.number, txId: t.id, date: t.date, nominal: Number(t.amount), teks: [t.note, t.rawText, t.counterparty].filter(Boolean).join(" · "), bertaut: t.payableId ? payNum.get(t.payableId) ?? "?" : null,
      debit: jl.filter((l) => l.journalId === t.journalId).map((l) => ({ akun: l.account.code, nominal: Number(l.debit) })), sebelumUtg: firstUtg != null && t.date.getTime() < firstUtg,
    })) : [];
    // Efek koreksi utang-awal (--angsuran=ya): pembayaran tak bertaut, mendebit persediaan, pada/sesudah tanggal UTG pertama → mengurangi sisa UTG
    // Pembayaran pada/sesudah tanggal UTG: yang mendebit persediaan dikoreksi menjadi Dr 2-1100 (koreksi:utang-awal --angsuran=ya); yang SUDAH Dr 2-1100 hanya perlu ditautkan ke UTG
    const afterUtg = pembayaran.filter((p) => !p.bertaut && !p.sebelumUtg && firstUtg != null);
    const efekInv = afterUtg.reduce((a, p) => a + p.debit.filter((d) => INV.includes(d.akun)).reduce((x, d) => x + d.nominal, 0), 0);
    const efekTaut = afterUtg.reduce((a, p) => a + p.debit.filter((d) => d.akun === COA.UTANG_USAHA).reduce((x, d) => x + d.nominal, 0), 0);
    const efekKoreksiAwal = Math.min(efekInv + efekTaut, saldoSistem);
    const saldoSetelahKoreksi = saldoSistem - efekKoreksiAwal;
    const selisih = saldoSetelahKoreksi - row.sisa;
    const usulan: Usulan[] = [];
    const bayarModalRows = row.jenis === "modal" ? matched.filter((t) => t.direction === "KELUAR" && !t.payableId).map((t) => ({ txNumber: t.number, txId: t.id, date: t.date, nominal: jl.filter((l) => l.journalId === t.journalId && l.account.code.startsWith("2-")).reduce((a, l) => a + Number(l.debit), 0) })).filter((x) => x.nominal > 0) : [];
    let adj = 0; // penyesuaian saldo awal ke 3-9000 (+ = naikkan utang, − = turunkan utang)
    if (row.jenis === "supplier") {
      if (efekTaut > TOL) usulan.push({ jenis: "TAUTKAN_BAYAR", amount: efekTaut, keterangan: `tautkan pembayaran yang sudah Dr 2-1100 ke UTG (tandai terbayar; tanpa jurnal) — ${afterUtg.filter((p) => p.debit.some((d) => d.akun === COA.UTANG_USAHA)).map((p) => p.txNumber).join(", ")}` });
      if (selisih > TOL) {
        let left = selisih;
        for (const p of afterUtg) {
          for (const d of p.debit.filter((x) => !INV.includes(x.akun) && x.akun !== COA.UTANG_USAHA && x.akun.startsWith("6-"))) {
            if (left <= TOL) break;
            const a = Math.min(left, d.nominal);
            usulan.push({ jenis: "RECLAS_BAYAR", amount: a, txNumber: p.txNumber, txId: p.txId, akunCr: d.akun, keterangan: `reklas pembayaran ${p.txNumber}: Dr 2-1100 / Cr ${d.akun} (dibukukan sebagai beban)` });
            left -= a;
          }
        }
        if (left > TOL) { usulan.push({ jenis: "KURANGI_UTANG_LAMA", amount: left, keterangan: "sisa selisih = penyesuaian saldo awal (utang lama sudah berkurang oleh pembayaran sebelum ERP): Dr 2-1100 / Cr 3-9000 Saldo Awal Ekuitas, mengurangi UTG (--utang-lama)" }); adj = -left; }
      } else if (selisih < -TOL) {
        usulan.push({ jenis: "UTANG_LAMA", amount: -selisih, keterangan: "sistem lebih kecil dari target: utang lama → Dr 3-9000 Saldo Awal Ekuitas / Cr 2-1100 + UTG baru (--utang-lama); bila pembelian kredit baru → catat lewat Pembelian (tempo) dengan barang & qty" });
        adj = -selisih;
      }
    } else {
      // Pembayaran yang sudah mendebit akun kewajiban dan belum bertaut mengurangi GL tanpa tercatat di pinjaman: saldo awal harus sebesar target + pembayaran itu, lalu pembayarannya ditautkan (tidak dihitung dua kali)
      const bayar = bayarModalRows;
      const P = bayar.reduce((a, b) => a + b.nominal, 0);
      const X = row.sisa - saldoSistem + P;
      if (X > TOL) usulan.push({ jenis: "SALDO_AWAL_MODAL", amount: X, keterangan: `saldo awal pinjaman Dr 3-9000 / Cr akun pinjaman Rp${X.toLocaleString("id-ID")}${P > 0 ? ` (target ${row.sisa.toLocaleString("id-ID")} + pembayaran sudah dibukukan ${P.toLocaleString("id-ID")}: ${bayar.map((b) => b.txNumber).join(", ")} ditautkan sebagai terbayar, jadi sisa = target)` : ""} (--saldo-awal-modal)` });
      else if (selisih > TOL) usulan.push({ jenis: "KONFIRMASI", amount: selisih, keterangan: "perlu konfirmasi: cicilan/pelunasan tak tercatat? (sistem lebih besar dari target)" });
      adj = X > TOL ? X - P : 0;
    }
    const saldoAkhir = row.jenis === "supplier" ? saldoSetelahKoreksi - usulan.filter((u) => u.jenis === "RECLAS_BAYAR").reduce((x, u) => x + u.amount, 0) + adj : saldoSistem + adj;
    const transaksiModal = row.jenis === "modal" ? matched.map((t) => ({ txNumber: t.number, date: t.date, arah: t.direction, nominal: Number(t.amount), teks: [t.note, t.rawText, t.counterparty].filter(Boolean).join(" · ") })) : [];
    out.push({ row, utg, pembayaran, modal, saldoSistem, efekKoreksiAwal, saldoSetelahKoreksi, selisih, usulan, transaksiModal, bayarModal: bayarModalRows, saldoAkhir, setelahTarget, koreksiAt, susulan });
  }
  return out;
}

export type OpsiSaldoUtang = { pihak: string; utangLama?: boolean; reklasBayar?: boolean; saldoAwalModal?: boolean; tautkanBayar?: boolean };

/** Koreksi per pihak (HARUS menyebut pihak, tiap jenis koreksi dengan flag sendiri). Idempoten: sourceId + selisih dihitung ulang. */
export async function koreksiSaldoUtang(db: PrismaClient, rows: CsvRow[], apply: boolean, opsi: OpsiSaldoUtang) {
  const target = rows.filter((r) => r.aliases.some((a) => a.toLowerCase() === opsi.pihak.toLowerCase()));
  if (!target.length) throw new Error(`Pihak "${opsi.pihak}" tidak ada di file`);
  const [a] = await analisaSaldoUtang(db, target);
  const actor = { id: "system", name: "skrip koreksi:saldo-utang" };
  const done: string[] = [];
  const rencana: { kode: string; keterangan: string; amount: number }[] = [];
  if (opsi.reklasBayar) for (const u of a.usulan.filter((x) => x.jenis === "RECLAS_BAYAR")) rencana.push({ kode: `SALDO-UTANG-REKLAS:${u.txNumber}`, keterangan: u.keterangan, amount: u.amount });
  if (opsi.tautkanBayar) for (const u of a.usulan.filter((x) => x.jenis === "TAUTKAN_BAYAR")) rencana.push({ kode: `SALDO-UTANG-TAUT:${a.row.pihak}`, keterangan: u.keterangan, amount: u.amount });
  if (opsi.utangLama) for (const u of a.usulan.filter((x) => x.jenis === "KURANGI_UTANG_LAMA")) rencana.push({ kode: `SALDO-UTANG-KURANG:${a.row.pihak}`, keterangan: `Penyesuaian saldo awal ${a.row.pihak}: Dr 2-1100 / Cr 3-9000 (mengurangi UTG)`, amount: u.amount });
  if (opsi.utangLama) for (const u of a.usulan.filter((x) => x.jenis === "UTANG_LAMA")) rencana.push({ kode: `SALDO-UTANG-LAMA:${a.row.pihak}`, keterangan: `Utang lama ${a.row.pihak}: Dr 3-9000 / Cr 2-1100 + UTG`, amount: u.amount });
  if (opsi.saldoAwalModal) for (const u of a.usulan.filter((x) => x.jenis === "SALDO_AWAL_MODAL")) rencana.push({ kode: `SALDO-AWAL-MODAL:${a.row.pihak}`, keterangan: `Saldo awal pinjaman ${a.row.pihak}: Dr 3-9000 / Cr pinjaman`, amount: u.amount });
  if (!apply) return { analisa: a, rencana, done };
  for (const r of rencana) {
    await db.$transaction(async (tx) => {
      if (await tx.journal.findFirst({ where: { sourceId: r.kode, reversalOfId: null, source: { in: [REKON_SOURCE, "SALDO_AWAL", "UTANG"] } } })) return;
      const date = new Date();
      if (r.kode.startsWith("SALDO-UTANG-REKLAS:")) {
        const u = a.usulan.find((x) => `SALDO-UTANG-REKLAS:${x.txNumber}` === r.kode)!;
        const j = await postJournal(tx, { date, storeId: await defaultStoreId(tx), description: r.keterangan.slice(0, 150), source: REKON_SOURCE, sourceId: r.kode, actor, lines: [{ accountCode: COA.UTANG_USAHA, debit: r.amount, memo: `REKON:${r.kode}` }, { accountCode: u.akunCr!, credit: r.amount, memo: `REKON:${r.kode}` }] });
        const utg = a.utg[0];
        if (utg) {
          const room = utg.amount - utg.paid;
          await tx.payable.update({ where: { id: utg.id }, data: { paid: { increment: BigInt(Math.max(0, Math.min(room, r.amount))) } } });
          await tx.financeTransaction.update({ where: { id: u.txId! }, data: { payableId: utg.id } });
        }
        await tx.auditLog.create({ data: { actorName: actor.name, action: "SALDO_UTANG_REKLAS", entity: "Journal", entityId: j.id, data: { kode: r.kode, jumlah: r.amount } as unknown as Prisma.InputJsonValue } });
      } else if (r.kode.startsWith("SALDO-UTANG-TAUT:")) {
        // Pembayaran yang sudah Dr 2-1100: hanya ditautkan ke UTG (tanpa jurnal baru)
        for (const p of a.pembayaran.filter((x) => !x.bertaut && !x.sebelumUtg)) {
          const n = p.debit.filter((d) => d.akun === COA.UTANG_USAHA).reduce((x, d) => x + d.nominal, 0);
          const utg = a.utg.find((u) => u.sisa > 0) ?? a.utg[0];
          if (!(n > 0) || !utg) continue;
          const cur = await tx.payable.findUniqueOrThrow({ where: { id: utg.id } });
          await tx.payable.update({ where: { id: utg.id }, data: { paid: { increment: BigInt(Math.max(0, Math.min(Number(cur.amount) - Number(cur.paid), n))) } } });
          await tx.financeTransaction.update({ where: { id: p.txId }, data: { payableId: utg.id } });
        }
        await tx.auditLog.create({ data: { actorName: actor.name, action: "SALDO_UTANG_TAUT", entity: "Payable", entityId: a.utg[0]?.id ?? a.row.pihak, data: { kode: r.kode, jumlah: r.amount } as unknown as Prisma.InputJsonValue } });
      } else if (r.kode.startsWith("SALDO-UTANG-KURANG:")) {
        const j = await postJournal(tx, { date, storeId: await defaultStoreId(tx), description: r.keterangan.slice(0, 150), source: "SALDO_AWAL", sourceId: r.kode, actor, lines: [{ accountCode: COA.UTANG_USAHA, debit: r.amount }, { accountCode: COA.EKUITAS_SALDO_AWAL, credit: r.amount }] });
        let left = r.amount;
        for (const u of [...a.utg].sort((x, y) => x.date.getTime() - y.date.getTime())) {
          if (left <= 0) break;
          const cur = await tx.payable.findUniqueOrThrow({ where: { id: u.id } });
          const take = Math.min(left, Number(cur.amount) - Number(cur.paid));
          if (take > 0) { await tx.payable.update({ where: { id: u.id }, data: { paid: { increment: BigInt(take) } } }); left -= take; }
        }
        await tx.auditLog.create({ data: { actorName: actor.name, action: "SALDO_UTANG_KURANG", entity: "Journal", entityId: j.id, data: { kode: r.kode, jumlah: r.amount } as unknown as Prisma.InputJsonValue } });
      } else if (r.kode.startsWith("SALDO-UTANG-LAMA:")) {
        const storeId = await defaultStoreId(tx);
        const j = await postJournal(tx, { date, storeId, description: r.keterangan.slice(0, 150), source: "SALDO_AWAL", sourceId: r.kode, actor, lines: [{ accountCode: COA.EKUITAS_SALDO_AWAL, debit: r.amount }, { accountCode: COA.UTANG_USAHA, credit: r.amount }] });
        const sup = await tx.supplier.findFirst({ where: { name: { equals: a.row.pihak, mode: "insensitive" } }, select: { id: true } });
        await tx.payable.create({ data: { number: await nextNumber(tx, "UTG", date), vendor: a.row.pihak, supplierId: sup?.id ?? null, storeId, date, amount: BigInt(r.amount), note: "Utang lama (saldo awal)", journalId: j.id } });
        await tx.auditLog.create({ data: { actorName: actor.name, action: "SALDO_UTANG_LAMA", entity: "Journal", entityId: j.id, data: { kode: r.kode, jumlah: r.amount } as unknown as Prisma.InputJsonValue } });
      } else {
        // Pinjaman lama lewat fungsi yang sudah ada (Dr Ekuitas Saldo Awal / Cr Hutang pinjaman + catatan Payable PINJAMAN)
        // Idempoten lewat selisih: sesudah dicatat, saldo sistem = target sehingga usulan hilang
        const loan = await createLoanRecord({ lender: a.row.pihak, amount: r.amount, date, note: "Saldo awal (konfirmasi user)", paidBefore: 0 }, actor, tx);
        // Pembayaran yang sudah mendebit akun kewajiban ditautkan sebagai terbayar (GL: Cr saldo awal − Dr pembayaran = target; tidak dihitung dua kali)
        const P = a.bayarModal.reduce((x, b) => x + b.nominal, 0);
        if (P > 0) {
          await tx.payable.update({ where: { id: loan.id }, data: { paid: { increment: BigInt(Math.min(P, r.amount)) } } });
          for (const b of a.bayarModal) await tx.financeTransaction.update({ where: { id: b.txId }, data: { payableId: loan.id } });
        }
      }
      done.push(r.kode);
    }, { isolationLevel: "Serializable", timeout: 30000 });
  }
  return { analisa: a, rencana, done };
}


export type SinkronHasil = {
  row: CsvRow; saldoKini: number; delta: number; aksi: "sudah-sesuai" | "tambah" | "kurangi"; kode: string | null; dibuat: boolean; saldoSesudah: number;
  /** Tidak bisa disinkronkan otomatis (mis. mengurangi lebih besar dari sisa utang) */
  masalah: string | null; peringatan: string[]; susulan: TxLepas[]; setelahTarget: TxLepas[];
};

/**
 * Sinkron ulang saldo per tanggal target: saldo sistem (UTG / pinjaman per tanggal target, termasuk koreksi lama) dibandingkan dengan target;
 * selisihnya dikoreksi dengan SATU jurnal delta bersumber SALDO_AWAL, sourceId `SALDO-UTANG-SINKRON:<pihak>:<n>` (tidak ada yang dihapus atau dibalik; koreksi lama tetap).
 * Selisih + : Dr 3-9000 / Cr akun hutang + UTG/pinjaman baru. Selisih − : Dr akun hutang / Cr 3-9000, menambah terbayar pada UTG/pinjaman (terlama dulu).
 * Idempoten: setelah sinkron selisih 0 sehingga dijalankan ulang tidak membuat apa pun. Satu transaksi per pihak.
 */
export async function sinkronSaldoUtang(db: PrismaClient, rows: CsvRow[], apply: boolean, opsi: { pihak?: string } = {}): Promise<SinkronHasil[]> {
  const target = opsi.pihak ? rows.filter((r) => r.aliases.some((a) => a.toLowerCase() === opsi.pihak!.toLowerCase())) : rows;
  if (!target.length) throw new Error(`Pihak "${opsi.pihak}" tidak ada di file`);
  const actor = { id: "system", name: "skrip koreksi:saldo-utang --sinkron" };
  const out: SinkronHasil[] = [];
  for (const row of target) {
    const [a] = await analisaSaldoUtang(db, [row]);
    const own = row.jenis === "supplier" ? a.utg : a.modal;
    const delta = row.sisa - a.saldoSistem;
    const peringatan: string[] = [];
    if (row.jenis === "supplier") {
      const lepas = a.pembayaran.filter((p) => !p.bertaut && !p.sebelumUtg && p.debit.some((d) => d.akun === COA.UTANG_USAHA || INV.includes(d.akun)));
      if (lepas.length) peringatan.push(`pembayaran bertanggal ≤ target yang belum bertaut ke UTG (${lepas.map((p) => p.txNumber).join(", ")}): tautkan dulu (koreksi:utang-awal --angsuran=ya atau --tautkan-bayar) agar tidak terhitung dua kali`);
    } else if (a.bayarModal.length) peringatan.push(`pembayaran ke pemberi pinjaman yang belum bertaut (${a.bayarModal.map((b) => b.txNumber).join(", ")}): tautkan dulu`);
    if (a.susulan.length) peringatan.push(`${a.susulan.length} transaksi bertanggal ≤ target diinput SETELAH koreksi (${a.susulan.map((t) => t.txNumber).join(", ")}): inilah yang membuat saldo menyimpang dari target`);
    const h: SinkronHasil = { row, saldoKini: a.saldoSistem, delta, aksi: Math.abs(delta) <= TOL ? "sudah-sesuai" : delta > 0 ? "tambah" : "kurangi", kode: null, dibuat: false, saldoSesudah: a.saldoSistem, masalah: null, peringatan, susulan: a.susulan, setelahTarget: a.setelahTarget };
    if (h.aksi === "kurangi" && -delta > own.reduce((x, u) => x + Math.max(0, u.sisa), 0) + TOL) h.masalah = `selisih −${Math.round(-delta).toLocaleString("id-ID")} lebih besar dari sisa utang yang bisa dikurangi`;
    if (apply && h.aksi !== "sudah-sesuai" && !h.masalah) {
      await db.$transaction(async (tx) => {
        // Hitung ulang di dalam transaksi (data bisa berubah sejak pratinjau)
        const [f] = await analisaSaldoUtang(tx, [row]);
        const d = Math.round(row.sisa - f.saldoSistem);
        if (Math.abs(d) <= TOL) return;
        const n = (await tx.journal.count({ where: { sourceId: { startsWith: `SALDO-UTANG-SINKRON:${row.pihak}:` } } })) + 1;
        const kode = `SALDO-UTANG-SINKRON:${row.pihak}:${n}`;
        const date = new Date();
        const storeId = await defaultStoreId(tx);
        const ownF = row.jenis === "supplier" ? f.utg : f.modal;
        if (d > 0) {
          if (row.jenis === "supplier") {
            const j = await postJournal(tx, { date, storeId, description: `Sinkron saldo utang ${row.pihak} per ${row.tanggal || "target"}: Dr 3-9000 / Cr 2-1100`.slice(0, 150), source: "SALDO_AWAL", sourceId: kode, actor, lines: [{ accountCode: COA.EKUITAS_SALDO_AWAL, debit: d }, { accountCode: COA.UTANG_USAHA, credit: d }] });
            const sup = await tx.supplier.findFirst({ where: { name: { equals: row.pihak, mode: "insensitive" } }, select: { id: true } });
            await tx.payable.create({ data: { number: await nextNumber(tx, "UTG", date), vendor: row.pihak, supplierId: sup?.id ?? null, storeId, date, amount: BigInt(d), note: "Penyesuaian sinkron saldo", journalId: j.id } });
          } else await createLoanRecord({ lender: row.pihak, amount: d, date, note: "Penyesuaian sinkron saldo", paidBefore: 0 }, actor, tx);
        } else {
          let left = -d;
          const liab = row.jenis === "supplier" ? COA.UTANG_USAHA : (await tx.payable.findUnique({ where: { id: ownF[0]?.id ?? "" }, select: { coaAccount: { select: { code: true } } } }))?.coaAccount?.code ?? COA.UTANG_PINJAMAN;
          for (const u of [...ownF].sort((x, y) => x.date.getTime() - y.date.getTime())) {
            if (left <= 0) break;
            const cur = await tx.payable.findUniqueOrThrow({ where: { id: u.id } });
            const take = Math.min(left, Number(cur.amount) - Number(cur.paid));
            if (take > 0) { await tx.payable.update({ where: { id: u.id }, data: { paid: { increment: BigInt(take) } } }); left -= take; }
          }
          if (left > TOL) throw new Error(`${row.pihak}: sisa utang tidak cukup untuk dikurangi (kurang ${Math.round(left)})`);
          await postJournal(tx, { date, storeId, description: `Sinkron saldo ${row.pihak} per ${row.tanggal || "target"}: Dr ${liab} / Cr 3-9000`.slice(0, 150), source: "SALDO_AWAL", sourceId: kode, actor, lines: [{ accountCode: liab, debit: -d }, { accountCode: COA.EKUITAS_SALDO_AWAL, credit: -d }] });
        }
        await tx.auditLog.create({ data: { actorName: actor.name, action: "SALDO_UTANG_SINKRON", entity: "Payable", entityId: row.pihak, data: { kode, delta: d } as unknown as Prisma.InputJsonValue } });
        h.kode = kode;
        h.dibuat = true;
      }, { isolationLevel: "Serializable", timeout: 30000 });
      const [g] = await analisaSaldoUtang(db, [row]);
      h.saldoSesudah = g.saldoSistem;
    } else if (h.aksi !== "sudah-sesuai") h.saldoSesudah = row.sisa;
    out.push(h);
  }
  return out;
}
