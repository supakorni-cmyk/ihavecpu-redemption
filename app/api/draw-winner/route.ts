// app/api/draw-winner/route.ts
import { google } from "googleapis";
import { NextResponse } from "next/server";
import crypto from "crypto";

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

export async function POST(req: Request) {
  try {
    const body = await req.json();
    const {
      action = "draw",
      prize = "Lucky Draw Prize",
      allowRepeatWinners = false,
      grandPrizeMode = false,
      count = 1,
      winnerRowIndex,
    } = body;

    // Handle non-draw actions cleanly with defined fields (never undefined)
    if (action === "start-draw" || action === "reset") {
      return NextResponse.json({
        success: true,
        currentWinners: [],
        winners: [],
        winner: null,
        prize,
      });
    }

    if (action === "mark-absent" && winnerRowIndex) {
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
        range: `'${sheetTitle}'!${startCol}${winnerRowIndex}:${endCol}${winnerRowIndex}`,
        valueInputOption: "USER_ENTERED",
        requestBody: {
          values: [["ABSENT", `${prize} (ABSENT)`]],
        },
      });

      return NextResponse.json({
        success: true,
        currentWinners: [],
        winners: [],
        winner: null,
      });
    }

    // Draw verified ("CLAIMED") winner(s) from Google Sheet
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

    const allowRepeat = Boolean(allowRepeatWinners || grandPrizeMode);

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
          (allowRepeat || !c.alreadyWon)
      );

    if (eligibleCandidates.length === 0) {
      return NextResponse.json(
        {
          error:
            "ไม่พบรายชื่อผู้เข้าร่วมที่เช็คอินแล้ว (CHECK IN) และยังไม่เคยได้รับรางวัล",
        },
        { status: 400 }
      );
    }

    // Pick `drawCount` unique winners from eligible pool
    const drawCount = Math.min(
      Math.max(1, Number(count) || 1),
      eligibleCandidates.length
    );
    const pool = [...eligibleCandidates];
    const selectedWinners: typeof eligibleCandidates = [];

    for (let i = 0; i < drawCount; i++) {
      const idx = crypto.randomInt(0, pool.length);
      selectedWinners.push(pool[idx]);
      pool.splice(idx, 1);
    }

    const winnerColLetter = indexToColumnLetter(winnerCol); // Column G
    const prizeColLetter = indexToColumnLetter(prizeCol);   // Column H

    // Write WINNER (Col G) & PRIZE (Col H) to Google Sheet for each drawn winner
    await Promise.all(
      selectedWinners.map((w) =>
        sheets.spreadsheets.values.update({
          spreadsheetId: SPREADSHEET_ID,
          range: `'${sheetTitle}'!${winnerColLetter}${w.rowIndex}:${prizeColLetter}${w.rowIndex}`,
          valueInputOption: "USER_ENTERED",
          requestBody: {
            values: [["WINNER", prize]],
          },
        })
      )
    );

    const winnerNames = selectedWinners.map((w) => w.name);
    const primary = selectedWinners[0];

    return NextResponse.json({
      success: true,
      // Both array & singular keys so frontend setDoc() never receives undefined
      currentWinners: winnerNames,
      winners: winnerNames,
      winner: primary.name,
      winnerPhoneMasked: maskPhone(primary.phone),
      winnerRowIndex: primary.rowIndex,
      prize,
      remainingPool: eligibleCandidates.length - selectedWinners.length,
    });
  } catch (error: unknown) {
    console.error("Draw Winner Error:", error);
    const message =
      error instanceof Error ? error.message : "Failed to draw winner";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}