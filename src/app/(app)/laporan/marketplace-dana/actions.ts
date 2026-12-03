"use server";
import { z } from "zod";
import { action, str } from "@/lib/action";
import { cocokkanOtomatis, lepasTautan, tautkanManual } from "@/lib/marketplaceSederhana";
import { zField } from "@/lib/fieldError";

const PATHS = ["/laporan/marketplace-dana"];
const date = (fd: FormData, k: string) => zField(fd, k, z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Tanggal wajib diisi"));

export const cocokOtomatisAction = action("kas.manage", async (fd, user) => {
  const h = await cocokkanOtomatis({ dari: date(fd, "dari"), sampai: date(fd, "sampai") }, user);
  return `Dicek ${h.dicek} penarikan: ${h.cocok} cocok dengan Kas & Bank, ${h.sisa} belum cocok`;
}, PATHS);

export const tautkanAction = action("kas.manage", async (fd, user) => {
  await tautkanManual(str(fd, "withdrawalId"), str(fd, "kasId"), user);
  return "Penarikan ditautkan ke catatan Kas & Bank";
}, PATHS);

export const lepasAction = action("kas.manage", async (fd, user) => {
  await lepasTautan(str(fd, "withdrawalId"), user);
  return "Tautan dilepas";
}, PATHS);
