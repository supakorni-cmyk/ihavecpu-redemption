// app/api/new-year-draw/route.ts
import { google } from "googleapis";
import { NextResponse } from "next/server";
import crypto from "crypto";

export async function POST(req: Request) {
  try {
    let qty = 1;
    let prizeName = "New Year Lucky Draw Prize";
    let allowRepeatWinners = false;

    try {
      const body = await req.json();
      if (body.qty && typeof body.qty === "number" && body.qty > 0) {
        qty = body.qty;
      }
      if (body.prizeName) {
        prizeName = String(body.prizeName).trim();
      }
      if (body.allowRepeatWinners === true) {
        allowRepeatWinners = true;
      }
    } catch {
      // Ignore empty body
    }

    const spreadsheetId = process.env.GOOGLE_SHEET_ID_NEW_YEAR;
    if (!spreadsheetId) {
      return NextResponse.json(
        { error: "Missing GOOGLE_SHEET_ID_NEW_YEAR environment variable" },
        { status: 500 }
      );
    }

    const auth = new google.auth.GoogleAuth({
      credentials: {
        client_email: process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL,
        private_key: process.env.GOOGLE_PRIVATE_KEY?.replace(/\\n/g, "\n").replace(/^"|"$/g, ""),
      },
      scopes: ["https://www.googleapis.com/auth/spreadsheets"],
    });

    const sheets = google.sheets({ version: "v4", auth });

    // Resolve the first tab in the Employee List spreadsheet
    const meta = await sheets.spreadsheets.get({
      spreadsheetId,
      fields: "sheets.properties(title)",
    });
    const sheetTitle = meta.data.sheets?.[0]?.properties?.title;
    if (!sheetTitle) {
      return NextResponse.json(
        { error: "No sheet tabs found in Employee List spreadsheet" },
        { status: 500 }
      );
    }

    // Exact column layout:
    // A(0): id / รหัส | B(1): name / ชื่อ | C(2): department / แผนก | D(3): position / ตำแหน่ง | E(4): Winner | F(5): Prize
    const response = await sheets.spreadsheets.values.get({
      spreadsheetId,
      range: `'${sheetTitle}'!A2:F`,
    });

    const rows = response.data.values || [];

    // Track employees who already won in Column E so they aren't drawn twice
    const alreadyWonNames = new Set<string>();
    for (const row of rows) {
      const normName = String(row[1] || "")
        .toLowerCase()
        .replace(/\s+/g, " ")
        .trim();
      const winnerStatus = String(row[4] || "").toLowerCase().trim();
      if (normName && winnerStatus.includes("winner")) {
        alreadyWonNames.add(normName);
      }
    }

    const seenNames = new Set<string>();
    const availableEmployees: Array<{
      rowIndex: number;
      name: string;
      department: string;
      position: string;
      displayLabel: string;
    }> = [];

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i] || [];
      const name = String(row[1] || "").trim();        // Column B
      if (!name) continue;

      const normName = name.toLowerCase().replace(/\s+/g, " ");
      const department = String(row[2] || "").trim();  // Column C
      const position = String(row[3] || "").trim();    // Column D

      const subtitle = [position, department].filter(Boolean).join(" - ");
      const displayLabel = subtitle ? `${name}\n${subtitle}` : name;

      if (
        !seenNames.has(normName) &&
        (allowRepeatWinners || !alreadyWonNames.has(normName))
      ) {
        seenNames.add(normName);
        availableEmployees.push({
          rowIndex: i + 2,
          name,
          department,
          position,
          displayLabel,
        });
      }
    }

    if (availableEmployees.length === 0) {
      return NextResponse.json(
        { error: "ไม่พบรายชื่อพนักงานที่ยังไม่ได้รับรางวัล!" },
        { status: 400 }
      );
    }

    if (availableEmployees.length < qty) {
      return NextResponse.json(
        {
          error: `พนักงานที่เหลือไม่พอสุ่ม! เหลือเพียง ${availableEmployees.length} คน`,
        },
        { status: 400 }
      );
    }

    // Cryptographically unbiased Fisher-Yates shuffle
    const pool = [...availableEmployees];
    for (let i = pool.length - 1; i > 0; i--) {
      const j = crypto.randomInt(0, i + 1);
      [pool[i], pool[j]] = [pool[j], pool[i]];
    }
    const winners = pool.slice(0, qty);

    // Write "Winner" in Column E and Prize Name in Column F
    const updateData = winners.map((winner) => ({
      range: `'${sheetTitle}'!E${winner.rowIndex}:F${winner.rowIndex}`,
      values: [["Winner", prizeName]],
    }));

    await sheets.spreadsheets.values.batchUpdate({
      spreadsheetId,
      requestBody: {
        valueInputOption: "USER_ENTERED",
        data: updateData,
      },
    });

    const winnerNames = winners.map((w) => w.displayLabel);

    return NextResponse.json({
      success: true,
      winnerNames,
      currentWinners: winnerNames,
      winners: winnerNames,
      winner: winnerNames[0],
      prizeName,
      remainingPool: availableEmployees.length - winners.length,
    });
  } catch (error: unknown) {
    console.error("New Year Draw Error:", error);
    const errorMessage =
      error instanceof Error ? error.message : "An unknown error occurred";
    return NextResponse.json({ error: errorMessage }, { status: 500 });
  }
}