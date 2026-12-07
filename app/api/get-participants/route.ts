// app/api/get-participants/route.ts
import { google } from "googleapis";
import { NextResponse } from "next/server";

const SPREADSHEET_ID = process.env.GOOGLE_SHEET_ID_EVENT;
const TARGET_GID = 1030331899;

let cachedPool: {
  participants: string[];
  totalVerified: number;
  fetchedAt: number;
} | null = null;
const CACHE_TTL_MS = 5000;

async function withRetry<T>(fn: () => Promise<T>, maxRetries = 3): Promise<T> {
  let attempt = 0;
  while (true) {
    try {
      return await fn();
    } catch (err: unknown) {
      attempt++;
      const status =
        typeof err === "object" && err !== null && "code" in err
          ? Number((err as { code?: number | string }).code)
          : undefined;
      const msg = err instanceof Error ? err.message : String(err);
      const isRetryable =
        status === 429 ||
        status === 503 ||
        status === 500 ||
        msg.includes("Quota exceeded") ||
        msg.includes("Rate Limit") ||
        msg.includes("ECONNRESET");

      if (!isRetryable || attempt >= maxRetries) {
        throw err;
      }

      const delayMs = 400 * Math.pow(2, attempt - 1) + Math.random() * 200;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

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
    throw new Error("Missing GOOGLE_SHEET_ID_EVENT environment variable");
  }

  const meta = await withRetry(() =>
    sheets.spreadsheets.get({
      spreadsheetId: SPREADSHEET_ID,
      fields: "sheets.properties(sheetId,title)",
    })
  );

  const allSheets = meta.data.sheets || [];
  const matchedSheet =
    allSheets.find((s) => s.properties?.sheetId === TARGET_GID) ||
    allSheets.find((s) => s.properties?.title === "Form Responses") ||
    allSheets[0];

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

  const checkinIdx = lowerHeaders.findIndex(
    (h) =>
      h.includes("check in") ||
      h.includes("checkin") ||
      h.includes("status") ||
      h.includes("claim") ||
      h.includes("สถานะ")
  );

  return {
    nameCol: nameIdx !== -1 ? nameIdx : 1,         // Column B
    checkinCol: checkinIdx !== -1 ? checkinIdx : 8 // Column I (CHECK IN)
  };
}

export async function GET() {
  try {
    const now = Date.now();
    if (cachedPool && now - cachedPool.fetchedAt < CACHE_TTL_MS) {
      return NextResponse.json({
        participants: cachedPool.participants,
        totalVerified: cachedPool.totalVerified,
        count: cachedPool.totalVerified,
      });
    }

    const sheets = await getSheetsInstance();
    const sheetTitle = await resolveSheetTitle(sheets);

    const response = await withRetry(() =>
      sheets.spreadsheets.values.get({
        spreadsheetId: SPREADSHEET_ID,
        range: `'${sheetTitle}'!A1:Z`,
      })
    );

    const allRows = response.data.values || [];
    const headers = allRows[0] || [];
    const dataRows = allRows.slice(1);
    const { nameCol, checkinCol } = detectColumnIndexes(headers);

    // Filter rows where Column I (CHECK IN) is "CLAIMED" (or checked-in)
    const verifiedParticipants = dataRows
      .filter((row) => {
        const val = String(row[checkinCol] || "")
          .toUpperCase()
          .trim();
        return val === "CLAIMED" || val === "CHECKED IN" || val === "YES" || val === "TRUE";
      })
      .map((row) => String(row[nameCol] || "").trim())
      .filter((name) => name !== "");

    cachedPool = {
      participants: verifiedParticipants,
      totalVerified: verifiedParticipants.length,
      fetchedAt: now,
    };

    return NextResponse.json({
      participants: verifiedParticipants,
      totalVerified: verifiedParticipants.length,
      count: verifiedParticipants.length,
    });
  } catch (error: unknown) {
    console.error("Get Verified Participants Error:", error);
    const message =
      error instanceof Error ? error.message : "Failed to load participants";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}