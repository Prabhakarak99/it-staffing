-- An admin can clear a late login (e.g. a system issue): that day is not counted as late
-- AlterTable
ALTER TABLE "Attendance" ADD COLUMN     "lateExcuseNote" TEXT,
ADD COLUMN     "lateExcused" BOOLEAN NOT NULL DEFAULT false;

