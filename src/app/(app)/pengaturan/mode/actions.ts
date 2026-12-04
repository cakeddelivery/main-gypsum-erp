"use server";
import { action, str } from "@/lib/action";
import { audit } from "@/lib/audit";
import { prisma } from "@/lib/db";
import { MODE_SEDERHANA_SETTING } from "@/lib/modeSederhana";

/** Owner: nyalakan / matikan MODE SEDERHANA (laporan shift, penjualan, barang masuk, borongan hanya tersimpan sebagai catatan, tanpa mutasi stok / jurnal otomatis) */
export const saveModeSederhana = action(
  "settings.manage",
  async (fd, user) => {
    if (user.role !== "OWNER") throw new Error("Hanya Owner yang bisa mengubah mode ini");
    const on = str(fd, "on") === "true";
    await prisma.setting.upsert({ where: { key: MODE_SEDERHANA_SETTING }, create: { key: MODE_SEDERHANA_SETTING, value: String(on) }, update: { value: String(on) } });
    await audit(user, "MODE_SEDERHANA", "Setting", MODE_SEDERHANA_SETTING, { on });
    return on ? "Mode sederhana NYALA: catatan tersimpan tanpa mutasi stok / jurnal otomatis" : "Mode sederhana MATI: alur terkait stok & jurnal berjalan seperti biasa";
  },
  ["/pengaturan", "/pengaturan/mode", "/laporan", "/penjualan", "/borongan", "/stok"],
);
