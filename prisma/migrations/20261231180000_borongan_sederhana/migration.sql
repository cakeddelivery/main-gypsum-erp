-- Borongan sederhana (mode sederhana). ADD-only, idempoten: tidak mengubah / menghapus data lama.
CREATE TABLE IF NOT EXISTS "BoronganUpah" (
    "id" TEXT NOT NULL,
    "number" TEXT NOT NULL,
    "date" DATE NOT NULL,
    "workerId" TEXT NOT NULL,
    "coordinatorId" TEXT,
    "driverId" TEXT,
    "taskId" TEXT,
    "itemName" TEXT NOT NULL,
    "qty" INTEGER NOT NULL,
    "workerRate" BIGINT NOT NULL,
    "coordinatorRate" BIGINT NOT NULL,
    "driverRate" BIGINT NOT NULL,
    "note" TEXT,
    "createdBy" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedBy" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "deletedAt" TIMESTAMP(3),
    "deletedBy" TEXT,
    "deleteReason" TEXT,
    CONSTRAINT "BoronganUpah_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "BoronganUpah_number_key" ON "BoronganUpah"("number");
CREATE INDEX IF NOT EXISTS "BoronganUpah_date_idx" ON "BoronganUpah"("date");
CREATE INDEX IF NOT EXISTS "BoronganUpah_workerId_date_idx" ON "BoronganUpah"("workerId", "date");

CREATE TABLE IF NOT EXISTS "BoronganBayar" (
    "id" TEXT NOT NULL,
    "number" TEXT NOT NULL,
    "date" DATE NOT NULL,
    "payeeId" TEXT NOT NULL,
    "amount" BIGINT NOT NULL,
    "note" TEXT,
    "kasId" TEXT,
    "createdBy" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedBy" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "deletedAt" TIMESTAMP(3),
    "deletedBy" TEXT,
    "deleteReason" TEXT,
    CONSTRAINT "BoronganBayar_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "BoronganBayar_number_key" ON "BoronganBayar"("number");
CREATE INDEX IF NOT EXISTS "BoronganBayar_payeeId_date_idx" ON "BoronganBayar"("payeeId", "date");
