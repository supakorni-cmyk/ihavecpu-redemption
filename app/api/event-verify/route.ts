// app/api/event-verify/route.ts
import { google } from "googleapis";
import { NextResponse } from "next/server";
import { db } from "@/lib/firebase";
import { doc, setDoc } from "firebase/firestore";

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

// Exponential backoff wrapper for Google Sheets 429 rate-limits / transient 503s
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
    throw new Error("Missing GOOGLE_SHEET_ID environment variable");
  }

  const meta = await withRetry(() =>
    sheets.spreadsheets.get({
      spreadsheetId: SPREADSHEET_ID,
      fields: "sheets.properties(sheetId,title)",
    })
  );

  const allSheets = meta.data.sheets || [];
  const matchedSheet =
    allSheets.find((s) => s.properties?.sheetId === TARGET_GID) || allSheets[0];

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
      range: `'${sheetTitle}'!A1:Z`,
    })
  );

  sheetCache = {
    sheetTitle,
    allRows: response.data.values || [],
    fetchedAt: now,
  };
  return sheetCache;
}

function detectColumnIndexes(headers: string[]) {
  const lowerHeaders = headers.map((h) => (h || "").toLowerCase().trim());

  const nameIdx = lowerHeaders.findIndex(
    (h) =>
      (h.includes("name") || h.includes("ชื่อ")) &&
      !h.includes("nickname") &&
      !h.includes("ชื่อเล่น")
  );

  const phoneIdx = lowerHeaders.findIndex(
    (h) =>
      h.includes("phone") ||
      h.includes("tel") ||
      h.includes("mobile") ||
      h.includes("เบอร์") ||
      h.includes("โทร")
  );

  const statusIdx = lowerHeaders.findIndex(
    (h) => h.includes("status") || h.includes("claim") || h.includes("สถานะ")
  );

  return {
    nameCol: nameIdx !== -1 ? nameIdx : 1,
    phoneCol: phoneIdx !== -1 ? phoneIdx : 3,
    statusCol: statusIdx !== -1 ? statusIdx : 10,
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

// LOOKUP ATTENDEE(S) BY EMAIL, NAME, OR PHONE NUMBER
export async function GET(req: Request) {
  try {
    const { searchParams } = new URL(req.url);
    const rawQuery = (
      searchParams.get("query") ||
      searchParams.get("email") ||
      ""
    ).trim();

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
    const { allRows } = await getCachedSheetRows(sheets);

    const headers = allRows[0] || [];
    const dataRows = allRows.slice(1);
    const { nameCol, phoneCol, statusCol } = detectColumnIndexes(headers);

    const matches: Array<{
      found: boolean;
      rowIndex: number;
      checkinId: string;
      email: string;
      name: string;
      phone: string;
      status: string;
    }> = [];

    for (let i = 0; i < dataRows.length; i++) {
      const row = dataRows[i] || [];

      const emailCell = row.find(
        (cell) => typeof cell === "string" && cell.includes("@")
      );
      const rowEmail = emailCell?.toLowerCase().trim() || "";
      const rowName = String(row[nameCol] || row[1] || "").trim();
      const rowPhoneRaw = String(row[phoneCol] || "").trim();
      const rowPhoneNormalized = normalizePhone(rowPhoneRaw);

      let isMatch = false;

      if (rawQuery.includes("@")) {
        isMatch = rowEmail === normalizedText;
      } else if (isPhoneSearch) {
        isMatch =
          (rowPhoneNormalized.length >= 9 &&
            rowPhoneNormalized === normalizedQueryPhone) ||
          row.some((cell) => {
            const cellStr = String(cell || "");
            return (
              !cellStr.includes("@") &&
              /^[\d\s\-+()]+$/.test(cellStr) &&
              normalizePhone(cellStr) === normalizedQueryPhone
            );
          });
      } else {
        const normalizedRowName = rowName.toLowerCase().replace(/\s+/g, " ");
        isMatch =
          normalizedRowName.length > 0 &&
          (normalizedRowName === normalizedText ||
            normalizedRowName.includes(normalizedText));
      }

      if (isMatch) {
        const rowIndex = i + 2;
        matches.push({
          found: true,
          rowIndex,
          checkinId: rowEmail || `row-${rowIndex}`,
          email: rowEmail || "N/A",
          name: rowName || "N/A",
          phone: rowPhoneRaw || "N/A",
          status: row[statusCol] || "NOT CLAIMED",
        });

        if (rawQuery.includes("@") || isPhoneSearch || matches.length >= 10) {
          break;
        }
      }
    }

    if (matches.length === 0) {
      return NextResponse.json({
        found: false,
        matches: [],
        message: "User registration not found.",
      });
    }

    return NextResponse.json({
      ...matches[0],
      matches,
    });
  } catch (error: unknown) {
    console.error("Event Lookup Error:", error);
    const message =
      error instanceof Error ? error.message : "Failed to lookup attendee";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

// MARK AS CLAIMED & NOTIFY USER SCREEN
export async function POST(req: Request) {
  try {
    const body = await req.json();
    const { rowIndex } = body;
    let resolvedEmail: string | undefined = body.email;
    let resolvedName: string | undefined = body.name;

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
    const { nameCol, statusCol } = detectColumnIndexes(headers);
    const statusColLetter = indexToColumnLetter(statusCol);

    if (!resolvedEmail || resolvedEmail === "N/A") {
      const emailCell = targetRow.find(
        (cell) => typeof cell === "string" && cell.includes("@")
      );
      if (emailCell) resolvedEmail = emailCell.trim();
    }
    if (!resolvedName || resolvedName === "N/A") {
      resolvedName =
        targetRow[nameCol] || targetRow[1] || targetRow[2] || "Attendee";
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

    // 2. Immediately update in-memory cache so other staff lanes see "CLAIMED" right away
    if (sheetCache && sheetCache.allRows[rowIndex - 1]) {
      sheetCache.allRows[rowIndex - 1][statusCol] = "CLAIMED";
    }

    // 3. Push real-time update to Firestore
    const checkinId =
      resolvedEmail && resolvedEmail !== "N/A"
        ? resolvedEmail.toLowerCase().trim()
        : `row-${rowIndex}`;

    try {
      await setDoc(
        doc(db, "checkins", checkinId),
        {
          checkinId,
          email: resolvedEmail || "N/A",
          name: resolvedName || "Attendee",
          status: "CLAIMED",
          verifiedAt: new Date().toISOString(),
        },
        { merge: true }
      );
    } catch (firestoreErr) {
      console.error("Firestore sync warning:", firestoreErr);
    }

    return NextResponse.json({
      success: true,
      checkinId,
      email: resolvedEmail,
      message: "Marked as claimed successfully!",
    });
  } catch (error: unknown) {
    console.error("Event Claim Error:", error);
    const message =
      error instanceof Error ? error.message : "Failed to update claim status";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}