-- An admin's late-login rule for a whole date (portal issue, team outing...): nobody late, or a later cut-off
-- CreateTable
CREATE TABLE "AttendanceDayRule" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL DEFAULT 'unset',
    "day" DATE NOT NULL,
    "lateAfter" TEXT,
    "reason" TEXT NOT NULL,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AttendanceDayRule_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "AttendanceDayRule_companyId_idx" ON "AttendanceDayRule"("companyId");

-- CreateIndex
CREATE UNIQUE INDEX "AttendanceDayRule_companyId_day_key" ON "AttendanceDayRule"("companyId", "day");

-- AddForeignKey
ALTER TABLE "AttendanceDayRule" ADD CONSTRAINT "AttendanceDayRule_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AttendanceDayRule" ADD CONSTRAINT "AttendanceDayRule_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;


SELECT install_same_company_triggers();
