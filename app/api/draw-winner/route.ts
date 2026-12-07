// app/api/draw-winner/route.ts
import { google } from "googleapis";
import { NextResponse } from "next/server";
import crypto from "crypto";

export async function POST(req: Request) {
  try {
    let qty = 1;
    let prizeName = "Unknown Prize";
    let allowRepeatWinners = false;

    try {
      const body = await req.json();
      if (body.qty && typeof body.qty === "number" && body.qty > 0) {
        qty = body.qty;
      } else if (body.count && typeof body.count === "number" && body.count > 0) {
        qty = body.count;
      }

      if (body.prizeName) {
        prizeName = String(body.prizeName).trim();
      } else if (body.prize) {
        prizeName = String(body.prize).trim();
      }

      if (body.allowRepeatWinners || body.grandPrizeMode) {
        allowRepeatWinners = true;
      }
    } catch {
      // Ignore if no JSON body is passed
    }

    const spreadsheetId = process.env.GOOGLE_SHEET_ID_EVENT;
    if (!spreadsheetId) {
      return NextResponse.json(
        { error: "Missing GOOGLE_SHEET_ID_EVENT environment variable" },
        { status: 500 }
      );
    }

    const auth = new google.auth.GoogleAuth({
      credentials: {
        client_email: process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL,
        private_key: process.env.GOOGLE_PRIVATE_KEY?.replace(/\\n/g, "\n").replace(/^"|"$/g, ""),
      },
      scopes: ["https://www.googleapis.com/auth/spreadsheets"],
    });

    const sheets = google.sheets({ version: "v4", auth });

    // Read columns A through J from 'Form Responses'
    // Index mapping: B=1 (Name), H=7 (Winner Status), I=8 (Prize), J=9 (Claim Status)
    const response = await sheets.spreadsheets.values.get({
      spreadsheetId,
      range: "'Form Responses'!A2:J",
    });

    const rows = response.data.values || [];
    const availableParticipants: Array<{ rowIndex: number; name: string }> = [];

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i] || [];
      const name = String(row[1] || "").trim();          // Column B
      const winnerStatus = String(row[7] || "").trim();  // Column H
      const claimStatus = String(row[9] || "").trim();   // Column J

      const isClaimed = claimStatus.toLowerCase() === "claimed";
      const alreadyWon = winnerStatus.toLowerCase().includes("winner");

      if (name && isClaimed && (allowRepeatWinners || !alreadyWon)) {
        availableParticipants.push({
          rowIndex: i + 2,
          name,
        });
      }
    }

    if (availableParticipants.length === 0) {
      return NextResponse.json(
        { error: "No claimed participants left to draw!" },
        { status: 400 }
      );
    }

    if (availableParticipants.length < qty) {
      return NextResponse.json(
        {
          error: `Not enough claimed people! Only ${availableParticipants.length} left.`,
        },
        { status: 400 }
      );
    }

    // Cryptographically unbiased Fisher-Yates shuffle
    const pool = [...availableParticipants];
    for (let i = pool.length - 1; i > 0; i--) {
      const j = crypto.randomInt(0, i + 1);
      [pool[i], pool[j]] = [pool[j], pool[i]];
    }
    const winners = pool.slice(0, qty);

    // Write "Winner" in Column H and Prize Name in Column I
    const updateData = winners.map((winner) => ({
      range: `'Form Responses'!H${winner.rowIndex}:I${winner.rowIndex}`,
      values: [["Winner", prizeName]],
    }));

    await sheets.spreadsheets.values.batchUpdate({
      spreadsheetId,
      requestBody: {
        valueInputOption: "USER_ENTERED",
        data: updateData,
      },
    });

    const winnerNames = winners.map((w) => w.name);

    return NextResponse.json({
      success: true,
      winnerNames,
      currentWinners: winnerNames,
      winners: winnerNames,
      winner: winnerNames[0],
      prizeName,
      remainingPool: availableParticipants.length - winners.length,
    });
  } catch (error: unknown) {
    console.error("Draw Error:", error);
    const errorMessage =
      error instanceof Error ? error.message : "An unknown error occurred";
    return NextResponse.json({ error: errorMessage }, { status: 500 });
  }
}