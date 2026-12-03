-- Buku Hutang sederhana (mode sederhana). ADD-only, idempoten: tidak mengubah / menghapus data lama.
CREATE TABLE IF NOT EXISTS "HutangPihak" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "kind" TEXT NOT NULL DEFAULT 'SUPPLIER',
    "note" TEXT,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "openingBalance" BIGINT NOT NULL DEFAULT 0,
    "openingSetAt" TIMESTAMP(3),
    "openingSetBy" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "HutangPihak_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "HutangCatatan" (
    "id" TEXT NOT NULL,
    "number" TEXT NOT NULL,
    "date" TIMESTAMP(3) NOT NULL,
    "pihakId" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "amount" BIGINT NOT NULL,
    "note" TEXT,
    "dueDate" TIMESTAMP(3),
    "installment" TEXT,
    "kasId" TEXT,
    "createdBy" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedBy" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "deletedAt" TIMESTAMP(3),
    "deletedBy" TEXT,
    "deleteReason" TEXT,
    CONSTRAINT "HutangCatatan_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "HutangCatatan_number_key" ON "HutangCatatan"("number");
CREATE INDEX IF NOT EXISTS "HutangCatatan_pihakId_date_idx" ON "HutangCatatan"("pihakId", "date");
CREATE INDEX IF NOT EXISTS "HutangCatatan_date_idx" ON "HutangCatatan"("date");
CREATE INDEX IF NOT EXISTS "HutangCatatan_kasId_idx" ON "HutangCatatan"("kasId");

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'HutangCatatan_pihakId_fkey') THEN
    ALTER TABLE "HutangCatatan" ADD CONSTRAINT "HutangCatatan_pihakId_fkey" FOREIGN KEY ("pihakId") REFERENCES "HutangPihak"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;
END $$;
