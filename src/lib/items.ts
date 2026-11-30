import { Prisma, type ItemType } from "@prisma/client";
import { prisma } from "./db";
import { autoCode, nextSequence } from "./codes";
import { COA, postJournal } from "./accounting";
import { audit } from "./audit";
import { lockKey } from "./actionToken";
import { INVENTORY_COA, StockError, locationSettings, recordMovement } from "./stock";
import { ikutiPerubahanTipe } from "./itemTypeChange";
import { categoryPrefixOf, itemCategories } from "./itemCategories";

export * from "./itemCatalog";

type Tx = Prisma.TransactionClient;
type Actor = { id: string; name: string };

/** Link produk: hanya http(s); "tokopedia.com/…" otomatis diberi https:// */
export function normalizeUrl(u?: string | null): string | null {
  const t = u?.trim();
  if (!t) return null;
  const withProto = /^https?:\/\//i.test(t) ? t : `https://${t}`;
  try {
    const url = new URL(withProto);
    return url.protocol === "https:" || url.protocol === "http:" ? url.toString() : null;
  } catch {
    return null;
  }
}

/** Kode item berikutnya per awalan, mis. BU-001; melewati kode yang sudah dipakai manual */
export async function nextItemSku(tx: Tx, prefix: string) {
  return nextSequence(tx, prefix, async (sku) => !!(await tx.item.findUnique({ where: { sku } })), { key: `SKU-${prefix}` });
}

export type ItemInput = {
  id?: string | null;
  sku?: string | null;
  name: string;
  type: ItemType;
  category?: string | null;
  unit: string;
  hppUnit?: string | null;
  hppFactor: number;
  minStock: number;
  supplierId?: string | null;
  /** Supplier baru yang diketik langsung di form (dibuat bila supplierId kosong) */
  newSupplierName?: string | null;
  divisionId?: string | null;
  /** OFFLINE / ONLINE (+ link produk); tidak diubah bila tidak dikirim */
  buyMode?: "OFFLINE" | "ONLINE";
  productUrl?: string | null;
  /** Jumlah order biasa (satuan beli) untuk permintaan stok otomatis */
  orderQty?: number;
  /** Item lama: harga pembelian & quantity diisi manual (hanya Owner; dicek di pemanggil) */
  manualCost?: { price: number; qty: number } | null;
  note?: string | null;
  active?: boolean;
  /** Item baru: harga beli per satuan beli & stok awal (dalam satuan beli) */
  price?: number;
  /** Item baru: harga pembelian total & quantity-nya (price = buyPrice ÷ buyQty); menggantikan `price` bila diisi */
  buyPrice?: number;
  buyQty?: number;
  openingQty?: number;
};

/**
 * Simpan master item. Item baru tanpa kode mendapat kode otomatis per kategori.
 * Stok awal masuk ke lokasi sesuai jenisnya; nilainya dibukukan Dr Persediaan / Cr Ekuitas Saldo Awal.
 */
export async function saveItemRecord(input: ItemInput, actor: Actor) {
  const name = input.name.trim();
  if (name.length < 2) throw new StockError("Nama minimal 2 huruf");
  if (!(input.hppFactor > 0)) throw new StockError("Isi per satuan beli harus lebih dari 0");
  if (input.category) {
    const cats = await itemCategories(prisma, { includeInactive: true });
    if (!cats[input.type].some((c) => c.name === input.category)) throw new StockError("Kategori tidak sesuai jenis item");
  }
  const buyQty = input.buyQty && input.buyQty > 0 ? input.buyQty : 1;
  if (input.buyQty != null && !(input.buyQty > 0)) throw new StockError("Quantity pembelian harus lebih dari 0");
  const price = input.buyPrice != null ? Math.round(input.buyPrice / buyQty) : Math.round(input.price ?? 0);
  const productUrl = input.buyMode === "ONLINE" ? normalizeUrl(input.productUrl) : null;
  if (input.buyMode === "ONLINE" && !productUrl) throw new StockError("Item ONLINE wajib diisi Link Produk (https://…)");
  if ((input.orderQty ?? 0) < 0) throw new StockError("Jumlah order tidak boleh minus");
  const openingQty = input.openingQty ?? 0;
  if (price < 0 || openingQty < 0) throw new StockError("Harga dan stok awal tidak boleh minus");
  const unit = input.unit.trim() || "pcs";
  const hppUnit = input.hppUnit?.trim() && input.hppUnit.trim() !== unit ? input.hppUnit.trim() : null;

  return prisma.$transaction(async (tx) => {
    let supplierId = input.supplierId || null;
    const newSupplier = input.newSupplierName?.trim();
    if (!supplierId && newSupplier) {
      await lockKey(tx, `sup:${newSupplier.toLowerCase()}`);
      const existing = await tx.supplier.findFirst({ where: { name: { equals: newSupplier, mode: "insensitive" } } });
      supplierId = existing?.id ?? (await tx.supplier.create({ data: { name: newSupplier, code: await autoCode.supplier(tx) } })).id;
    }
    const data = {
      name,
      type: input.type,
      category: input.category || null,
      unit,
      hppUnit,
      hppFactor: hppUnit ? input.hppFactor : 1,
      minStock: input.minStock,
      supplierId,
      divisionId: input.divisionId || null,
      note: input.note?.trim() || null,
      ...(input.buyMode ? { buyMode: input.buyMode, productUrl } : {}),
      ...(input.orderQty != null ? { orderQty: input.orderQty } : {}),
    };
    if (input.id) {
      const sku = input.sku?.trim().toUpperCase();
      if (!sku || sku.length < 2) throw new StockError("Kode item wajib diisi");
      const before = await tx.item.findUniqueOrThrow({ where: { id: input.id }, select: { type: true } });
      const it = await tx.item.update({ where: { id: input.id }, data: { ...data, sku, active: input.active ?? true } });
      await audit(actor, "ITEM_DIUBAH", "Item", it.id, { ...data, tipeLama: before.type !== data.type ? before.type : undefined }, tx);
      // Ganti jenis: stok ikut pindah gudang + akun persediaan direklas (tanpa ini saldo terbelah antar gudang saat laporan shift direvisi)
      if (before.type !== data.type) await ikutiPerubahanTipe(tx, it, before.type, data.type, actor);
      const m = input.manualCost;
      if (m) {
        if (!(m.qty > 0) || m.price < 0) throw new StockError("Harga pembelian & quantity tidak valid");
        const unitCost = Math.round(m.price / m.qty);
        if (BigInt(Math.round(m.price)) !== it.buyPrice || Math.abs(Number(it.buyQty) - m.qty) > 0.0005 || BigInt(unitCost) !== it.lastCost) {
          const now = new Date();
          const upd = await tx.item.update({ where: { id: it.id }, data: { prevCost: it.lastCost > BigInt(0) ? it.lastCost : BigInt(unitCost), lastCost: BigInt(unitCost), lastCostAt: now, buyPrice: BigInt(Math.round(m.price)), buyQty: m.qty, costManualBy: actor.name, costManualAt: now } });
          await audit(actor, "HARGA_ITEM_MANUAL", "Item", it.id, { lama: { harga: Number(it.buyPrice), qty: Number(it.buyQty), perSatuan: Number(it.lastCost) }, baru: { harga: Math.round(m.price), qty: m.qty, perSatuan: unitCost } }, tx);
          return upd;
        }
      }
      return it;
    }
    // Item baru bernama sama (jenis sama) ditolak: klik ganda / kirim ulang tidak membuat item & stok awal kedua
    await lockKey(tx, `item:${input.type}:${name.toLowerCase()}`);
    const dupe = await tx.item.findFirst({ where: { type: input.type, name: { equals: name, mode: "insensitive" } }, select: { sku: true } });
    if (dupe) throw new StockError(`Item "${name}" sudah ada (${dupe.sku}). Pakai item itu, atau beri nama yang berbeda.`);
    const sku = input.sku?.trim().toUpperCase() || (await nextItemSku(tx, await categoryPrefixOf(tx, input.type, input.category)));
    const it = await tx.item.create({ data: { ...data, sku, avgCost: BigInt(price), lastCost: BigInt(price), lastCostAt: price > 0 ? new Date() : null, buyPrice: BigInt(input.buyPrice != null ? Math.round(input.buyPrice) : price), buyQty: input.buyPrice != null ? buyQty : 1 } });
    if (openingQty > 0) {
      const locs = await locationSettings(tx);
      const loc = input.type === "BAHAN_BAKU" ? locs.raw : input.type === "BARANG_DALAM_PROSES" ? locs.wip : locs.finished;
      if (!loc) throw new StockError("Lokasi gudang untuk jenis item ini belum diatur di Pengaturan");
      const mv = await recordMovement(tx, { type: "PENERIMAAN", itemId: it.id, qty: openingQty, toLocationId: loc, unitCost: price, ref: `SALDO-AWAL:${sku}`, note: "Stok awal" }, actor);
      const value = Math.round(openingQty * price);
      if (value > 0) {
        const store = await tx.setting.findUnique({ where: { key: "default_store_id" } });
        if (!store) throw new StockError("Toko default belum diatur di Pengaturan");
        const j = await postJournal(tx, {
          date: mv.date,
          storeId: store.value,
          description: `Stok awal ${sku} ${name} × ${openingQty}`,
          source: "SALDO_AWAL",
          sourceId: mv.id,
          actor,
          lines: [{ accountCode: INVENTORY_COA[input.type], debit: value }, { accountCode: COA.EKUITAS_SALDO_AWAL, credit: value }],
        });
        await tx.stockMovement.update({ where: { id: mv.id }, data: { journalId: j.id } });
      }
    }
    await audit(actor, "ITEM_DIBUAT", "Item", it.id, { ...data, sku, price, openingQty }, tx);
    return it;
  });
}
