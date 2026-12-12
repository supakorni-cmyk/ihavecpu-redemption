// app/api/event-verify/route.ts
import { google } from "googleapis";
import { NextResponse } from "next/server";

const SPREADSHEET_ID = process.env.GOOGLE_SHEET_ID_EVENT;
// Hardcoded tab name eliminates extra spreadsheets.get() read calls!
const SHEET_TITLE = "Form Responses";

type CachedSheetData = {
  allRows: string[][];
  fetchedAt: number;
};

let sheetCache: CachedSheetData | null = null;
let inFlightFetch: Promise<CachedSheetData> | null = null;

const CACHE_TTL_MS = 8000;      // 8-second cache for normal/poll reads
const MIN_REFRESH_GAP_MS = 3000; // Even with ?fresh=1, never hit Google Sheets more than once per 3s per container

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
    scopes: ["https://www.googleapis.com/auth/spreadsheets"],
  });

  return google.sheets({ version: "v4", auth });
}

async function getCachedSheetRows(
  sheets: ReturnType<typeof google.sheets>,
  forceRefresh = false
): Promise<CachedSheetData> {
  if (!SPREADSHEET_ID) {
    throw new Error("Missing GOOGLE_SHEET_ID_EVENT environment variable");
  }

  const now = Date.now();

  // 1. Return valid cache
  if (sheetCache) {
    const age = now - sheetCache.fetchedAt;
    if (!forceRefresh && age < CACHE_TTL_MS) {
      return sheetCache;
    }
    // Protect Google Sheets 60 reads/min quota even when ?fresh=1 is passed
    if (forceRefresh && age < MIN_REFRESH_GAP_MS) {
      return sheetCache;
    }
  }

  // 2. Deduplicate concurrent requests hitting the same container at the exact same moment
  if (inFlightFetch) {
    return inFlightFetch;
  }

  inFlightFetch = (async () => {
    try {
      const response = await withRetry(() =>
        sheets.spreadsheets.values.get({
          spreadsheetId: SPREADSHEET_ID,
          range: `'${SHEET_TITLE}'!A1:J`,
        })
      );

      sheetCache = {
        allRows: response.data.values || [],
        fetchedAt: Date.now(),
      };
      return sheetCache;
    } catch (err) {
      // If Google Sheets hits 429 Quota Exceeded, serve stale cache instead of failing staff check-in!
      if (sheetCache) {
        console.warn("Serving stale sheetCache due to Google Sheets rate limit");
        return sheetCache;
      }
      throw err;
    } finally {
      inFlightFetch = null;
    }
  })();

  return inFlightFetch;
}

function normalizePhone(raw: string): string {
  let digits = raw.replace(/\D/g, "");
  if (digits.startsWith("66") && digits.length >= 11) {
    digits = "0" + digits.slice(2);
  } else if (digits.length === 9 && !digits.startsWith("0")) {
    digits = "0" + digits;
  }
  return digits;
}

function normalizeName(raw: string): string {
  return raw.toLowerCase().replace(/\s+/g, " ").trim();
}

// LOOKUP ATTENDEE(S) BY EMAIL, NAME, OR PHONE NUMBER
export async function GET(req: Request) {
  try {
    const { searchParams } = new URL(req.url);
    const rawQuery = (
      searchParams.get("query") ||
      searchParams.get("email") ||
      ""
    ).trim();
    const forceFresh = searchParams.get("fresh") === "1";

    if (!rawQuery) {
      return NextResponse.json(
        { error: "Please provide an email, name, or phone number" },
        { status: 400 }
      );
    }

    const normalizedText = rawQuery.toLowerCase().replace(/\s+/g, " ");
    const normalizedQueryPhone = normalizePhone(rawQuery);
    const isPhoneSearch =
      !rawQuery.includes("@") &&
      normalizedQueryPhone.length >= 9 &&
      /^[\d\s\-+()]+$/.test(rawQuery);

    const sheets = await getSheetsInstance();
    const { allRows } = await getCachedSheetRows(sheets, forceFresh);

    const dataRows = allRows.slice(1);
    // Fixed column indexes: B(1): Name | E(4): Phone | F(5): Email | J(9): Claim Status
    const nameCol = 1;
    const phoneCol = 4;
    const emailCol = 5;
    const statusCol = 9;

    const claimedByName = new Map<
      string,
      Array<{ rowIndex: number; email: string; phone: string }>
    >();

    for (let i = 0; i < dataRows.length; i++) {
      const r = dataRows[i] || [];
      const status = String(r[statusCol] || "")
        .toUpperCase()
        .trim();
      if (status !== "CLAIMED") continue;

      const normName = normalizeName(String(r[nameCol] || ""));
      if (!normName) continue;

      const emailVal = String(r[emailCol] || "").toLowerCase().trim() || "N/A";
      const phoneVal = String(r[phoneCol] || "").trim() || "N/A";
      const existing = claimedByName.get(normName) || [];
      existing.push({ rowIndex: i + 2, email: emailVal, phone: phoneVal });
      claimedByName.set(normName, existing);
    }

    const matches: Array<{
      found: boolean;
      rowIndex: number;
      checkinId: string;
      email: string;
      name: string;
      phone: string;
      status: string;
      duplicateNameWarning: boolean;
      duplicateClaimedDetails: Array<{
        rowIndex: number;
        email: string;
        phone: string;
      }>;
    }> = [];

    for (let i = 0; i < dataRows.length; i++) {
      const row = dataRows[i] || [];

      const rawEmailCell =
        row[emailCol] ||
        row.find((cell) => typeof cell === "string" && cell.includes("@")) ||
        "";
      const rowEmail = String(rawEmailCell).toLowerCase().trim();
      const rowName = String(row[nameCol] || "").trim();
      const rowPhoneRaw = String(row[phoneCol] || "").trim();
      const rowPhoneNormalized = normalizePhone(rowPhoneRaw);

      let isMatch = false;

      if (rawQuery.includes("@")) {
        isMatch = rowEmail === normalizedText;
      } else if (isPhoneSearch) {
        isMatch =
          rowPhoneNormalized.length >= 9 &&
          rowPhoneNormalized === normalizedQueryPhone;
      } else {
        const normalizedRowName = normalizeName(rowName);
        isMatch =
          normalizedRowName.length > 0 &&
          (normalizedRowName === normalizedText ||
            normalizedRowName.includes(normalizedText));
      }

      if (isMatch) {
        const rowIndex = i + 2;
        const rawStatus = String(row[statusCol] || "")
          .toUpperCase()
          .trim();

        const normalizedStatus =
          rawStatus === "CLAIMED" ? "CLAIMED" : "NOT CLAIMED";

        const normName = normalizeName(rowName);
        const otherClaimedRows = (claimedByName.get(normName) || []).filter(
          (entry) => entry.rowIndex !== rowIndex
        );

        matches.push({
          found: true,
          rowIndex,
          checkinId: rowEmail || `row-${rowIndex}`,
          email: rowEmail || "N/A",
          name: rowName || "N/A",
          phone: rowPhoneRaw || "N/A",
          status: normalizedStatus,
          duplicateNameWarning:
            normalizedStatus !== "CLAIMED" && otherClaimedRows.length > 0,
          duplicateClaimedDetails: otherClaimedRows,
        });
      }
    }

    if (matches.length === 0) {
      return NextResponse.json({
        found: false,
        matches: [],
        message: "User registration not found.",
      });
    }

    matches.sort(
      (a, b) =>
        (b.status === "CLAIMED" ? 1 : 0) - (a.status === "CLAIMED" ? 1 : 0) ||
        b.rowIndex - a.rowIndex
    );

    const limitedMatches = matches.slice(0, 10);

    return NextResponse.json({
      ...limitedMatches[0],
      matches: limitedMatches,
    });
  } catch (error: unknown) {
    console.error("Event Lookup Error:", error);
    const message =
      error instanceof Error ? error.message : "Failed to lookup attendee";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

// MARK AS CLAIMED IN GOOGLE SHEETS (ZERO EXTRA READ CALLS!)
export async function POST(req: Request) {
  try {
    const body = await req.json();
    const { rowIndex, email } = body;

    if (!rowIndex) {
      return NextResponse.json(
        { error: "Row index is required" },
        { status: 400 }
      );
    }

    const sheets = await getSheetsInstance();

    // Direct write to Column J without calling getCachedSheetRows first (saves 1 read request!)
    await withRetry(() =>
      sheets.spreadsheets.values.update({
        spreadsheetId: SPREADSHEET_ID,
        range: `'${SHEET_TITLE}'!J${rowIndex}`,
        valueInputOption: "USER_ENTERED",
        requestBody: {
          values: [["CLAIMED"]],
        },
      })
    );

    // Update local cache if present
    if (sheetCache && sheetCache.allRows[rowIndex - 1]) {
      sheetCache.allRows[rowIndex - 1][9] = "CLAIMED";
    }

    const checkinId =
      email && email !== "N/A"
        ? String(email).toLowerCase().trim()
        : `row-${rowIndex}`;

    return NextResponse.json({
      success: true,
      checkinId,
      email: email || "N/A",
      message: "Marked as claimed successfully!",
    });
  } catch (error: unknown) {
    console.error("Event Claim Error:", error);
    const message =
      error instanceof Error ? error.message : "Failed to update claim status";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}