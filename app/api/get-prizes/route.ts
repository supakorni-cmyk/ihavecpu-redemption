// app/api/get-prizes/route.ts
import { google } from "googleapis";
import { NextResponse } from "next/server";

const SPREADSHEET_ID =
  process.env.GOOGLE_SHEET_ID_PRIZES || process.env.GOOGLE_SHEET_ID_EVENT;
// Set NEXT_PUBLIC/env PRIZES_SHEET_TAB if your tab isn't named "Prizes"
const PRIZES_TAB_NAME = process.env.GOOGLE_SHEET_PRIZES_TAB || "Prizes";

type PrizeItem = {
  name: string;
  value: string;
  supporter: string;
  image?: string;
};

let cachedPrizes: {
  prizes: PrizeItem[];
  fetchedAt: number;
} | null = null;
let inFlightFetch: Promise<PrizeItem[]> | null = null;

const CACHE_TTL_MS = 60000; // 60 seconds (max 1 read/minute)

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

      const delayMs = 800 * Math.pow(2, attempt - 1) + Math.random() * 300;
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

function detectPrizeColumns(headers: string[]) {
  const lower = headers.map((h) => (h || "").toLowerCase().trim());

  const nameIdx = lower.findIndex(
    (h) =>
      h.includes("prize") ||
      h.includes("name") ||
      h.includes("รางวัล") ||
      h.includes("ชื่อ")
  );
  const valueIdx = lower.findIndex(
    (h) =>
      h.includes("value") ||
      h.includes("price") ||
      h.includes("มูลค่า") ||
      h.includes("ราคา")
  );
  const supporterIdx = lower.findIndex(
    (h) =>
      h.includes("supporter") ||
      h.includes("sponsor") ||
      h.includes("support") ||
      h.includes("ผู้สนับสนุน")
  );
  const imageIdx = lower.findIndex(
    (h) =>
      h.includes("image") ||
      h.includes("img") ||
      h.includes("photo") ||
      h.includes("รูป")
  );

  return {
    nameCol: nameIdx !== -1 ? nameIdx : 0,             // Default Column A
    valueCol: valueIdx !== -1 ? valueIdx : 1,          // Default Column B
    supporterCol: supporterIdx !== -1 ? supporterIdx : 2, // Default Column C
    imageCol: imageIdx !== -1 ? imageIdx : 3,          // Default Column D
  };
}

export async function GET() {
  try {
    if (!SPREADSHEET_ID) {
      return NextResponse.json(
        { error: "Missing GOOGLE_SHEET_ID_EVENT environment variable" },
        { status: 500 }
      );
    }

    const now = Date.now();
    if (cachedPrizes && now - cachedPrizes.fetchedAt < CACHE_TTL_MS) {
      return NextResponse.json({ prizes: cachedPrizes.prizes });
    }

    if (inFlightFetch) {
      const prizes = await inFlightFetch;
      return NextResponse.json({ prizes });
    }

    inFlightFetch = (async () => {
      try {
        const sheets = await getSheetsInstance();

        // Direct range read avoids extra spreadsheets.get() metadata read quota
        const response = await withRetry(() =>
          sheets.spreadsheets.values.get({
            spreadsheetId: SPREADSHEET_ID,
            range: `'${PRIZES_TAB_NAME}'!A1:F`,
          })
        );

        const allRows = response.data.values || [];
        if (allRows.length <= 1) {
          cachedPrizes = { prizes: [], fetchedAt: Date.now() };
          return [];
        }

        const headers = allRows[0] || [];
        const dataRows = allRows.slice(1);
        const { nameCol, valueCol, supporterCol, imageCol } =
          detectPrizeColumns(headers);

        const prizes: PrizeItem[] = dataRows
          .map((row) => ({
            name: String(row[nameCol] || "").trim(),
            value: String(row[valueCol] || "").trim(),
            supporter: String(row[supporterCol] || "").trim(),
            image: String(row[imageCol] || "").trim() || undefined,
          }))
          .filter((p) => p.name !== "");

        cachedPrizes = {
          prizes,
          fetchedAt: Date.now(),
        };
        return prizes;
      } catch (err) {
        if (cachedPrizes) {
          console.warn("Serving stale cachedPrizes due to Sheets rate limit");
          return cachedPrizes.prizes;
        }
        throw err;
      } finally {
        inFlightFetch = null;
      }
    })();

    const prizes = await inFlightFetch;
    return NextResponse.json({ prizes });
  } catch (error: unknown) {
    console.error("Get Prizes Error:", error);
    const message =
      error instanceof Error ? error.message : "Failed to load prizes";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}