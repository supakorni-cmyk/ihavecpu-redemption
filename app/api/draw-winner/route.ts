// app/api/draw-winner/route.ts
import { google } from "googleapis";
import { NextResponse } from "next/server";
import { adminDb } from "@/lib/firebase-admin";
import { FieldValue } from "firebase-admin/firestore";
import crypto from "crypto";

const SPREADSHEET_ID =
  process.env.GOOGLE_SHEET_ID_EVENT || process.env.GOOGLE_SHEET_ID;
const TARGET_GID = 1030331899;

// Firestore collection & live stage state document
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
    scopes: ["https://www.googleapis.com/auth/spreadsheets.readonly"],
  });

  return google.sheets({ version: "v4", auth });
}

async function resolveSheetTitle(sheets: ReturnType<typeof google.sheets>) {
  if (!SPREADSHEET_ID) {
    throw new Error(
      "Missing GOOGLE_SHEET_ID_EVENT or GOOGLE_SHEET_ID environment variable"
    );
  }

  const meta = await sheets.spreadsheets.get({
    spreadsheetId: SPREADSHEET_ID,
    fields: "sheets.properties(sheetId,title)",
  });

  const allSheets = meta.data.sheets || [];
  const matchedSheet =
    allSheets.find((s) => s.properties?.sheetId === TARGET_GID) || allSheets[0];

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

  const statusIdx = lowerHeaders.findIndex(
    (h) => h.includes("status") || h.includes("claim") || h.includes("สถานะ")
  );

  return {
    nameCol: nameIdx !== -1 ? nameIdx : 1,
    phoneCol: phoneIdx !== -1 ? phoneIdx : 3,
    statusCol: statusIdx !== -1 ? statusIdx : 10,
  };
}

// Mask phone number for public stage screen (e.g., 0812345678 -> 081-XXX-5678)
function maskPhone(raw: string): string {
  const digits = raw.replace(/\D/g, "");
  if (digits.length >= 9) {
    return `${digits.slice(0, 3)}-XXX-${digits.slice(-4)}`;
  }
  return raw ? "***" : "N/A";
}

// GET current live draw state & past winners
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

// POST trigger spin, draw verified winner, mark absent, or reset stage
export async function POST(req: Request) {
  try {
    const body = await req.json();
    const {
      action = "draw",
      prize = "Lucky Draw Prize",
      allowRepeatWinners = false,
      winnerDocId,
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

    // 3. Mark drawn winner as absent (voids win so they don't count as claimed)
    if (action === "mark-absent" && winnerDocId) {
      await adminDb.collection(WINNERS_COLLECTION).doc(winnerDocId).update({
        status: "ABSENT",
        updatedAt: new Date().toISOString(),
      });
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

    // 4. Pick a verified ("CLAIMED") winner
    const [sheets, previousWinnersSnap] = await Promise.all([
      getSheetsInstance(),
      adminDb.collection(WINNERS_COLLECTION).get(),
    ]);

    const sheetTitle = await resolveSheetTitle(sheets);
    const response = await sheets.spreadsheets.values.get({
      spreadsheetId: SPREADSHEET_ID,
      range: `'${sheetTitle}'!A1:Z`,
    });

    const allRows = response.data.values || [];
    const headers = allRows[0] || [];
    const dataRows = allRows.slice(1);
    const { nameCol, phoneCol, statusCol } = detectColumnIndexes(headers);

    // Track rowIndexes that already won a prize (excluding ABSENT re-draws)
    const excludedRowIndexes = new Set<number>();
    if (!allowRepeatWinners) {
      previousWinnersSnap.forEach((docSnap) => {
        const w = docSnap.data();
        if (w.status !== "ABSENT" && typeof w.rowIndex === "number") {
          excludedRowIndexes.add(w.rowIndex);
        }
      });
    }

    // Build eligible pool: MUST have status === "CLAIMED"
    const eligibleCandidates = dataRows
      .map((row, idx) => {
        const rowIndex = idx + 2;
        const emailCell = row.find(
          (cell) => typeof cell === "string" && cell.includes("@")
        );
        return {
          rowIndex,
          name: String(row[nameCol] || row[1] || "").trim(),
          email: emailCell?.toLowerCase().trim() || "N/A",
          phone: String(row[phoneCol] || "").trim(),
          status: String(row[statusCol] || "")
            .toUpperCase()
            .trim(),
        };
      })
      .filter(
        (c) =>
          c.status === "CLAIMED" &&
          c.name !== "" &&
          !excludedRowIndexes.has(c.rowIndex)
      );

    if (eligibleCandidates.length === 0) {
      await liveDocRef.set(
        { isDrawing: false, updatedAt: new Date().toISOString() },
        { merge: true }
      );
      return NextResponse.json(
        {
          error:
            "ไม่พบรายชื่อผู้เข้าร่วมที่ยืนยันสิทธิ์ (CLAIMED) และยังไม่เคยได้รับรางวัล",
        },
        { status: 400 }
      );
    }

    // Cryptographically unbiased random selection
    const randomIndex = crypto.randomInt(0, eligibleCandidates.length);
    const selected = eligibleCandidates[randomIndex];
    const maskedPhone = maskPhone(selected.phone);
    const drawnAt = new Date().toISOString();

    // Save winner record & update live stage screen simultaneously
    const winnerRef = adminDb.collection(WINNERS_COLLECTION).doc();
    await Promise.all([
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