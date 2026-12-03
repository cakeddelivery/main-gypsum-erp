-- Buku Kas & Bank sederhana (mode sederhana). ADD-only, idempoten: tidak mengubah / menghapus data lama.
CREATE TABLE IF NOT EXISTS "KasRekening" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "kind" TEXT NOT NULL DEFAULT 'BANK',
    "note" TEXT,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "openingBalance" BIGINT NOT NULL DEFAULT 0,
    "openingSetAt" TIMESTAMP(3),
    "openingSetBy" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "KasRekening_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "KasKategori" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "direction" TEXT NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "KasKategori_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "KasCatatan" (
    "id" TEXT NOT NULL,
    "number" TEXT NOT NULL,
    "date" TIMESTAMP(3) NOT NULL,
    "rekeningId" TEXT NOT NULL,
    "direction" TEXT NOT NULL,
    "kategoriId" TEXT,
    "amount" BIGINT NOT NULL,
    "note" TEXT,
    "photoPath" TEXT,
    "photoMime" TEXT,
    "transferId" TEXT,
    "refType" TEXT,
    "refId" TEXT,
    "createdBy" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedBy" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "deletedAt" TIMESTAMP(3),
    "deletedBy" TEXT,
    "deleteReason" TEXT,
    CONSTRAINT "KasCatatan_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "KasCocok" (
    "id" TEXT NOT NULL,
    "rekeningId" TEXT NOT NULL,
    "tanggal" TIMESTAMP(3) NOT NULL,
    "saldoSistem" BIGINT NOT NULL,
    "saldoReal" BIGINT NOT NULL,
    "selisih" BIGINT NOT NULL,
    "note" TEXT,
    "createdBy" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "KasCocok_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "KasCatatan_number_key" ON "KasCatatan"("number");
CREATE INDEX IF NOT EXISTS "KasCatatan_rekeningId_date_idx" ON "KasCatatan"("rekeningId", "date");
CREATE INDEX IF NOT EXISTS "KasCatatan_date_idx" ON "KasCatatan"("date");
CREATE INDEX IF NOT EXISTS "KasCatatan_transferId_idx" ON "KasCatatan"("transferId");
CREATE INDEX IF NOT EXISTS "KasCatatan_refType_refId_idx" ON "KasCatatan"("refType", "refId");
CREATE INDEX IF NOT EXISTS "KasCocok_rekeningId_createdAt_idx" ON "KasCocok"("rekeningId", "createdAt");

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'KasCatatan_rekeningId_fkey') THEN
    ALTER TABLE "KasCatatan" ADD CONSTRAINT "KasCatatan_rekeningId_fkey" FOREIGN KEY ("rekeningId") REFERENCES "KasRekening"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'KasCatatan_kategoriId_fkey') THEN
    ALTER TABLE "KasCatatan" ADD CONSTRAINT "KasCatatan_kategoriId_fkey" FOREIGN KEY ("kategoriId") REFERENCES "KasKategori"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'KasCocok_rekeningId_fkey') THEN
    ALTER TABLE "KasCocok" ADD CONSTRAINT "KasCocok_rekeningId_fkey" FOREIGN KEY ("rekeningId") REFERENCES "KasRekening"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;
END $$;
