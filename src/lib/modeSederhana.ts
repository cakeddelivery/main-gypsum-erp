import { prisma } from "./db";
import { recordMovement as recordMovementReal } from "./stock";

/**
 * MODE SEDERHANA (setting Owner, bawaan MATI): ERP dipakai sebagai catatan, bukan sistem terkait.
 * Saat menyala, laporan shift, penjualan, barang masuk, dan kirim/setoran borongan TIDAK diblokir oleh cek stok minus / resep / harga 0 dan TIDAK membuat
 * mutasi stok atau jurnal otomatis: cukup tersimpan sebagai catatan. Absensi & laporan shift tetap berjalan. Data lama tetap ada; bisa dimatikan lagi.
 */
export const MODE_SEDERHANA_SETTING = "mode_sederhana";

type Reader = { setting: { findUnique: (a: { where: { key: string } }) => Promise<{ value: string } | null> } };

export async function modeSederhana(db: Reader = prisma): Promise<boolean> {
  return (await db.setting.findUnique({ where: { key: MODE_SEDERHANA_SETTING } }))?.value === "true";
}

/**
 * recordMovement yang TIDAK melakukan apa-apa saat mode sederhana menyala (dipakai alur borongan: kirim bahan, setoran, penerimaan; tidak membuat mutasi stok dan tidak
 * diblokir cek stok). Pemanggil tidak memakai nilai kembaliannya. Mode mati = recordMovement biasa.
 */
export const recordMovementSederhana: typeof recordMovementReal = async (tx, m, actor) => ((await modeSederhana(tx)) ? (undefined as never) : recordMovementReal(tx, m, actor));
