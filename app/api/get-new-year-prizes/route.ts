// app/api/get-new-year-prizes/route.ts
import { google } from "googleapis";
import { NextResponse } from "next/server";

const SPREADSHEET_ID = process.env.GOOGLE_SHEET_ID_NEW_YEAR;

let cachedPrizes: {
  prizes: Array<{
    name: string;
    qty: number;
    value: string;
    supporter: string;
    image?: string;
  }>;
  fetchedAt: number;
} | null = null;
const CACHE_TTL_MS = 10000;

export async function GET() {
  try {
    if (!SPREADSHEET_ID) {
      return NextResponse.json(
        { error: "Missing GOOGLE_SHEET_ID_NEW_YEAR environment variable" },
        { status: 500 }
      );
    }

    const now = Date.now();
    if (cachedPrizes && now - cachedPrizes.fetchedAt < CACHE_TTL_MS) {
      return NextResponse.json({ prizes: cachedPrizes.prizes });
    }

    const auth = new google.auth.GoogleAuth({
      credentials: {
        client_email: process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL,
        private_key: process.env.GOOGLE_PRIVATE_KEY?.replace(/\\n/g, "\n").replace(/^"|"$/g, ""),
      },
      scopes: ["https://www.googleapis.com/auth/spreadsheets.readonly"],
    });

    const sheets = google.sheets({ version: "v4", auth });

    // Resolve tabs in the Employee List spreadsheet
    const meta = await sheets.spreadsheets.get({
      spreadsheetId: SPREADSHEET_ID,
      fields: "sheets.properties(title)",
    });

    const allTabs = meta.data.sheets || [];
    // Prefer a tab named "Prize" / "Prizes" / "ของรางวัล", otherwise fall back to the 2nd tab
    const prizeTab =
      allTabs.find((s) => {
        const title = (s.properties?.title || "").toLowerCase();
        return (
          title.includes("prize") ||
          title.includes("ของรางวัล") ||
          title.includes("รางวัล")
        );
      }) || allTabs[1];

    if (!prizeTab?.properties?.title) {
      return NextResponse.json({ prizes: [] });
    }

    const sheetTitle = prizeTab.properties.title;

    // Exact column structure:
    // Column A (index 0): ของรางวัล | Column B (index 1): Qty | Column C (index 2): Support By
    const response = await sheets.spreadsheets.values.get({
      spreadsheetId: SPREADSHEET_ID,
      range: `'${sheetTitle}'!A2:C`,
    });

    const rows = response.data.values || [];

    const prizes = rows
      .map((row) => {
        const rawQty = parseInt(String(row[1] || "").trim(), 10);
        return {
          name: String(row[0] || "").trim(),                       // Column A: ของรางวัล
          qty: !isNaN(rawQty) && rawQty > 0 ? rawQty : 1,         // Column B: Qty
          value: "",
          supporter: String(row[2] || "").trim(),                  // Column C: Support By
        };
      })
      .filter((p) => p.name !== "");

    cachedPrizes = {
      prizes,
      fetchedAt: now,
    };

    return NextResponse.json({ prizes });
  } catch (error: unknown) {
    console.error("Get New Year Prizes Error:", error);
    const message =
      error instanceof Error ? error.message : "Failed to load New Year prizes";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}