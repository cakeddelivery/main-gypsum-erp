"use server";
import { DIJUAL_WHERE } from "@/lib/itemCatalog";
import { createHash } from "node:crypto";
import { revalidatePath } from "next/cache";
import { action, int, optStr, str, FieldError } from "@/lib/action";
import { assertPerm } from "@/lib/auth";
import { friendly } from "@/lib/action";
import { prisma } from "@/lib/db";
import { audit } from "@/lib/audit";
import { createInvoice, InvoiceError } from "@/lib/invoice";
import { claimOrderInvoice, releaseOrderInvoice } from "@/lib/marketplace/invoiceClaim";
import { commitImport, previewImport, undoImport, MarketplaceImportError, type ImportFile, type Preview } from "@/lib/marketplace/import";
import { FormatError, parseMarketplaceFile } from "@/lib/marketplace/parse";
import { linkOrdersToReturns } from "@/lib/marketplace/link";
import { rebuildGl } from "@/lib/marketplace/gl";
import { integrityCheck } from "@/lib/marketplace/integrity";
import { latestMonth } from "@/lib/marketplace/dashboard";
import { finishJob, runningJob, startJob, stepJob } from "@/lib/marketplace/job";
import { BRAND_KEY, detectFiles, type Detected } from "@/lib/marketplace/slots";
import { resolveSkuKeys } from "@/lib/marketplace/sku";
import { dateStr, todayStr } from "@/lib/time";
import { FEE_CATEGORIES, normCol } from "@/lib/marketplace/feeMap";
import { applyActuals, applyProductAffiliate } from "@/lib/marketplace/potongan";
import { WD_REMINDER_KEY } from "@/lib/marketplace/saldo";
import { SYNC_HOUR_KEY, SYNC_START_KEY } from "@/lib/marketplace/sync";
import { SECTORS, loadTargets, saveTargets, targetKey } from "@/lib/marketplace/pengeluaran";

const MAX_FILES = 12;
const MAX_BYTES = 12 * 1024 * 1024;

type SerPreview = { files: (Omit<Preview["files"][number], "periodFrom" | "periodTo"> & { periodFrom: string | null; periodTo: string | null })[]; totals: Preview["totals"] };
export type PreviewResult = { ok: boolean; error?: string; fileErrors?: { fileName: string; error: string }[]; preview?: SerPreview; message?: string };

async function readFiles(fd: FormData): Promise<{ files: ImportFile[]; fileErrors: { fileName: string; error: string }[] }> {
  const raw = fd.getAll("file").filter((f): f is File => f instanceof File && f.size > 0);
  const stores = fd.getAll("storeId").map(String);
  if (!raw.length) throw new MarketplaceImportError("Pilih minimal satu file (Excel .xlsx atau CSV saldo iklan)");
  if (raw.length > MAX_FILES) throw new MarketplaceImportError(`Maksimal ${MAX_FILES} file sekaligus`);
  const files: ImportFile[] = [];
  const fileErrors: { fileName: string; error: string }[] = [];
  for (let i = 0; i < raw.length; i++) {
    const f = raw[i];
    if (f.size > MAX_BYTES) {
      fileErrors.push({ fileName: f.name, error: "File terlalu besar (maks 12 MB). Unduh per bulan dari Seller Center." });
      continue;
    }
    if (!stores[i]) {
      fileErrors.push({ fileName: f.name, error: "Pilih toko untuk file ini" });
      continue;
    }
    try {
      const buf = Buffer.from(await f.arrayBuffer());
      files.push({ fileName: f.name, storeId: stores[i], hash: createHash("sha1").update(buf).digest("hex"), parsed: await parseMarketplaceFile(buf) });
    } catch (e) {
      fileErrors.push({ fileName: f.name, error: e instanceof FormatError ? e.message : "File tidak bisa dibaca. Pastikan ini file Excel asli dari Seller Center." });
    }
  }
  return { files, fileErrors };
}

/** Kenali jenis file + cek slot/toko (belum menyimpan apa pun) */
export async function detectSlotsAction(fd: FormData): Promise<{ ok: boolean; error?: string; items?: Detected[] }> {
  try {
    await assertPerm("sales.manage");
    const raw = fd.getAll("file").filter((f): f is File => f instanceof File && f.size > 0);
    const targets = fd.getAll("target").map(String);
    if (!raw.length) return { ok: false, error: "Pilih file dulu" };
    if (raw.length > MAX_FILES) return { ok: false, error: `Maksimal ${MAX_FILES} file sekaligus` };
    const items: { name: string; buf: Buffer; target?: string }[] = [];
    const pre: Detected[] = [];
    for (let i = 0; i < raw.length; i++) {
      if (raw[i].size > MAX_BYTES) { pre[i] = { fileName: raw[i].name, error: "File terlalu besar (maks 12 MB). Unduh per bulan dari Seller Center." }; continue; }
      items.push({ name: raw[i].name, buf: Buffer.from(await raw[i].arrayBuffer()), target: targets[i] || undefined });
    }
    const det = await detectFiles(items);
    let j = 0;
    return { ok: true, items: raw.map((_, i) => pre[i] ?? det[j++]) };
  } catch (e) {
    return { ok: false, error: friendly(e) };
  }
}

/** Progres impor: mulai → simpan file satu per satu → selesai (dipanggil dari halaman Impor) */
export async function startImportJobAction(total: number, label: string): Promise<{ ok: boolean; id?: string; error?: string }> {
  try {
    const user = await assertPerm("sales.manage");
    const running = await runningJob();
    if (running) return { ok: false, error: `Masih ada impor berjalan oleh ${running.by}. Tunggu sampai selesai.` };
    return { ok: true, id: (await startJob(user, total, label)).id };
  } catch (e) {
    return { ok: false, error: friendly(e) };
  }
}

export async function saveOneFileAction(fd: FormData): Promise<{ ok: boolean; error?: string; skipped?: string; baru?: number; diperbarui?: number; dilewati?: number; importId?: string }> {
  const jobId = str(fd, "jobId");
  try {
    const user = await assertPerm("sales.manage");
    const { files, fileErrors } = await readFiles(fd);
    if (fileErrors.length || files.length !== 1) return { ok: false, error: fileErrors[0]?.error ?? "File tidak bisa dibaca" };
    const dup = files[0].hash ? await prisma.marketplaceImport.findFirst({ where: { undoneAt: null, stats: { path: ["fileHash"], equals: files[0].hash } }, select: { fileName: true } }) : null;
    if (dup) {
      if (jobId) await stepJob(jobId, Number(str(fd, "done")) || 0, `${files[0].fileName} (sudah diunggah)`);
      return { ok: true, skipped: `Sudah diunggah sebelumnya (“${dup.fileName}”)`, baru: 0, diperbarui: 0, dilewati: 0 };
    }
    const [r] = await commitImport(user, files, { finalize: false }); // tautan retur & buku bayangan dihitung sekali di akhir batch
    if (jobId) await stepJob(jobId, Number(str(fd, "done")) || 0, `${files[0].fileName} ✓`);
    return { ok: true, baru: r.baru, diperbarui: r.diperbarui, dilewati: r.dilewati, importId: r.importId };
  } catch (e) {
    return { ok: false, error: e instanceof MarketplaceImportError ? e.message : friendly(e) };
  }
}

/** Pratinjau SATU file (tidak menulis apa pun). Dipanggil per file agar jumlah/ukuran total tidak dibatasi body limit. */
export async function previewOneFileAction(fd: FormData): Promise<{ ok: boolean; error?: string; file?: SerPreview["files"][number] }> {
  try {
    await assertPerm("sales.manage");
    const { files, fileErrors } = await readFiles(fd);
    if (fileErrors.length || files.length !== 1) return { ok: false, error: fileErrors[0]?.error ?? "File tidak bisa dibaca" };
    const p = await previewImport(files, { ordersInBatch: str(fd, "ordersInBatch") === "1" });
    return { ok: true, file: ser(p).files[0] };
  } catch (e) {
    return { ok: false, error: e instanceof MarketplaceImportError ? e.message : friendly(e) };
  }
}

/** Tutup proses impor + hitung ulang cek integritas bulan terbaru (hasilnya ditampilkan di ringkasan akhir) */
export async function finishImportJobAction(id: string, ok: boolean, message: string): Promise<{ ok: boolean; failed?: number; total?: number; month?: string }> {
  try {
    await assertPerm("sales.manage");
    let res: { failed?: number; total?: number; month?: string } = {};
    if (ok) {
      try {
        const month = await latestMonth();
        const c = await integrityCheck({ month });
        res = { failed: c.failed, total: c.total, month };
      } catch {
        /* cek integritas gagal dihitung: impor tetap sah */
      }
    }
    await linkOrdersToReturns().catch(() => {});
    await rebuildGl().catch(() => {}); // buku bayangan (simulasi) sekali per batch
    await finishJob(id, ok, message);
    revalidatePath("/penjualan", "layout");
    return { ok: true, ...res };
  } catch {
    return { ok: true }; // banner basi hilang sendiri setelah 15 menit
  }
}

export async function importRunningAction(): Promise<{ running: Awaited<ReturnType<typeof runningJob>> extends infer T ? (T extends null ? null : { by: string; total: number; done: number; label: string | null }) : never }> {
  await assertPerm("sales.view");
  const r = await runningJob();
  return { running: r ? { by: r.by, total: r.total, done: r.done, label: r.label } : null };
}

/** Saldo menurut Seller Center pada tanggal tertentu (titik acuan saldo; TikTok tidak punya saldo berjalan di file) */
export const saveWalletCheckAction = action(
  "sales.manage",
  async (fd, user) => {
    const storeId = str(fd, "storeId"), channel = str(fd, "channel"), asOf = str(fd, "asOf") || todayStr();
    const time = /^\d{2}:\d{2}$/.test(str(fd, "time")) ? str(fd, "time") : null; // jam WIB saat saldo dibaca
    if (!["SHP", "TTS"].includes(channel)) throw new FieldError("channel", "Kanal tidak dikenal");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(asOf) || asOf > todayStr()) throw new FieldError("asOf", "Tanggal tidak boleh di masa depan");
    const amount = int(fd, "amount");
    await prisma.store.findUniqueOrThrow({ where: { id: storeId } });
    const asOfAt = new Date(time ? `${asOf}T${time}:00+07:00` : asOf === todayStr() ? Date.now() : `${asOf}T23:59:59+07:00`);
    if (asOfAt.getTime() > Date.now() + 60000) throw new FieldError("time", "Waktu tidak boleh di masa depan");
    await prisma.marketplaceWalletCheck.create({ data: { storeId, channel, asOf: new Date(`${asOf}T00:00:00Z`), asOfAt, amount: BigInt(amount), note: optStr(fd, "note"), createdBy: user.name } });
    await audit(user, "MARKETPLACE_SALDO_ACUAN", "MarketplaceWalletCheck", `${storeId}|${channel}`, { asOf, amount });
    return `Saldo menurut Seller Center per ${asOf} tersimpan: Rp ${amount.toLocaleString("id-ID")}`;
  },
  ["/penjualan"],
);

/** Merek di nama produk → toko (dipakai mengenali toko file Order/TikTok tanpa username). Satu baris per toko, dipisah koma. */
export const saveBrandMapAction = action(
  "sales.manage",
  async (fd, user) => {
    const stores = await prisma.store.findMany({ where: { active: true, code: { in: ["MG", "DL"] } }, select: { id: true } });
    const map: Record<string, string[]> = {};
    for (const s of stores) {
      const names = str(fd, `brand:${s.id}`).split(",").map((x) => x.trim()).filter(Boolean).slice(0, 6);
      if (names.length) map[s.id] = names;
    }
    await prisma.setting.upsert({ where: { key: BRAND_KEY }, create: { key: BRAND_KEY, value: JSON.stringify(map) }, update: { value: JSON.stringify(map) } });
    await audit(user, "MARKETPLACE_MEREK_TOKO", "Setting", BRAND_KEY, map);
    return "Pemetaan merek → toko tersimpan";
  },
  ["/penjualan"],
);

/** Tandai jenis file yang aksesnya belum tersedia (sel jadi "menunggu akses", pengingat jenis itu dijeda sampai tanggal tinjau) */
export const saveAccessGapAction = action(
  "sales.manage",
  async (fd, user) => {
    const storeId = str(fd, "storeId"), channel = str(fd, "channel"), kind = str(fd, "kind"), reviewAt = str(fd, "reviewAt");
    if (!["SHP", "TTS"].includes(channel) || !["ORDER", "INCOME", "BALANCE", "ADSBILL"].includes(kind)) throw new FieldError("kind", "Jenis file tidak dikenal");
    if (channel === "TTS" && (kind === "BALANCE" || kind === "ADSBILL")) throw new FieldError("kind", "TikTok hanya punya file Pesanan dan Penghasilan");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(reviewAt) || reviewAt <= todayStr()) throw new FieldError("reviewAt", "Tanggal tinjau ulang harus setelah hari ini");
    const note = optStr(fd, "note");
    await prisma.marketplaceAccessGap.upsert({ where: { storeId_channel_kind: { storeId, channel, kind } }, create: { storeId, channel, kind, note, reviewAt: new Date(`${reviewAt}T00:00:00Z`), createdBy: user.name }, update: { note, reviewAt: new Date(`${reviewAt}T00:00:00Z`), createdBy: user.name } });
    await audit(user, "MARKETPLACE_AKSES_BELUM", "MarketplaceAccessGap", `${storeId}|${channel}|${kind}`, { reviewAt, note });
    return "Ditandai: akses belum tersedia (pengingat jenis ini dijeda sampai tanggal tinjau)";
  },
  ["/penjualan"],
);

export const clearAccessGapAction = action(
  "sales.manage",
  async (fd, user) => {
    const storeId = str(fd, "storeId"), channel = str(fd, "channel"), kind = str(fd, "kind");
    await prisma.marketplaceAccessGap.deleteMany({ where: { storeId, channel, kind } });
    await audit(user, "MARKETPLACE_AKSES_TERSEDIA", "MarketplaceAccessGap", `${storeId}|${channel}|${kind}`, {});
    return "Akses ditandai sudah tersedia; jenis file ini ditagih lagi";
  },
  ["/penjualan"],
);

const ser = (p: Preview): SerPreview => ({ totals: p.totals, files: p.files.map((f) => ({ ...f, periodFrom: f.periodFrom ? dateStr(f.periodFrom) : null, periodTo: f.periodTo ? dateStr(f.periodTo) : null })) });

/** Tahap 1: baca & tampilkan pratinjau. TIDAK menulis apa pun ke database. */
export async function previewMarketplaceAction(fd: FormData): Promise<PreviewResult> {
  try {
    await assertPerm("sales.manage");
    const { files, fileErrors } = await readFiles(fd);
    if (!files.length) return { ok: false, error: fileErrors[0]?.error ?? "Tidak ada file yang bisa dibaca", fileErrors };
    return { ok: true, fileErrors, preview: ser(await previewImport(files)) };
  } catch (e) {
    return { ok: false, error: friendly(e) };
  }
}

/** Tahap 2: simpan (satu batch per file). File dibaca ulang di server, jadi pratinjau tidak bisa dipalsukan. */
export async function saveMarketplaceAction(fd: FormData): Promise<PreviewResult> {
  try {
    const user = await assertPerm("sales.manage");
    const { files, fileErrors } = await readFiles(fd);
    if (fileErrors.length || !files.length) return { ok: false, error: fileErrors[0]?.error ?? "Tidak ada file yang bisa disimpan", fileErrors };
    const res = await commitImport(user, files);
    await rebuildGl().catch(() => {}); // buku bayangan (simulasi) ikut segar; gagal tidak menggagalkan impor
    revalidatePath("/penjualan", "layout");
    const baru = res.reduce((a, r) => a + r.baru, 0), upd = res.reduce((a, r) => a + r.diperbarui, 0), skip = res.reduce((a, r) => a + r.dilewati, 0);
    return { ok: true, message: `Impor tersimpan: ${baru} baru, ${upd} diperbarui, ${skip} dilewati (sama persis)` };
  } catch (e) {
    return { ok: false, error: e instanceof MarketplaceImportError ? e.message : friendly(e) };
  }
}

export const undoImportAction = action(
  "sales.manage",
  async (fd, user) => {
    await undoImport(user, str(fd, "id"));
    return "Batch impor dibatalkan";
  },
  ["/penjualan"],
);

/** Petakan SKU marketplace: ke produk ERP, atau tandai sebagai Extra Packing (bukan produk jadi) */
export const mapSkuAction = action(
  "sales.manage",
  async (fd, user) => {
    const key = str(fd, "key");
    if (!key.includes("|")) throw new InvoiceError("Kunci SKU tidak valid");
    const kind = str(fd, "kind");
    if (kind === "EXTRA_PACKING") {
      const variant = str(fd, "variant").slice(0, 60) || null;
      await prisma.marketplaceSkuClass.upsert({ where: { key }, create: { key, kind, variant, updatedBy: user.name }, update: { kind, variant, updatedBy: user.name } });
      await prisma.marketplaceSkuMap.deleteMany({ where: { key } });
      await audit(user, "MARKETPLACE_SKU_EXTRA", "MarketplaceSkuClass", key, { variant });
      return "Ditandai sebagai Extra Packing";
    }
    const itemId = str(fd, "itemId");
    const item = await prisma.item.findFirst({ where: { id: itemId, ...DIJUAL_WHERE }, select: { type: true } });
    if (!item) throw new InvoiceError("Pilih produk jadi ERP");
    await prisma.marketplaceSkuClass.deleteMany({ where: { key } });
    await prisma.marketplaceSkuMap.upsert({ where: { key }, create: { key, itemId, updatedBy: user.name }, update: { itemId, updatedBy: user.name } });
    await audit(user, "MARKETPLACE_SKU_PETA", "MarketplaceSkuMap", key, { itemId });
    return "Pemetaan tersimpan";
  },
  ["/penjualan", "/retur"],
);

export const toggleComplaintAction = action(
  "sales.manage",
  async (fd, user) => {
    const id = str(fd, "id");
    const o = await prisma.marketplaceOrder.findUniqueOrThrow({ where: { id }, select: { complaint: true } });
    const next = !o.complaint;
    await prisma.marketplaceOrder.update({ where: { id }, data: { complaint: next, complaintNote: next ? str(fd, "note").slice(0, 200) || null : null } });
    await audit(user, next ? "MARKETPLACE_KOMPLAIN" : "MARKETPLACE_KOMPLAIN_CABUT", "MarketplaceOrder", id);
    return next ? "Ditandai komplain" : "Tanda komplain dicabut";
  },
  ["/penjualan"],
);

/** Terbitkan invoice resmi dari pesanan (nomor INV/{toko}/{kanal}/{YYMM}/{urut}); hanya satu per pesanan */
export const invoiceFromOrderAction = action(
  "sales.manage",
  async (fd, user) => {
    const id = str(fd, "id");
    const o = await prisma.marketplaceOrder.findUniqueOrThrow({ where: { id }, include: { lines: { orderBy: { sortOrder: "asc" } } } });
    if (o.invoiceId) throw new InvoiceError("Pesanan ini sudah punya invoice");
    if (o.status === "BATAL") throw new InvoiceError("Pesanan batal tidak diinvoice");
    const res = await resolveSkuKeys(o.lines.map((l) => l.skuKey));
    const lines: { itemId: string; qty: number; price: number }[] = [];
    let extra = 0;
    for (const l of o.lines) {
      const r = res.get(l.skuKey);
      if (!r) throw new InvoiceError(`SKU ${l.sku ?? "-"} belum dipetakan ke produk. Petakan dulu di Pemetaan SKU.`);
      if (r.kind === "EXTRA_PACKING") extra += Number(l.amount);
      else lines.push({ itemId: r.itemId, qty: l.qty, price: Number(l.unitPrice) });
    }
    if (!lines.length) throw new InvoiceError("Pesanan ini hanya berisi Extra Packing; tidak ada produk untuk diinvoice");
    await claimOrderInvoice(id); // klik ganda / dua tab: hanya satu yang boleh menerbitkan
    let inv;
    try {
      inv = await createInvoice(user, {
        storeId: o.storeId, channel: o.channel, date: dateStr(o.orderedAt ?? new Date()), customerName: `Pembeli ${o.channel === "SHP" ? "Shopee" : "TikTok"} ${o.orderNo}`, lines,
        shipping: Number(o.shippingPaid), paid: Number.MAX_SAFE_INTEGER, note: `Pesanan marketplace ${o.orderNo}${extra ? ` · Extra Packing Rp ${extra.toLocaleString("id-ID")} tidak dimasukkan` : ""}`,
      });
    } catch (e) {
      await releaseOrderInvoice(id);
      throw e;
    }
    await prisma.marketplaceOrder.update({ where: { id }, data: { invoiceId: inv.id } });
    return `Invoice ${inv.number} terbit`;
  },
  ["/penjualan"],
);

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const period = (fd: FormData) => {
  const from = str(fd, "from"), to = str(fd, "to"), channel = str(fd, "channel");
  if (!DATE.test(from) || !DATE.test(to) || (channel !== "SHP" && channel !== "TTS")) throw new InvoiceError("Periode atau kanal tidak valid");
  return { from, to, channel, storeId: str(fd, "storeId") || undefined };
};

/** Pemetaan nama kolom biaya → kategori potongan */
export const mapFeeAction = action(
  "sales.manage",
  async (fd, user) => {
    const platform = str(fd, "platform");
    const column = normCol(str(fd, "column"));
    const category = str(fd, "category");
    if ((platform !== "SHOPEE" && platform !== "TIKTOK") || !column || !(category in FEE_CATEGORIES)) throw new InvoiceError("Pilih kategori potongan");
    await prisma.marketplaceFeeMap.upsert({ where: { platform_column: { platform, column } }, create: { platform, column, category, updatedBy: user.name }, update: { category, updatedBy: user.name } });
    await audit(user, "MARKETPLACE_BIAYA_PETA", "MarketplaceFeeMap", `${platform}|${column}`, { category });
    return "Pemetaan biaya tersimpan";
  },
  ["/penjualan"],
);

/** "Pakai angka aktual": hanya mengubah PENGATURAN biaya marketplace (Produk › Biaya), bukan transaksi */
export const applyActualFeesAction = action(
  "sales.manage",
  async (fd, user) => {
    await applyActuals(user, period(fd));
    return "Angka aktual dipakai di pengaturan biaya marketplace";
  },
  ["/penjualan", "/produk"],
);

export const applyAffiliateAction = action(
  "sales.manage",
  async (fd, user) => {
    const n = await applyProductAffiliate(user, period(fd));
    return `${n} produk diperbarui (% affiliate aktual)`;
  },
  ["/penjualan", "/produk"],
);

export const saveWdHourAction = action(
  "sales.manage",
  async (fd) => {
    const h = Number(str(fd, "hour"));
    if (!Number.isInteger(h) || h < 0 || h > 23) throw new InvoiceError("Jam 0–23");
    await prisma.setting.upsert({ where: { key: WD_REMINDER_KEY }, create: { key: WD_REMINDER_KEY, value: String(h) }, update: { value: String(h) } });
    return `Pengingat withdraw tiap hari pukul ${String(h).padStart(2, "0")}.00`;
  },
  ["/penjualan"],
);

/** Atur mulai tanggal data marketplace wajib diperbarui tiap hari + jam pengingat (kosongkan tanggal = nonaktif) */
export const saveSyncAction = action(
  "sales.manage",
  async (fd, user) => {
    const start = str(fd, "start");
    const hour = Number(str(fd, "hour") || 10);
    if (start && !DATE.test(start)) throw new InvoiceError("Tanggal tidak valid");
    if (!Number.isInteger(hour) || hour < 0 || hour > 21) throw new InvoiceError("Jam pengingat 0–21");
    if (start) await prisma.setting.upsert({ where: { key: SYNC_START_KEY }, create: { key: SYNC_START_KEY, value: start }, update: { value: start } });
    else await prisma.setting.deleteMany({ where: { key: SYNC_START_KEY } });
    await prisma.setting.upsert({ where: { key: SYNC_HOUR_KEY }, create: { key: SYNC_HOUR_KEY, value: String(hour) }, update: { value: String(hour) } });
    await audit(user, "MARKETPLACE_SYNC_ATUR", "Setting", SYNC_START_KEY, { start: start || null, hour });
    return start ? `Data marketplace wajib diperbarui tiap hari mulai ${start} (pengingat pukul ${String(hour).padStart(2, "0")}.00)` : "Tuntutan pembaruan harian dimatikan";
  },
  ["/penjualan"],
);

/** Target % biaya per sektor (kosong = pakai bawaan dari pengaturan Produk › Biaya atau rata-rata 3 bulan + 20%) */
export const saveCostTargetsAction = action(
  "sales.manage",
  async (fd, user) => {
    const channel = str(fd, "channel");
    if (channel !== "SHP" && channel !== "TTS") throw new InvoiceError("Kanal tidak valid");
    const cur = await loadTargets();
    for (const s of SECTORS) {
      const raw = str(fd, `t:${s.key}`).replace(",", ".");
      const k = targetKey(channel, s.key);
      if (raw === "") delete cur[k];
      else {
        const v = Number(raw);
        if (!Number.isFinite(v) || v < 0 || v > 100) throw new InvoiceError(`Target ${s.label}: isi angka 0–100`);
        cur[k] = v;
      }
    }
    await saveTargets(user, cur);
    return "Target biaya tersimpan";
  },
  ["/penjualan"],
);
