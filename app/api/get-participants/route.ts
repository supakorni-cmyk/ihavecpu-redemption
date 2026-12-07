// app/api/get-participants/route.ts
import { google } from "googleapis";
import { NextResponse } from "next/server";

const SPREADSHEET_ID = process.env.GOOGLE_SHEET_ID_EVENT;
const TARGET_GID = 1030331899;

async function getSheetsInstance() {
  const formatPrivateKey = (key: string | undefined) => {
    if (!key) return undefined;
    return key.replace(/\\n/g, "\n").replace(/^"|"$/g, "");
  };

  const auth = new google.auth.GoogleAuth({
    credentials: {
      client_email: process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL,
      private_key: formatPrivateKey(process.env.GOOGLE_PRIVATE_KEY),
    },
    scopes: ["https://www.googleapis.com/auth/spreadsheets.readonly"],
  });

  return google.sheets({ version: "v4", auth });
}

async function resolveSheetTitle(sheets: ReturnType<typeof google.sheets>) {
  if (!SPREADSHEET_ID) {
    throw new Error("Missing GOOGLE_SHEET_ID environment variable");
  }

  const meta = await sheets.spreadsheets.get({
    spreadsheetId: SPREADSHEET_ID,
    fields: "sheets.properties(sheetId,title)",
  });

  const allSheets = meta.data.sheets || [];
  const matchedSheet =
    allSheets.find((s) => s.properties?.sheetId === TARGET_GID) || allSheets[0];

  const title = matchedSheet?.properties?.title;
  if (!title) {
    throw new Error("No sheet tabs found in this spreadsheet");
  }

  return title;
}

function detectColumnIndexes(headers: string[]) {
  const lowerHeaders = headers.map((h) => (h || "").toLowerCase().trim());

  const nameIdx = lowerHeaders.findIndex(
    (h) =>
      (h.includes("name") || h.includes("ชื่อ")) &&
      !h.includes("nickname") &&
      !h.includes("ชื่อเล่น")
  );

  const statusIdx = lowerHeaders.findIndex(
    (h) => h.includes("status") || h.includes("claim") || h.includes("สถานะ")
  );

  return {
    nameCol: nameIdx !== -1 ? nameIdx : 1,       // Fallback: Column B
    statusCol: statusIdx !== -1 ? statusIdx : 10, // Fallback: Column K
  };
}

export async function GET() {
  try {
    const sheets = await getSheetsInstance();
    const sheetTitle = await resolveSheetTitle(sheets);

    const response = await sheets.spreadsheets.values.get({
      spreadsheetId: SPREADSHEET_ID,
      range: `'${sheetTitle}'!A1:Z`,
    });

    const allRows = response.data.values || [];
    const headers = allRows[0] || [];
    const dataRows = allRows.slice(1);
    const { nameCol, statusCol } = detectColumnIndexes(headers);

    // Filter only rows verified by staff ("CLAIMED")
    const verifiedParticipants = dataRows
      .filter((row) => {
        const status = String(row[statusCol] || "")
          .toUpperCase()
          .trim();
        return status === "CLAIMED";
      })
      .map((row) => String(row[nameCol] || row[1] || "").trim())
      .filter((name) => name !== "");

    // Deduplicate names while preserving order
    const uniqueParticipants = Array.from(new Set(verifiedParticipants));

    return NextResponse.json({
      participants: uniqueParticipants,
      totalVerified: uniqueParticipants.length,
    });
  } catch (error: unknown) {
    console.error("Get Verified Participants Error:", error);
    const message =
      error instanceof Error ? error.message : "Failed to load participants";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}