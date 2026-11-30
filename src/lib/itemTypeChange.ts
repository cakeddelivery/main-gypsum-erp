import type { ItemType, Prisma } from "@prisma/client";
import { postJournal } from "./accounting";
import { audit } from "./audit";
import { satukanLokasiBarang } from "./lokasiStok";
import { INVENTORY_COA, itemQty } from "./stock";

type Tx = Prisma.TransactionClient;
type Actor = { id: string; name: string };

export const REKLAS_TIPE_SOURCE = "KOREKSI_TIPE_ITEM";

/**
 * Jenis barang berubah (mis. Single Pack barang jadi → setengah jadi) → lokasi stok & akun persediaan HARUS ikut, kalau tidak
 * laporan shift berikutnya (pembalikan memakai lokasi lama, posting baru memakai lokasi baru) membuat saldo terbelah antar gudang:
 *  - saldo di gudang lama dipindah ke gudang jenis baru (TRANSFER, total tetap; ref REKON:LOKASI-TIPE:<sku>);
 *  - nilai persediaan (total qty × harga rata-rata, bila > 0) direklas Dr akun jenis baru / Cr akun jenis lama.
 * Dipanggil SETELAH Item.type diubah di transaksi yang sama.
 */
export async function ikutiPerubahanTipe(tx: Tx, it: { id: string; sku: string; name: string; avgCost: bigint | number }, dari: ItemType, ke: ItemType, actor: Actor) {
  if (dari === ke) return { dipindah: 0, nilai: 0 };
  const dipindah = await satukanLokasiBarang(tx, [it.id], actor, "REKON:LOKASI-TIPE");
  const total = await itemQty(tx, it.id);
  const nilai = total > 0 ? Math.round(total * Number(it.avgCost)) : 0;
  if (nilai > 0 && INVENTORY_COA[dari] !== INVENTORY_COA[ke]) {
    await postJournal(tx, {
      date: new Date(), description: `Reklasifikasi persediaan ${it.sku} ${it.name}: jenis ${dari} → ${ke}`, source: REKLAS_TIPE_SOURCE, sourceId: `${it.id}:${dari}>${ke}:${Date.now()}`, actor,
      lines: [{ accountCode: INVENTORY_COA[ke], debit: nilai }, { accountCode: INVENTORY_COA[dari], credit: nilai }],
    });
  }
  await audit(actor, "ITEM_TIPE_BERUBAH", "Item", it.id, { sku: it.sku, dari, ke, pindahTransfer: dipindah, nilaiReklas: nilai }, tx);
  return { dipindah, nilai };
}
