"use server";
import { z } from "zod";
import { action } from "@/lib/action";
import { simpanNilaiStokBulan } from "@/lib/ringkasanBulanan";
import { zField } from "@/lib/fieldError";

export const simpanNilaiStokAction = action("ringkasan.view", async (fd, user) => {
  const r = await simpanNilaiStokBulan(zField(fd, "bulan", z.string().regex(/^\d{4}-\d{2}$/, "Bulan wajib diisi")), user);
  return `Nilai stok ${r.bulan} disimpan`;
}, ["/ringkasan"]);
