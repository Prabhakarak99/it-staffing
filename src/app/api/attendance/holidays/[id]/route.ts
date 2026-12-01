import { NextRequest, NextResponse } from "next/server";
import { getSession } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { canEditAttendance } from "@/lib/attendance/access";

type Ctx = { params: Promise<{ id: string }> };

/** DELETE /api/attendance/holidays/:id — removes a holiday; the day is a working day again */
export async function DELETE(_req: NextRequest, { params }: Ctx) {
  const session = await getSession();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (!canEditAttendance(session)) return NextResponse.json({ error: "Only administrators can remove holidays" }, { status: 403 });
  const { id } = await params;
  const { count } = await prisma.holiday.deleteMany({ where: { id } });
  if (!count) return NextResponse.json({ error: "Holiday not found" }, { status: 404 });
  return NextResponse.json({ success: true });
}
