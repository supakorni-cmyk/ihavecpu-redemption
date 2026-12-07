// app/api/draw-winner/route.ts
import { google } from "googleapis";
import { NextResponse } from "next/server";
import crypto from "crypto";

const SPREADSHEET_ID = process.env.GOOGLE_SHEET_ID_EVENT;
const TARGET_GID = 1030331899;

// Server-side live stage state (replaces Firestore)
type LiveDrawState = {
  isDrawing: boolean;
  winner: string | null;
  winnerPhoneMasked: string | null;
  winnerRowIndex: number | null;
  prize: string;
  drawnAt: string | null;
  updatedAt: string;
};

let liveDrawState: LiveDrawState = {
  isDrawing: false,
  winner: null,
  winnerPhoneMasked: null,
  winnerRowIndex: null,
  prize: "Lucky Draw Prize",
  drawnAt: null,
  updatedAt: new Date().toISOString(),
};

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

  const meta = await sheets.spreadsheets.get({
    spreadsheetId: SPREADSHEET_ID,
    fields: "sheets.properties(sheetId,title)",
  });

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

  const phoneIdx = lowerHeaders.findIndex(
    (h) =>
      h.includes("phone") ||
      h.includes("tel") ||
      h.includes("mobile") ||
      h.includes("เบอร์") ||
      h.includes("โทร")
  );

  const emailIdx = lowerHeaders.findIndex(
    (h) => h.includes("email") || h.includes("e-mail") || h.includes("อีเมล")
  );

  const winnerIdx = lowerHeaders.findIndex((h) => h.includes("winner"));
  const prizeIdx = lowerHeaders.findIndex((h) => h.includes("prize"));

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
    phoneCol: phoneIdx !== -1 ? phoneIdx : 4,      // Column E
    emailCol: emailIdx !== -1 ? emailIdx : 5,      // Column F
    winnerCol: winnerIdx !== -1 ? winnerIdx : 6,   // Column G
    prizeCol: prizeIdx !== -1 ? prizeIdx : 7,      // Column H
    checkinCol: checkinIdx !== -1 ? checkinIdx : 8 // Column I
  };
}

function maskPhone(raw: string): string {
  const digits = raw.replace(/\D/g, "");
  if (digits.length >= 9) {
    return `${digits.slice(0, 3)}-XXX-${digits.slice(-4)}`;
  }
  return raw ? "***" : "N/A";
}

// GET current live stage state & past winners directly from Google Sheets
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
    const { nameCol, phoneCol, winnerCol, prizeCol } =
      detectColumnIndexes(headers);

    const winners = dataRows
      .map((row, idx) => {
        const winnerStatus = String(row[winnerCol] || "")
          .toUpperCase()
          .trim();
        if (winnerStatus !== "WINNER" && winnerStatus !== "ABSENT") return null;

        return {
          id: `row-${idx + 2}`,
          rowIndex: idx + 2,
          name: String(row[nameCol] || "").trim(),
          phoneMasked: maskPhone(String(row[phoneCol] || "")),
          prize: String(row[prizeCol] || "").trim(),
          status: winnerStatus,
        };
      })
      .filter(Boolean);

    return NextResponse.json({
      state: liveDrawState,
      ...liveDrawState,
      winners,
    });
  } catch (error: unknown) {
    console.error("Get Draw State Error:", error);
    const message =
      error instanceof Error ? error.message : "Failed to load draw state";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

export async function POST(req: Request) {
  try {
    const body = await req.json();
    const {
      action = "draw",
      prize = "Lucky Draw Prize",
      allowRepeatWinners = false,
      winnerRowIndex,
    } = body;

    // 1. Start shuffling animation on stage screen
    if (action === "start-draw") {
      liveDrawState = {
        isDrawing: true,
        winner: null,
        winnerPhoneMasked: null,
        winnerRowIndex: null,
        prize,
        drawnAt: null,
        updatedAt: new Date().toISOString(),
      };
      return NextResponse.json({ success: true, ...liveDrawState });
    }

    // 2. Reset TV stage screen
    if (action === "reset") {
      liveDrawState = {
        isDrawing: false,
        winner: null,
        winnerPhoneMasked: null,
        winnerRowIndex: null,
        prize: liveDrawState.prize,
        drawnAt: null,
        updatedAt: new Date().toISOString(),
      };
      return NextResponse.json({ success: true, ...liveDrawState });
    }

    // 3. Mark drawn winner as ABSENT in Google Sheet (Cols G & H)
    if (action === "mark-absent") {
      const targetRow = winnerRowIndex || liveDrawState.winnerRowIndex;
      if (targetRow) {
        const sheets = await getSheetsInstance();
        const sheetTitle = await resolveSheetTitle(sheets);
        const headerRes = await sheets.spreadsheets.values.get({
          spreadsheetId: SPREADSHEET_ID,
          range: `'${sheetTitle}'!A1:Z1`,
        });
        const { winnerCol, prizeCol } = detectColumnIndexes(
          headerRes.data.values?.[0] || []
        );
        const startCol = indexToColumnLetter(winnerCol);
        const endCol = indexToColumnLetter(prizeCol);

        await sheets.spreadsheets.values.update({
          spreadsheetId: SPREADSHEET_ID,
          range: `'${sheetTitle}'!${startCol}${targetRow}:${endCol}${targetRow}`,
          valueInputOption: "USER_ENTERED",
          requestBody: {
            values: [["ABSENT", `${liveDrawState.prize} (ABSENT)`]],
          },
        });
      }

      liveDrawState = {
        isDrawing: false,
        winner: null,
        winnerPhoneMasked: null,
        winnerRowIndex: null,
        prize: liveDrawState.prize,
        drawnAt: null,
        updatedAt: new Date().toISOString(),
      };
      return NextResponse.json({ success: true, status: "ABSENT" });
    }

    // 4. Draw a verified ("CLAIMED") winner from Google Sheet
    const sheets = await getSheetsInstance();
    const sheetTitle = await resolveSheetTitle(sheets);
    const response = await sheets.spreadsheets.values.get({
      spreadsheetId: SPREADSHEET_ID,
      range: `'${sheetTitle}'!A1:Z`,
    });

    const allRows = response.data.values || [];
    const headers = allRows[0] || [];
    const dataRows = allRows.slice(1);
    const { nameCol, phoneCol, winnerCol, prizeCol, checkinCol } =
      detectColumnIndexes(headers);

    const eligibleCandidates = dataRows
      .map((row, idx) => {
        const rowIndex = idx + 2;
        const checkinVal = String(row[checkinCol] || "")
          .toUpperCase()
          .trim();
        const winnerVal = String(row[winnerCol] || "")
          .toUpperCase()
          .trim();

        return {
          rowIndex,
          name: String(row[nameCol] || "").trim(),
          phone: String(row[phoneCol] || "").trim(),
          isCheckedIn:
            checkinVal === "CLAIMED" ||
            checkinVal === "CHECKED IN" ||
            checkinVal === "YES",
          alreadyWon: winnerVal === "WINNER",
        };
      })
      .filter(
        (c) =>
          c.isCheckedIn &&
          c.name !== "" &&
          (allowRepeatWinners || !c.alreadyWon)
      );

    if (eligibleCandidates.length === 0) {
      liveDrawState.isDrawing = false;
      return NextResponse.json(
        {
          error:
            "ไม่พบรายชื่อผู้เข้าร่วมที่เช็คอินแล้ว (CHECK IN) และยังไม่เคยได้รับรางวัล",
        },
        { status: 400 }
      );
    }

    const randomIndex = crypto.randomInt(0, eligibleCandidates.length);
    const selected = eligibleCandidates[randomIndex];
    const maskedPhone = maskPhone(selected.phone);
    const drawnAt = new Date().toISOString();

    const winnerColLetter = indexToColumnLetter(winnerCol); // Column G
    const prizeColLetter = indexToColumnLetter(prizeCol);   // Column H

    // Record WINNER (Col G) & PRIZE (Col H) in Google Sheet
    await sheets.spreadsheets.values.update({
      spreadsheetId: SPREADSHEET_ID,
      range: `'${sheetTitle}'!${winnerColLetter}${selected.rowIndex}:${prizeColLetter}${selected.rowIndex}`,
      valueInputOption: "USER_ENTERED",
      requestBody: {
        values: [["WINNER", prize]],
      },
    });

    liveDrawState = {
      isDrawing: false,
      winner: selected.name,
      winnerPhoneMasked: maskedPhone,
      winnerRowIndex: selected.rowIndex,
      prize,
      drawnAt,
      updatedAt: drawnAt,
    };

    return NextResponse.json({
      success: true,
      winner: selected.name,
      winnerPhoneMasked: maskedPhone,
      winnerRowIndex: selected.rowIndex,
      prize,
      remainingPool: eligibleCandidates.length - 1,
    });
  } catch (error: unknown) {
    console.error("Draw Winner Error:", error);
    const message =
      error instanceof Error ? error.message : "Failed to draw winner";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}