// app/api/get-messages/route.ts
import { google } from "googleapis";
import { NextResponse } from "next/server";

const SPREADSHEET_ID =
  process.env.GOOGLE_SHEET_ID_MESSAGES || process.env.GOOGLE_SHEET_ID_EVENT;
// Default reads from 'Form Responses' (or set GOOGLE_SHEET_MESSAGES_TAB if messages are on another tab)
const MESSAGES_TAB_NAME =
  process.env.GOOGLE_SHEET_MESSAGES_TAB || "Form Responses";

type MessageItem = {
  text: string;
  sign: string;
};

let cachedMessages: {
  messages: MessageItem[];
  fetchedAt: number;
} | null = null;
let inFlightFetch: Promise<MessageItem[]> | null = null;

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

function detectMessageColumns(headers: string[]) {
  const lower = headers.map((h) => (h || "").toLowerCase().trim());

  const messageIdx = lower.findIndex(
    (h) =>
      h.includes("message") ||
      h.includes("wish") ||
      h.includes("comment") ||
      h.includes("ข้อความ") ||
      h.includes("อวยพร") ||
      h.includes("ฝากถึง")
  );

  const signIdx = lower.findIndex(
    (h) =>
      h.includes("sign") ||
      h.includes("nickname") ||
      h.includes("alias") ||
      h.includes("name") ||
      h.includes("ชื่อ") ||
      h.includes("จาก")
  );

  return {
    messageCol: messageIdx !== -1 ? messageIdx : 6, // Default Column G (index 6)
    signCol: signIdx !== -1 ? signIdx : 1,          // Default Column B (index 1)
  };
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
    if (cachedMessages && now - cachedMessages.fetchedAt < CACHE_TTL_MS) {
      return NextResponse.json({ messages: cachedMessages.messages });
    }

    if (inFlightFetch) {
      const messages = await inFlightFetch;
      return NextResponse.json({ messages });
    }

    inFlightFetch = (async () => {
      try {
        const sheets = await getSheetsInstance();

        const response = await withRetry(() =>
          sheets.spreadsheets.values.get({
            spreadsheetId: SPREADSHEET_ID,
            range: `'${MESSAGES_TAB_NAME}'!A1:J`,
          })
        );

        const allRows = response.data.values || [];
        if (allRows.length <= 1) {
          cachedMessages = { messages: [], fetchedAt: Date.now() };
          return [];
        }

        const headers = allRows[0] || [];
        const dataRows = allRows.slice(1);
        const { messageCol, signCol } = detectMessageColumns(headers);

        const messages: MessageItem[] = dataRows
          .map((row) => ({
            text: String(row[messageCol] || "").trim(),
            sign: String(row[signCol] || "").trim() || "Anonymous",
          }))
          .filter((m) => m.text.length > 0);

        cachedMessages = {
          messages,
          fetchedAt: Date.now(),
        };
        return messages;
      } catch (err) {
        if (cachedMessages) {
          console.warn("Serving stale cachedMessages due to Sheets rate limit");
          return cachedMessages.messages;
        }
        throw err;
      } finally {
        inFlightFetch = null;
      }
    })();

    const messages = await inFlightFetch;
    return NextResponse.json({ messages });
  } catch (error: unknown) {
    console.error("Get Messages Error:", error);
    const message =
      error instanceof Error ? error.message : "Failed to load messages";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}