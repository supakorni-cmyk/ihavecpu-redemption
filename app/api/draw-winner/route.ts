// app/api/draw-winner/route.ts
import { google } from "googleapis";
import { NextResponse } from "next/server";
import { adminDb } from "@/lib/firebase-admin";
import { FieldValue } from "firebase-admin/firestore";
import crypto from "crypto";

const SPREADSHEET_ID = process.env.GOOGLE_SHEET_ID_EVENT;
const TARGET_GID = 1030331899;

const LIVE_STATE_COLLECTION = "live-event";
const LIVE_STATE_DOC = "current";
const WINNERS_COLLECTION = "lucky_draw_winners";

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
    // Read + Write scope so we can record WINNER (Col G) & PRIZE (Col H) in the sheet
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

// Exact mapping for your Form Responses sheet:
// B(1): Name | E(4): Phone | F(5): Email | G(6): WINNER | H(7): PRIZE | I(8): CHECK IN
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

  const winnerIdx = lowerHeaders.findIndex((h) => h === "winner" || h.includes("winner"));
  const prizeIdx = lowerHeaders.findIndex((h) => h === "prize" || h.includes("prize"));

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
    winnerCol: winnerIdx !== -1 ? winnerIdx : 6,   // Column G (WINNER)
    prizeCol: prizeIdx !== -1 ? prizeIdx : 7,      // Column H (PRIZE)
    checkinCol: checkinIdx !== -1 ? checkinIdx : 8 // Column I (CHECK IN)
  };
}

function maskPhone(raw: string): string {
  const digits = raw.replace(/\D/g, "");
  if (digits.length >= 9) {
    return `${digits.slice(0, 3)}-XXX-${digits.slice(-4)}`;
  }
  return raw ? "***" : "N/A";
}

export async function GET() {
  try {
    const [stateSnap, winnersSnap] = await Promise.all([
      adminDb.collection(LIVE_STATE_COLLECTION).doc(LIVE_STATE_DOC).get(),
      adminDb
        .collection(WINNERS_COLLECTION)
        .orderBy("drawnAt", "desc")
        .limit(50)
        .get(),
    ]);

    const winners = winnersSnap.docs.map((d) => ({
      id: d.id,
      ...d.data(),
    }));

    return NextResponse.json({
      state: stateSnap.exists ? stateSnap.data() : { isDrawing: false },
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
      winnerDocId,
      winnerRowIndex,
    } = body;

    const liveDocRef = adminDb
      .collection(LIVE_STATE_COLLECTION)
      .doc(LIVE_STATE_DOC);

    // 1. Start shuffling animation on stage screen
    if (action === "start-draw") {
      await liveDocRef.set(
        {
          isDrawing: true,
          prize,
          winner: null,
          winnerPhoneMasked: null,
          updatedAt: new Date().toISOString(),
        },
        { merge: true }
      );
      return NextResponse.json({ success: true, isDrawing: true });
    }

    // 2. Reset stage screen to idle
    if (action === "reset") {
      await liveDocRef.set(
        {
          isDrawing: false,
          winner: null,
          winnerPhoneMasked: null,
          updatedAt: new Date().toISOString(),
        },
        { merge: true }
      );
      return NextResponse.json({ success: true });
    }

    // 3. Mark drawn winner as ABSENT in both Firestore & Google Sheet (Cols G & H)
    if (action === "mark-absent") {
      if (winnerDocId) {
        await adminDb.collection(WINNERS_COLLECTION).doc(winnerDocId).update({
          status: "ABSENT",
          updatedAt: new Date().toISOString(),
        });
      }

      if (winnerRowIndex) {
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
      }

      await liveDocRef.set(
        {
          isDrawing: false,
          winner: null,
          winnerPhoneMasked: null,
          updatedAt: new Date().toISOString(),
        },
        { merge: true }
      );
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
    const { nameCol, phoneCol, emailCol, winnerCol, prizeCol, checkinCol } =
      detectColumnIndexes(headers);

    // Filter eligible pool:
    // - Column I (CHECK IN) === "CLAIMED"
    // - Column G (WINNER) is not already marked "WINNER" (unless allowRepeatWinners is true)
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
          email: String(row[emailCol] || "").toLowerCase().trim() || "N/A",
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
      await liveDocRef.set(
        { isDrawing: false, updatedAt: new Date().toISOString() },
        { merge: true }
      );
      return NextResponse.json(
        {
          error:
            "ไม่พบรายชื่อผู้เข้าร่วมที่เช็คอินแล้ว (CHECK IN) และยังไม่เคยได้รับรางวัล",
        },
        { status: 400 }
      );
    }

    // Cryptographically random winner selection
    const randomIndex = crypto.randomInt(0, eligibleCandidates.length);
    const selected = eligibleCandidates[randomIndex];
    const maskedPhone = maskPhone(selected.phone);
    const drawnAt = new Date().toISOString();

    const winnerColLetter = indexToColumnLetter(winnerCol); // Column G
    const prizeColLetter = indexToColumnLetter(prizeCol);   // Column H
    const winnerRef = adminDb.collection(WINNERS_COLLECTION).doc();

    // Update Google Sheet (Cols G & H), Firestore winner log, and live stage state
    await Promise.all([
      sheets.spreadsheets.values.update({
        spreadsheetId: SPREADSHEET_ID,
        range: `'${sheetTitle}'!${winnerColLetter}${selected.rowIndex}:${prizeColLetter}${selected.rowIndex}`,
        valueInputOption: "USER_ENTERED",
        requestBody: {
          values: [["WINNER", prize]],
        },
      }),
      winnerRef.set({
        rowIndex: selected.rowIndex,
        name: selected.name,
        email: selected.email,
        phone: selected.phone,
        phoneMasked: maskedPhone,
        prize,
        status: "WON",
        drawnAt,
        createdAt: FieldValue.serverTimestamp(),
      }),
      liveDocRef.set(
        {
          isDrawing: false,
          winner: selected.name,
          winnerPhoneMasked: maskedPhone,
          winnerRowIndex: selected.rowIndex,
          winnerDocId: winnerRef.id,
          prize,
          drawnAt,
          updatedAt: drawnAt,
        },
        { merge: true }
      ),
    ]);

    return NextResponse.json({
      success: true,
      winner: selected.name,
      winnerPhoneMasked: maskedPhone,
      winnerRowIndex: selected.rowIndex,
      winnerDocId: winnerRef.id,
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