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
const CACHE_TTL_MS = 15000;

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

  const checkinIdx = lowerHeaders.findIndex(
    (h) =>
      (h.includes("check in") || h.includes("checkin") || h.includes("claim")) &&
      !h.includes("winner") &&
      !h.includes("prize")
  );

  return {
    nameCol: 1,                                   // Column B
    winnerCol: 7,                                 // Column H
    statusCol: checkinIdx !== -1 ? checkinIdx : 9 // Column J (index 9)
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
        range: `'${sheetTitle}'!A1:J`,
      })
    );

    const allRows = response.data.values || [];
    const headers = allRows[0] || [];
    const dataRows = allRows.slice(1);
    const { nameCol, winnerCol, statusCol } = detectColumnIndexes(headers);

    // Track names that already won in Column H so they don't inflate ready count
    const alreadyWonNames = new Set<string>();
    for (const row of dataRows) {
      const normName = String(row[nameCol] || "")
        .toLowerCase()
        .replace(/\s+/g, " ")
        .trim();
      const winnerVal = String(row[winnerCol] || "")
        .toLowerCase()
        .trim();
      if (normName && winnerVal.includes("winner")) {
        alreadyWonNames.add(normName);
      }
    }

    // Filter rows with "CLAIMED" in Column J and deduplicate by normalized name
    const seenNames = new Set<string>();
    const uniqueParticipants: string[] = [];

    for (const row of dataRows) {
      const rawName = String(row[nameCol] || "").trim();
      const normName = rawName.toLowerCase().replace(/\s+/g, " ");
      const status = String(row[statusCol] || "")
        .toUpperCase()
        .trim();

      if (
        rawName &&
        status === "CLAIMED" &&
        !seenNames.has(normName) &&
        !alreadyWonNames.has(normName)
      ) {
        seenNames.add(normName);
        uniqueParticipants.push(rawName);
      }
    }

    cachedPool = {
      participants: uniqueParticipants,
      totalVerified: uniqueParticipants.length,
      fetchedAt: now,
    };

    return NextResponse.json({
      participants: uniqueParticipants,
      totalVerified: uniqueParticipants.length,
      count: uniqueParticipants.length,
    });
  } catch (error: unknown) {
    console.error("Get Verified Participants Error:", error);
    const message =
      error instanceof Error ? error.message : "Failed to load participants";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}