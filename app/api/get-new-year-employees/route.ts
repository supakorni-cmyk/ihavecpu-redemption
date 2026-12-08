// app/api/get-new-year-employees/route.ts
import { google } from "googleapis";
import { NextResponse } from "next/server";

const SPREADSHEET_ID = process.env.GOOGLE_SHEET_ID_NEW_YEAR;

let cachedPool: {
  participants: string[];
  totalVerified: number;
  fetchedAt: number;
} | null = null;
const CACHE_TTL_MS = 5000;

export async function GET() {
  try {
    if (!SPREADSHEET_ID) {
      return NextResponse.json(
        { error: "Missing GOOGLE_SHEET_ID_NEW_YEAR environment variable" },
        { status: 500 }
      );
    }

    const now = Date.now();
    if (cachedPool && now - cachedPool.fetchedAt < CACHE_TTL_MS) {
      return NextResponse.json({
        participants: cachedPool.participants,
        totalVerified: cachedPool.totalVerified,
        count: cachedPool.totalVerified,
      });
    }

    const auth = new google.auth.GoogleAuth({
      credentials: {
        client_email: process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL,
        private_key: process.env.GOOGLE_PRIVATE_KEY?.replace(/\\n/g, "\n").replace(/^"|"$/g, ""),
      },
      scopes: ["https://www.googleapis.com/auth/spreadsheets.readonly"],
    });

    const spreadsheetId = process.env.GOOGLE_SHEET_ID_NEW_YEAR;
    if (!spreadsheetId) {
      return NextResponse.json(
        { error: "Missing GOOGLE_SHEET_ID_NEW_YEAR environment variable" },
        { status: 500 }
      );
    }

    const sheets = google.sheets({ version: "v4", auth });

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

    // A(0): id | B(1): name | C(2): department | D(3): position | E(4): Winner | F(5): Prize
    const response = await sheets.spreadsheets.values.get({
      spreadsheetId,
      range: `'${sheetTitle}'!A2:F`,
    });

    const rows = response.data.values || [];

    const alreadyWonNames = new Set<string>();
    for (const row of rows) {
      const normName = String(row[1] || "")
        .toLowerCase()
        .replace(/\s+/g, " ")
        .trim();
      const winnerVal = String(row[4] || "").toLowerCase().trim();
      if (normName && winnerVal.includes("winner")) {
        alreadyWonNames.add(normName);
      }
    }

    const seenNames = new Set<string>();
    const employees: string[] = [];

    for (const row of rows) {
      const name = String(row[1] || "").trim();        // Column B
      if (!name) continue;

      const normName = name.toLowerCase().replace(/\s+/g, " ");
      const department = String(row[2] || "").trim();  // Column C
      const position = String(row[3] || "").trim();    // Column D

      const subtitle = [position, department].filter(Boolean).join(" - ");
      const displayLabel = subtitle ? `${name}\n${subtitle}` : name;

      if (!seenNames.has(normName) && !alreadyWonNames.has(normName)) {
        seenNames.add(normName);
        employees.push(displayLabel);
      }
    }

    cachedPool = {
      participants: employees,
      totalVerified: employees.length,
      fetchedAt: now,
    };

    return NextResponse.json({
      participants: employees,
      totalVerified: employees.length,
      count: employees.length,
    });
  } catch (error: unknown) {
    console.error("Get New Year Employees Error:", error);
    const message =
      error instanceof Error ? error.message : "Failed to load employees";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}