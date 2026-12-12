// app/api/get-participants/route.ts
import { google } from "googleapis";
import { NextResponse } from "next/server";

const SPREADSHEET_ID = process.env.GOOGLE_SHEET_ID_EVENT;
// Direct tab name eliminates extra spreadsheets.get() read requests
const SHEET_TITLE = "Form Responses";

let cachedPool: {
  participants: string[];
  totalVerified: number;
  fetchedAt: number;
} | null = null;
let inFlightFetch: Promise<{
  participants: string[];
  totalVerified: number;
  fetchedAt: number;
}> | null = null;

const CACHE_TTL_MS = 30000; // 30 seconds (max 2 reads/minute)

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

export async function GET() {
  try {
    if (!SPREADSHEET_ID) {
      return NextResponse.json(
        { error: "Missing GOOGLE_SHEET_ID_EVENT environment variable" },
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

    if (inFlightFetch) {
      const result = await inFlightFetch;
      return NextResponse.json({
        participants: result.participants,
        totalVerified: result.totalVerified,
        count: result.totalVerified,
      });
    }

    inFlightFetch = (async () => {
      try {
        const sheets = await getSheetsInstance();
        const response = await withRetry(() =>
          sheets.spreadsheets.values.get({
            spreadsheetId: SPREADSHEET_ID,
            range: `'${SHEET_TITLE}'!A2:J`,
          })
        );

        const dataRows = response.data.values || [];

        // Track names that already won in Column H (index 7)
        const alreadyWonNames = new Set<string>();
        for (const row of dataRows) {
          const normName = String(row[1] || "")
            .toLowerCase()
            .replace(/\s+/g, " ")
            .trim();
          const winnerVal = String(row[7] || "")
            .toLowerCase()
            .trim();
          if (normName && winnerVal.includes("winner")) {
            alreadyWonNames.add(normName);
          }
        }

        // Filter rows with "CLAIMED" in Column J (index 9), deduplicated by normalized name
        const seenNames = new Set<string>();
        const uniqueParticipants: string[] = [];

        for (const row of dataRows) {
          const rawName = String(row[1] || "").trim();
          const normName = rawName.toLowerCase().replace(/\s+/g, " ");
          const status = String(row[9] || "")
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
          fetchedAt: Date.now(),
        };
        return cachedPool;
      } catch (err) {
        if (cachedPool) {
          console.warn("Serving stale cachedPool due to Sheets rate limit");
          return cachedPool;
        }
        throw err;
      } finally {
        inFlightFetch = null;
      }
    })();

    const pool = await inFlightFetch;

    return NextResponse.json({
      participants: pool.participants,
      totalVerified: pool.totalVerified,
      count: pool.totalVerified,
    });
  } catch (error: unknown) {
    console.error("Get Verified Participants Error:", error);
    const message =
      error instanceof Error ? error.message : "Failed to load participants";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}