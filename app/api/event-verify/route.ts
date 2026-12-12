// app/api/event-verify/route.ts
import { google } from "googleapis";
import { NextResponse } from "next/server";

const SPREADSHEET_ID = process.env.GOOGLE_SHEET_ID_EVENT;
const TARGET_GID = 1030331899;

// 5-second in-memory cache to protect Google Sheets read quotas across 5 staff lanes
type CachedSheetData = {
  sheetTitle: string;
  allRows: string[][];
  fetchedAt: number;
};

let sheetCache: CachedSheetData | null = null;
const CACHE_TTL_MS = 5000;

async function withRetry<T>(fn: () => Promise<T>, maxRetries = 4): Promise<T> {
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
    scopes: ["https://www.googleapis.com/auth/spreadsheets"],
  });

  return google.sheets({ version: "v4", auth });
}

function indexToColumnLetter(index: number): string {
  let letter = "";
  let temp = index;
  while (temp >= 0) {
    letter = String.fromCharCode((temp % 26) + 65) + letter;
    temp = Math.floor(temp / 26) - 1;
  }
  return letter;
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

async function getCachedSheetRows(
  sheets: ReturnType<typeof google.sheets>,
  forceRefresh = false
): Promise<CachedSheetData> {
  const now = Date.now();
  if (!forceRefresh && sheetCache && now - sheetCache.fetchedAt < CACHE_TTL_MS) {
    return sheetCache;
  }

  const sheetTitle = sheetCache?.sheetTitle || (await resolveSheetTitle(sheets));
  const response = await withRetry(() =>
    sheets.spreadsheets.values.get({
      spreadsheetId: SPREADSHEET_ID,
      range: `'${sheetTitle}'!A1:J`,
    })
  );

  sheetCache = {
    sheetTitle,
    allRows: response.data.values || [],
    fetchedAt: now,
  };
  return sheetCache;
}

// Column mapping matching Form Responses & draw-winner/route.ts:
// B(1): Name | E(4): Phone | F(5): Email | H(7): Winner | I(8): Prize | J(9): Claim Status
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
    phoneCol: 4,                                  // Column E
    emailCol: 5,                                  // Column F
    statusCol: checkinIdx !== -1 ? checkinIdx : 9 // Column J (index 9)
  };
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

    const headers = allRows[0] || [];
    const dataRows = allRows.slice(1);
    const { nameCol, phoneCol, emailCol, statusCol } =
      detectColumnIndexes(headers);

    // Pre-index all rows already marked "CLAIMED" by normalized full name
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

    // Prioritize CLAIMED rows first, then latest submission (highest rowIndex)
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

// MARK AS CLAIMED IN GOOGLE SHEETS (ZERO FIREBASE)
export async function POST(req: Request) {
  try {
    const body = await req.json();
    const { rowIndex } = body;

    if (!rowIndex) {
      return NextResponse.json(
        { error: "Row index is required" },
        { status: 400 }
      );
    }

    const sheets = await getSheetsInstance();
    const cached = await getCachedSheetRows(sheets);
    const { sheetTitle, allRows } = cached;

    const headers = allRows[0] || [];
    const targetRow = allRows[rowIndex - 1] || [];
    const { emailCol, statusCol } = detectColumnIndexes(headers);
    const statusColLetter = indexToColumnLetter(statusCol); // Column J

    let resolvedEmail: string | undefined = body.email;
    if (!resolvedEmail || resolvedEmail === "N/A") {
      const emailCell =
        targetRow[emailCol] ||
        targetRow.find(
          (cell) => typeof cell === "string" && cell.includes("@")
        );
      if (emailCell) resolvedEmail = String(emailCell).trim();
    }

    // 1. Update Google Sheets with automatic retry protection
    await withRetry(() =>
      sheets.spreadsheets.values.update({
        spreadsheetId: SPREADSHEET_ID,
        range: `'${sheetTitle}'!${statusColLetter}${rowIndex}`,
        valueInputOption: "USER_ENTERED",
        requestBody: {
          values: [["CLAIMED"]],
        },
      })
    );

    // 2. Immediately update in-memory cache so all 5 staff lanes & attendee polls see "CLAIMED" right away
    if (sheetCache && sheetCache.allRows[rowIndex - 1]) {
      sheetCache.allRows[rowIndex - 1][statusCol] = "CLAIMED";
    }

    const checkinId =
      resolvedEmail && resolvedEmail !== "N/A"
        ? resolvedEmail.toLowerCase().trim()
        : `row-${rowIndex}`;

    return NextResponse.json({
      success: true,
      checkinId,
      email: resolvedEmail || "N/A",
      message: "Marked as claimed successfully!",
    });
  } catch (error: unknown) {
    console.error("Event Claim Error:", error);
    const message =
      error instanceof Error ? error.message : "Failed to update claim status";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}