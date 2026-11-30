// app/api/staff-auth/route.ts
import { NextResponse } from "next/server";

export async function POST(req: Request) {
  try {
    const { password } = await req.json();
    const expectedPassword = process.env.STAFF_EVENT_PASSWORD;

    if (!expectedPassword) {
      return NextResponse.json(
        { error: "STAFF_EVENT_PASSWORD is not configured on the server" },
        { status: 500 }
      );
    }

    if (!password || password !== expectedPassword) {
      return NextResponse.json(
        { error: "รหัสผ่านเจ้าหน้าที่ไม่ถูกต้อง" },
        { status: 401 }
      );
    }

    return NextResponse.json({ authorized: true });
  } catch {
    return NextResponse.json({ error: "Invalid request" }, { status: 400 });
  }
}