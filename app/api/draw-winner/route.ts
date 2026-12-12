// app/api/draw-winner/route.ts
import { google } from "googleapis";
import { NextResponse } from "next/server";
import crypto from "crypto";

const SHEET_TITLE = "Form Responses";

let cachedRows: {
  rows: string[][];
  fetchedAt: number;
} | null = null;
const CACHE_TTL_MS = 10000; // Reuse pool if drawn within 10s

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

      const delayMs = 1000 * Math.pow(2, attempt - 1) + Math.random() * 400;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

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

      if (body.allowRepeatWinners === true) {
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

    // Read columns A through J with retry & cache fallback so rate limits never block a live draw
    const now = Date.now();
    let rows: string[][] = [];

    if (cachedRows && now - cachedRows.fetchedAt < CACHE_TTL_MS) {
      rows = cachedRows.rows;
    } else {
      try {
        const response = await withRetry(() =>
          sheets.spreadsheets.values.get({
            spreadsheetId,
            range: `'${SHEET_TITLE}'!A2:J`,
          })
        );
        rows = response.data.values || [];
        cachedRows = { rows, fetchedAt: Date.now() };
      } catch (readErr) {
        if (cachedRows) {
          console.warn("Using cached rows for draw due to Sheets read quota");
          rows = cachedRows.rows;
        } else {
          throw readErr;
        }
      }
    }

    // 1. Collect all normalized names that already won in Column H
    const alreadyWonNames = new Set<string>();
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i] || [];
      const normName = String(row[1] || "")
        .toLowerCase()
        .replace(/\s+/g, " ")
        .trim();
      const winnerStatus = String(row[7] || "").toLowerCase().trim();
      if (normName && winnerStatus.includes("winner")) {
        alreadyWonNames.add(normName);
      }
    }

    // 2. Build eligible pool: Claimed in Col J, never won in Col H, deduplicated by name
    const seenNames = new Set<string>();
    const availableParticipants: Array<{ rowIndex: number; name: string }> = [];

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i] || [];
      const rawName = String(row[1] || "").trim();
      const normName = rawName.toLowerCase().replace(/\s+/g, " ");
      const claimStatus = String(row[9] || "").trim();

      const isClaimed = claimStatus.toLowerCase() === "claimed";
      const hasAlreadyWon = alreadyWonNames.has(normName);

      if (
        rawName &&
        isClaimed &&
        !seenNames.has(normName) &&
        (allowRepeatWinners || !hasAlreadyWon)
      ) {
        seenNames.add(normName);
        availableParticipants.push({
          rowIndex: i + 2,
          name: rawName,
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

    // Write "Winner" in Column H and Prize Name in Column I (uses WRITE quota, not READ quota)
    const updateData = winners.map((winner) => ({
      range: `'${SHEET_TITLE}'!H${winner.rowIndex}:I${winner.rowIndex}`,
      values: [["Winner", prizeName]],
    }));

    await withRetry(() =>
      sheets.spreadsheets.values.batchUpdate({
        spreadsheetId,
        requestBody: {
          valueInputOption: "USER_ENTERED",
          data: updateData,
        },
      })
    );

    // Immediately mark winners inside local cache so back-to-back draws cannot pick them again
    if (cachedRows) {
      for (const w of winners) {
        const idx = w.rowIndex - 2;
        if (cachedRows.rows[idx]) {
          cachedRows.rows[idx][7] = "Winner";
          cachedRows.rows[idx][8] = prizeName;
        }
      }
    }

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