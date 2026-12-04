import { Prisma } from "@prisma/client";
import { prisma } from "./db";
import { RESULT_KEY } from "./shiftResultCount";
import { dateOnly, fmtDay, todayStr } from "./time";
import { locationSettings, qtyAt, recordMovement } from "./stock";
import { needsOrder, shiftEndAt, type StockCountRow } from "./shiftReport";
import { pendingReceipts, receiptsUntil } from "./shiftReceipt";
import { modeSederhana } from "./modeSederhana";

type Actor = { id: string; name: string };

export type StockApplyResult = { adjusted: number; skipped?: string };

/**
 * Stock opname dari laporan shift: stok sistem bahan baku (lokasi gudang bahan) disesuaikan ke hasil hitung fisik.
 * - Dihitung dan dicatat PER JAM SELESAI SHIFT (tanggal laporan + jam selesai), bukan saat tombol Kirim ditekan.
 *   Pembelian/mutasi sesudah shift tidak ikut "terhapus" walaupun laporan dikirim terlambat.
 * - Hanya stok di gudang bahan yang dibandingkan (bahan yang sedang di titik borongan/driver tidak ikut).
 * - Bila sudah ada laporan LEBIH BARU untuk divisi yang sama yang stoknya sudah diterapkan, laporan ini tidak mengubah stok
 *   (hitungan baru lebih benar; hitungan lama tidak boleh menimpanya).
 * - Revisi laporan yang sudah diterapkan hanya menerapkan selisih hitungan baru vs hitungan yang dulu diterapkan.
 * Stok berkurang = pemakaian bahan → akun HPP "Pemakaian Bahan Baku"; revisi ikut akun itu. Stok bertambah di hitungan
 * pertama tetap selisih persediaan.
 * Barang masuk (ShiftReceipt) yang belum ditautkan ke Pembelian dianggap sudah ada di stok sistem, jadi tidak terhitung
 * pemakaian dan tidak dobel saat Pembelian dicatat. Barang masuk yang ditambahkan sesudah laporan dikirim ikut diperhitungkan
 * di revisi (daftar barang masuk yang sudah dihitung disimpan di snapshot `rcpt`).
 */
export async function applyShiftStockCount(reportId: string, actor: Actor, now: Date = new Date()): Promise<StockApplyResult> {
  // Mode sederhana: hitungan stok akhir hanya tersimpan di laporan (dasar Stok Gudang sederhana), tidak menyesuaikan stok / jurnal
  if (await modeSederhana()) return { adjusted: 0, skipped: "mode sederhana" };
  const report = await prisma.shiftReport.findUniqueOrThrow({ where: { id: reportId }, include: { shift: true } });
  const rows = (report.stockCount as StockCountRow[] | null) ?? [];
  const { raw } = await locationSettings(prisma);
  if (!raw) return { adjusted: 0, skipped: "Lokasi gudang bahan baku belum diatur" };
  const prev = report.stockApplied ? (report.stockAppliedCount as StockCountRow[] | null) : null;
  // Laporan lama yang sudah diterapkan tanpa catatan hitungan: jangan timpa stok terkini
  if (report.stockApplied && !prev) return { adjusted: 0 };
  const newer = await prisma.shiftReport.findFirst({
    where: {
      id: { not: report.id },
      divisionId: report.divisionId,
      stockApplied: true,
      OR: [{ date: { gt: report.date } }, { date: report.date, shift: { code: { gt: report.shift.code } } }],
    },
    include: { shift: true },
    orderBy: [{ date: "desc" }],
  });
  if (newer) return { adjusted: 0, skipped: `Stok tidak diubah: sudah ada laporan lebih baru (${fmtDay(newer.date)} · ${newer.shift.name})` };

  const at = shiftEndAt(report.date, report.shift, now);
  let n = 0;
  await prisma.$transaction(async (tx) => {
    // Kunci laporan lalu baca ulang hitungan yang sudah diterapkan: dua kali Kirim bersamaan tidak boleh
    // memotong stok dua kali (permintaan kedua melihat hitungan pertama dan hanya menerapkan selisihnya, yaitu 0)
    await tx.$queryRaw`SELECT id FROM "ShiftReport" WHERE id = ${report.id} FOR UPDATE`;
    const fresh = await tx.shiftReport.findUniqueOrThrow({ where: { id: report.id }, select: { stockApplied: true, stockAppliedCount: true } });
    if (fresh.stockApplied && !fresh.stockAppliedCount) return;
    const prev = fresh.stockApplied ? (fresh.stockAppliedCount as StockCountRow[] | null) : null;
    const applied = new Map((prev ?? []).map((p) => [p.itemId, p]));
    const counted = rows.filter((r) => r.qty != null).map((r) => r.itemId);
    const pending = await pendingReceipts(tx, counted, at);
    const allReceipts = await receiptsUntil(tx, counted, at);
    const rcpt = new Map<string, string[]>();
    for (const row of rows) {
      if (row.qty == null) continue;
      const before = applied.get(row.itemId);
      let base: number;
      if (before?.qty != null) {
        // Revisi: hanya selisih hitungan + barang masuk yang dicatat sesudah hitungan lama diterapkan
        const known = new Set(before.rcpt ?? []);
        const extra = allReceipts.filter((x) => x.itemId === row.itemId && !known.has(x.id));
        base = before.qty + extra.reduce((a, x) => a + Number(x.qty), 0);
        rcpt.set(row.itemId, [...known, ...extra.map((x) => x.id)]);
      } else {
        const p = pending.filter((x) => x.itemId === row.itemId).reduce((a, x) => a + Number(x.qty), 0);
        base = (await qtyAt(tx, row.itemId, raw, at)) + p;
        rcpt.set(row.itemId, allReceipts.filter((x) => x.itemId === row.itemId).map((x) => x.id));
      }
      const diff = Math.round((row.qty - base) * 1000) / 1000;
      if (diff === 0) continue;
      await recordMovement(
        tx,
        {
          type: "PENYESUAIAN",
          itemId: row.itemId,
          qty: Math.abs(diff),
          fromLocationId: raw,
          increase: diff > 0,
          usage: diff < 0 || before?.qty != null,
          allowNegative: true,
          ref: `LAP:${report.id}`,
          note: before?.qty != null ? "Revisi stock opname laporan shift" : "Stock opname laporan shift",
          date: at,
        },
        actor,
      );
      n++;
    }
    const snapshot = [
      ...(prev ?? []).filter((p) => !rows.some((r) => r.itemId === p.itemId && r.qty != null)),
      ...rows.filter((r) => r.qty != null).map((r) => ({ ...r, rcpt: rcpt.get(r.itemId) ?? [] })),
    ];
    await tx.shiftReport.update({ where: { id: report.id }, data: { stockApplied: true, stockAppliedCount: snapshot as unknown as Prisma.InputJsonValue } });
  }, { timeout: 30000 });
  return { adjusted: n };
}

/** Laporan shift tanggal `date` yang belum terkirim: hanya shift yang ada karyawannya (lihat lib/reportExpected) */
export async function unsentReportCount(date: string, divisionId?: string | null): Promise<number> {
  const { expectedSlots } = await import("./reportExpected");
  return (await expectedSlots(date, divisionId)).filter((x) => !x.sent).length;
}

export type OrderRow = { itemId: string; name: string; unit: string; limit: number; qty: number; reportId: string; date: Date; shift: string; url?: string | null; /** Sudah ada permintaan stok terbuka (Diajukan/Disetujui) */ requested?: boolean; /** ORDER = bahan baku (perlu diorder); PRODUKSI = setengah jadi / jadi (perlu diproduksi) */ kind?: "ORDER" | "PRODUKSI" };

/** Label per jenis barang: bahan baku diorder, setengah jadi / jadi diproduksi */
export const orderVerb = (kind?: "ORDER" | "PRODUKSI") => (kind === "PRODUKSI" ? "perlu diproduksi" : "perlu diorder");

/** Bahan baku per divisi yang perlu diorder: hitungan stok akhir shift terakhir tiap bahan ≤ limit */
export async function materialOrderList(divisionId?: string | null) {
  const divisions = await prisma.division.findMany({
    where: { active: true, items: { some: { active: true } }, ...(divisionId ? { id: divisionId } : {}) },
    orderBy: { code: "asc" },
    include: { items: { where: { active: true }, orderBy: [{ sortOrder: "asc" }, { name: "asc" }] } },
  });
  // Laporan terbaru dulu: hitungan pertama yang ditemukan per bahan = hitungan terakhir
  const reports = await prisma.shiftReport.findMany({
    where: { divisionId: { in: divisions.map((d) => d.id) } },
    orderBy: [{ date: "desc" }, { shift: { code: "desc" } }, { createdAt: "desc" }],
    take: 200,
    select: { id: true, date: true, stockCount: true, work: true, shift: { select: { name: true } } },
  });
  const last = new Map<string, { qty: number; reportId: string; date: Date; shift: string }>();
  for (const r of reports) {
    for (const s of r.stockCount as StockCountRow[]) if (s.qty != null && !last.has(s.itemId)) last.set(s.itemId, { qty: s.qty, reportId: r.id, date: r.date, shift: r.shift.name });
    // Setengah jadi / jadi: hitungan stok akhir hasil (work._hasil = { [idBarang]: n }); hitungan lama per karakter dilewati
    const hasil = (r.work as Record<string, unknown> | null)?.[RESULT_KEY];
    if (hasil && typeof hasil === "object" && !Array.isArray(hasil)) for (const [id, n] of Object.entries(hasil as Record<string, unknown>)) if (typeof n === "number" && Number.isFinite(n) && !last.has(id)) last.set(id, { qty: n, reportId: r.id, date: r.date, shift: r.shift.name });
  }
  // Bahan yang permintaan stoknya masih terbuka tetap tampil di daftar order, ditandai "sudah diminta"
  const open = new Set((await prisma.stockRequest.findMany({ where: { status: { in: ["DIAJUKAN", "DISETUJUI"] }, itemId: { in: divisions.flatMap((d) => d.items.map((i) => i.id)) } }, select: { itemId: true } })).map((x) => x.itemId));
  return divisions.map((d) => {
    const rows = d.items.map((i) => ({ item: i, limit: Number(i.minStock), count: last.get(i.id) }));
    const order: OrderRow[] = rows
      .filter((r) => r.count && needsOrder({ qty: r.count.qty, limit: r.limit }))
      .map((r) => ({ itemId: r.item.id, name: r.item.name, unit: r.item.unit, limit: r.limit, url: r.item.type === "BAHAN_BAKU" && r.item.buyMode === "ONLINE" ? r.item.productUrl : null, requested: open.has(r.item.id), kind: (r.item.type === "BAHAN_BAKU" ? "ORDER" : "PRODUKSI") as "ORDER" | "PRODUKSI", ...r.count! }));
    return { division: d, order, uncounted: rows.filter((r) => !r.count).map((r) => r.item) };
  });
}

/**
 * Setengah jadi / barang jadi divisi yang stok akhirnya (hitungan laporan ini) ≤ batas minimum (Item.minStock > 0): "perlu diproduksi".
 * Hanya daftar & notifikasi, TIDAK membuat permintaan stok (itu khusus bahan baku yang dibeli).
 */
export async function lowProduction(reportId: string) {
  const r = await prisma.shiftReport.findUniqueOrThrow({ where: { id: reportId }, select: { divisionId: true, work: true } });
  const raw = (r.work as Record<string, unknown> | null)?.[RESULT_KEY];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
  const counts = raw as Record<string, unknown>;
  const items = await prisma.item.findMany({ where: { divisionId: r.divisionId, active: true, type: { in: ["BARANG_DALAM_PROSES", "BARANG_JADI"] } }, select: { id: true, name: true, unit: true, minStock: true } });
  return items.flatMap((i) => {
    const qty = counts[i.id];
    return typeof qty === "number" && needsOrder({ qty, limit: Number(i.minStock) }) ? [{ itemId: i.id, name: i.name, unit: i.unit, qty, limit: Number(i.minStock) }] : [];
  });
}

/** Teks pengingat order bahan baku (null bila tidak ada yang perlu diorder) */
export function materialOrderText(groups: { division: { name: string }; order: OrderRow[] }[], esc: (s: string) => string): string | null {
  const g = groups.filter((x) => x.order.length);
  if (!g.length) return null;
  const fmt = (v: number) => v.toLocaleString("id-ID");
  const total = g.reduce((a, x) => a + x.order.filter((o) => o.kind !== "PRODUKSI").length, 0);
  const prod = g.reduce((a, x) => a + x.order.filter((o) => o.kind === "PRODUKSI").length, 0);
  return [
    ...(total ? [`<b>⚠️ Order bahan baku (${total})</b>`, "Stok akhir shift terakhir ≤ limit:"] : []),
    ...(prod ? [`<b>🏭 Perlu diproduksi (${prod})</b> — setengah jadi / barang jadi ≤ limit`] : []),
    ...g.flatMap((x) => [``, `<b>${esc(x.division.name)}</b>`, ...x.order.map((o) => `• ${esc(o.name)}${o.kind === "PRODUKSI" ? " (produksi)" : ""}: stok ${fmt(o.qty)} · limit ${fmt(o.limit)} ${esc(o.unit)}${o.requested ? " (sudah diminta)" : ""}${o.url ? `\n  🛒 <a href="${esc(o.url)}">Order online</a>` : ""}`)]),
  ].join("\n");
}

/** Pengingat order bahan baku 19.00 WIB ke Owner & Admin yang tertaut Telegram (hanya bila ada) */
export async function sendMaterialOrderReminder(now: Date = new Date()) {
  const { esc, sendTelegram, telegramConfigured } = await import("./telegram");
  const text = materialOrderText(await materialOrderList(), esc);
  if (!text) return { sent: 0, skipped: "tidak ada bahan yang perlu diorder" };
  const recipients = await prisma.telegramIdentity.findMany({ where: { active: true, chatId: { not: null }, user: { active: true, role: { in: ["OWNER", "ADMIN"] } } } });
  if (!telegramConfigured() || !recipients.length) {
    await prisma.notificationLog.create({ data: { channel: "TELEGRAM", type: "ORDER_BAHAN", target: todayStr(now), status: "GAGAL", payload: text.slice(0, 2000), error: !telegramConfigured() ? "TELEGRAM_BOT_TOKEN belum diatur" : "Owner/Admin belum tertaut Telegram" } });
    return { sent: 0, failed: recipients.length };
  }
  let sent = 0;
  for (const r of recipients) if ((await sendTelegram(r.chatId!, text, { type: "ORDER_BAHAN" })).ok) sent++;
  return { sent, failed: recipients.length - sent };
}

/**
 * Pakai batas order (minStock) TERKINI untuk baris hitungan stok laporan: limit yang tersimpan di laporan
 * hanyalah salinan saat disimpan, padahal batas bisa diubah belakangan (stok = limit tetap ikut order).
 */
export async function withCurrentLimits<T extends { itemId: string; limit: number }>(rows: T[]): Promise<T[]> {
  if (!rows.length) return rows;
  const items = await prisma.item.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.itemId))] } }, select: { id: true, minStock: true } });
  const lim = new Map(items.map((i) => [i.id, Number(i.minStock)]));
  return rows.map((r) => (lim.has(r.itemId) ? { ...r, limit: lim.get(r.itemId)! } : r));
}
