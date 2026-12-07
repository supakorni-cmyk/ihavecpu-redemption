/* eslint-disable @next/next/no-img-element */
"use client";

import { useEffect, useState, useCallback } from "react";
import { useSession, signIn } from "next-auth/react";
import { db } from "@/lib/firebase";
import { doc, onSnapshot } from "firebase/firestore";
import QRCode from "qrcode";

const GOOGLE_FORM_REGISTER_URL = "https://forms.gle/CgAFzsogjZd13Hd17";

type AttendeeData = {
  found: boolean;
  rowIndex?: number;
  checkinId: string;
  email: string;
  name: string;
  phone: string;
  status: string;
};

export default function EventCheckInPage() {
  const { data: session, status: sessionStatus } = useSession();

  const [searchInput, setSearchInput] = useState("");
  const [activeQuery, setActiveQuery] = useState<string | null>(null);
  const [attendee, setAttendee] = useState<AttendeeData | null>(null);
  const [qrDataUrl, setQrDataUrl] = useState<string>("");
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [notRegistered, setNotRegistered] = useState(false);
  const [verifiedAt, setVerifiedAt] = useState<string | null>(null);

  // Lookup attendee by Email, Name, or Phone Number
  const checkRegistration = useCallback(async (queryToCheck: string) => {
    const cleaned = queryToCheck.trim();
    if (!cleaned) return;

    setLoading(true);
    setErrorMsg(null);
    setNotRegistered(false);

    try {
      const res = await fetch(
        `/api/event-verify?query=${encodeURIComponent(cleaned)}`,
        { cache: "no-store" }
      );
      const data = await res.json();

      if (!res.ok) {
        throw new Error(data.error || "Failed to verify registration");
      }

      if (!data.found) {
        setAttendee(null);
        setActiveQuery(null);
        setNotRegistered(true);
        setErrorMsg(
          `ไม่พบข้อมูล "${cleaned}" ในรายชื่อผู้ลงทะเบียน กรุณาลองค้นหาด้วยอีเมล ชื่อ-นามสกุล หรือเบอร์โทรศัพท์`
        );
        return;
      }

      const resolvedCheckinId =
        data.checkinId ||
        (data.email && data.email !== "N/A"
          ? data.email.toLowerCase().trim()
          : `row-${data.rowIndex}`);

      setActiveQuery(cleaned);
      setAttendee({
        found: true,
        rowIndex: data.rowIndex,
        checkinId: resolvedCheckinId,
        email: data.email || "N/A",
        name: data.name || "N/A",
        phone: data.phone || "N/A",
        status: data.status || "NOT CLAIMED",
      });

      if (data.status === "CLAIMED") {
        setVerifiedAt(new Date().toISOString());
      }
    } catch (err: unknown) {
      const message =
        err instanceof Error ? err.message : "เกิดข้อผิดพลาดในการเชื่อมต่อ";
      setErrorMsg(message);
    } finally {
      setLoading(false);
    }
  }, []);

  // Auto-check if user is already signed in with Google
  useEffect(() => {
    if (session?.user?.email && !activeQuery && !attendee && !errorMsg) {
      setSearchInput(session.user.email);
      checkRegistration(session.user.email);
    }
  }, [session, activeQuery, attendee, errorMsg, checkRegistration]);

  // Generate QR code locally in browser (zero external API rate limits)
  useEffect(() => {
    if (!attendee || attendee.status === "CLAIMED") {
      setQrDataUrl("");
      return;
    }

    const valueToEncode =
      attendee.email && attendee.email !== "N/A"
        ? attendee.email
        : attendee.phone && attendee.phone !== "N/A"
          ? attendee.phone
          : attendee.name;

    let cancelled = false;
    QRCode.toDataURL(valueToEncode, {
      width: 260,
      margin: 2,
      errorCorrectionLevel: "M",
    })
      .then((url) => {
        if (!cancelled) setQrDataUrl(url);
      })
      .catch((err) => {
        console.error("QR generation error:", err);
      });

    return () => {
      cancelled = true;
    };
  }, [attendee]);

  // Real-time Firestore listener + 15-second backup poll while waiting on QR screen
  useEffect(() => {
    if (!attendee?.checkinId || attendee.status === "CLAIMED") return;

    const docId = attendee.checkinId;
    const pollQuery =
      attendee.email && attendee.email !== "N/A"
        ? attendee.email
        : activeQuery || attendee.name;

    const markClaimed = (name?: string, timestamp?: string) => {
      setAttendee((prev) =>
        prev ? { ...prev, status: "CLAIMED", name: name || prev.name } : null
      );
      setVerifiedAt(timestamp || new Date().toISOString());
    };

    // 1. Instant Firestore listener
    const unsub = onSnapshot(
      doc(db, "checkins", docId),
      (docSnap) => {
        if (docSnap.exists()) {
          const data = docSnap.data();
          if (data.status === "CLAIMED") {
            markClaimed(data.name, data.verifiedAt);
          }
        }
      },
      (err) => {
        console.warn("Firestore listener fallback active:", err.message);
      }
    );

    // 2. Backup Google Sheets poll every 15 seconds until claimed
    const pollInterval = setInterval(async () => {
      if (!pollQuery) return;
      try {
        const res = await fetch(
          `/api/event-verify?query=${encodeURIComponent(pollQuery)}`,
          { cache: "no-store" }
        );
        if (!res.ok) return;
        const data = await res.json();
        if (data.found && data.status === "CLAIMED") {
          markClaimed(data.name);
        }
      } catch {
        // Ignore transient network errors during polling
      }
    }, 15000);

    return () => {
      unsub();
      clearInterval(pollInterval);
    };
  }, [
    attendee?.checkinId,
    attendee?.status,
    attendee?.email,
    attendee?.name,
    activeQuery,
  ]);

  const handleManualSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!searchInput.trim()) return;
    checkRegistration(searchInput);
  };

  const handleReset = () => {
    setActiveQuery(null);
    setAttendee(null);
    setQrDataUrl("");
    setErrorMsg(null);
    setNotRegistered(false);
    setVerifiedAt(null);
  };

  // ============================================================================
  // VIEW 1: VERIFIED / CLAIMED SCREEN (Switched automatically in real-time)
  // ============================================================================
  if (attendee && attendee.status === "CLAIMED") {
    return (
      <main className="min-h-screen bg-gradient-to-b from-emerald-950 via-gray-900 to-gray-950 flex flex-col items-center justify-center p-5 text-white select-none">
        <div className="w-full max-w-md bg-white/10 backdrop-blur-xl border border-emerald-400/50 rounded-3xl p-8 shadow-2xl text-center">
          <div className="w-24 h-24 bg-emerald-500 rounded-full flex items-center justify-center mx-auto mb-6 shadow-[0_0_35px_rgba(16,185,129,0.6)]">
            <svg
              className="w-12 h-12 text-white"
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
              strokeWidth={3}
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                d="M5 13l4 4L19 7"
              />
            </svg>
          </div>

          <span className="inline-block px-4 py-1.5 rounded-full bg-emerald-500/20 border border-emerald-400/40 text-emerald-300 text-xs font-bold uppercase tracking-widest mb-4">
            Verified & Claimed
          </span>

          <h1 className="text-3xl font-extrabold tracking-tight text-white mb-1">
            {attendee.name}
          </h1>
          {attendee.email !== "N/A" && (
            <p className="text-sm text-gray-300 font-mono">{attendee.email}</p>
          )}
          {attendee.phone !== "N/A" && (
            <p className="text-sm text-gray-400 font-mono mt-0.5">
              {attendee.phone}
            </p>
          )}

          <div className="bg-black/40 border border-emerald-500/30 rounded-2xl p-5 mt-6 mb-6 space-y-2">
            <p className="text-lg font-bold text-emerald-300">
              ยืนยันตัวตนและรับสิทธิ์สำเร็จ! 🎉
            </p>
            <p className="text-xs text-gray-300">
              iHAVECPU EVENT PASS
            </p>
            {verifiedAt && (
              <p className="text-xs text-gray-400 pt-2 border-t border-white/10 font-mono">
                เวลาที่ยืนยัน:{" "}
                {new Date(verifiedAt).toLocaleTimeString("th-TH", {
                  hour: "2-digit",
                  minute: "2-digit",
                  second: "2-digit",
                })}
              </p>
            )}
          </div>

          <button
            onClick={handleReset}
            className="text-xs text-gray-400 hover:text-white underline transition-colors"
          >
            ตรวจสอบข้อมูลอื่น
          </button>
        </div>
      </main>
    );
  }

  // ============================================================================
  // VIEW 2: QR CODE PASS (Waiting for Staff Scan & Verification)
  // ============================================================================
  if (attendee && attendee.found) {
    return (
      <main className="min-h-screen bg-gradient-to-b from-red-950/60 via-gray-900 to-gray-950 flex flex-col items-center justify-center p-5 text-white select-none">
        <div className="w-full max-w-md bg-white/10 backdrop-blur-xl border border-white/20 rounded-3xl p-8 shadow-2xl text-center">
          <span className="inline-block px-4 py-1 rounded-full bg-red-600 text-white text-xs font-bold uppercase tracking-widest mb-3 shadow">
            iHAVECPU EVENT PASS
          </span>

          <h1 className="text-2xl font-extrabold text-white mb-1">
            {attendee.name}
          </h1>
          {attendee.email !== "N/A" && (
            <p className="text-sm text-gray-300 font-mono">{attendee.email}</p>
          )}
          {attendee.phone !== "N/A" && (
            <p className="text-sm text-gray-400 font-mono mt-0.5">
              {attendee.phone}
            </p>
          )}

          {/* Local Client-Rendered QR Code Box */}
          <div className="bg-white p-4 rounded-2xl inline-block shadow-xl mt-5 mb-5">
            {qrDataUrl ? (
              <img
                src={qrDataUrl}
                alt="Attendee Check-in QR Code"
                className="w-56 h-56 object-contain"
              />
            ) : (
              <div className="w-56 h-56 flex items-center justify-center text-gray-500 text-xs">
                กำลังสร้าง QR Code...
              </div>
            )}
          </div>

          <div className="bg-black/40 border border-white/10 rounded-2xl p-4 mb-6">
            <div className="flex items-center justify-center gap-2 text-amber-300 text-sm font-semibold mb-1">
              <span className="w-2.5 h-2.5 rounded-full bg-amber-400 animate-ping" />
              <span>รอเจ้าหน้าที่สแกนเพื่อยืนยันสิทธิ์</span>
            </div>
            <p className="text-xs text-gray-400">
              หน้าจอนี้จะเปลี่ยนเป็นสีเขียวอัตโนมัติทันทีที่เจ้าหน้าที่กดยืนยัน
            </p>
          </div>

          <button
            onClick={handleReset}
            className="text-xs text-gray-400 hover:text-white underline transition-colors"
          >
            ค้นหาด้วยข้อมูลอื่น
          </button>
        </div>
      </main>
    );
  }

  // ============================================================================
  // VIEW 3: MULTI-FIELD LOOKUP / GOOGLE SIGN-IN SCREEN
  // ============================================================================
  return (
    <main className="min-h-screen bg-gray-900 flex flex-col items-center justify-center p-5 text-white">
      <div className="w-full max-w-md bg-black/50 backdrop-blur-lg border border-white/15 rounded-3xl p-8 shadow-2xl">
        <div className="text-center mb-6">
          <span className="inline-block px-3.5 py-1 rounded-full bg-red-600/20 border border-red-500/40 text-red-400 text-xs font-bold uppercase tracking-widest mb-3">
            Event Check-In
          </span>
          <h1 className="text-3xl font-extrabold tracking-tight text-white">
            iHAVECPU
          </h1>
          <p className="text-lg font-bold text-red-500">EVENT PASS</p>
          <p className="text-sm text-gray-300 mt-2">
            กรอกอีเมล ชื่อ-นามสกุล หรือเบอร์โทรศัพท์ที่ใช้ลงทะเบียนเพื่อรับ QR Code
          </p>
        </div>

        {/* Error Alert + Registration CTA if not found */}
        {errorMsg && (
          <div className="mb-5 p-4 rounded-2xl bg-red-500/15 border border-red-500/40 text-red-200 text-sm text-center space-y-3">
            <p>{errorMsg}</p>

            {notRegistered && (
              <div className="pt-2 border-t border-red-500/25">
                <p className="text-xs text-gray-300 mb-2">
                  ยังไม่ได้ลงทะเบียนเข้าร่วมงานใช่ไหม?
                </p>
                <a
                  href={GOOGLE_FORM_REGISTER_URL}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center justify-center gap-2 w-full py-2.5 px-4 rounded-xl bg-amber-500 hover:bg-amber-400 text-gray-950 font-bold text-sm shadow-lg transition-all"
                >
                  <span>ลงทะเบียนเข้าร่วมงานที่นี่ (Google Form)</span>
                  <svg
                    className="w-4 h-4"
                    fill="none"
                    viewBox="0 0 24 24"
                    stroke="currentColor"
                    strokeWidth={2.5}
                  >
                    <path
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      d="M13.5 6H5.25A2.25 2.25 0 003 8.25v10.5A2.25 2.25 0 005.25 21h10.5A2.25 2.25 0 0018 18.75V10.5m-10.5 6L21 3m0 0h-5.25M21 3v5.25"
                    />
                  </svg>
                </a>
              </div>
            )}
          </div>
        )}

        {/* Multi-Field Lookup Form */}
        <form onSubmit={handleManualSubmit} className="space-y-4">
          <div>
            <label
              htmlFor="searchQuery"
              className="block text-xs font-semibold uppercase tracking-wider text-gray-400 mb-1.5"
            >
              อีเมล / ชื่อ-นามสกุล / เบอร์โทรศัพท์
            </label>
            <input
              id="searchQuery"
              type="text"
              required
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              placeholder="example@gmail.com หรือ 0812345678 หรือ ชื่อ-นามสกุล"
              disabled={loading}
              className="w-full px-4 py-3 rounded-xl bg-white/10 border border-white/20 text-white placeholder-gray-500 focus:outline-none focus:border-red-500 focus:ring-1 focus:ring-red-500 transition-all"
            />
          </div>

          <button
            type="submit"
            disabled={loading || !searchInput.trim()}
            className="w-full py-3.5 px-4 rounded-xl bg-red-600 hover:bg-red-500 disabled:bg-gray-700 disabled:text-gray-400 font-bold text-white shadow-lg transition-all cursor-pointer"
          >
            {loading ? "กำลังตรวจสอบข้อมูล..." : "รับ QR Code เข้างาน"}
          </button>
        </form>

        {/* Divider & Google Sign-In Option */}
        {sessionStatus !== "authenticated" && (
          <>
            <div className="relative my-6">
              <div className="absolute inset-0 flex items-center">
                <div className="w-full border-t border-white/15" />
              </div>
              <div className="relative flex justify-center text-xs uppercase">
                <span className="bg-gray-900 px-3 text-gray-400">หรือ</span>
              </div>
            </div>

            <button
              type="button"
              onClick={() => signIn("google")}
              disabled={loading}
              className="w-full py-3 px-4 rounded-xl bg-white text-gray-900 hover:bg-gray-100 font-bold text-sm flex items-center justify-center gap-2.5 shadow transition-all cursor-pointer"
            >
              <svg className="w-5 h-5" viewBox="0 0 24 24">
                <path
                  fill="#4285F4"
                  d="M23.745 12.27c0-.7-.06-1.4-.19-2.07H12v4.51h6.6c-.29 1.52-1.14 2.82-2.4 3.68v3.05h3.88c2.27-2.09 3.665-5.17 3.665-9.17z"
                />
                <path
                  fill="#34A853"
                  d="M12 24c3.24 0 5.95-1.08 7.93-2.91l-3.88-3.05c-1.08.72-2.45 1.16-4.05 1.16-3.12 0-5.77-2.11-6.72-4.96H1.29v3.14C3.26 21.3 7.31 24 12 24z"
                />
                <path
                  fill="#FBBC05"
                  d="M5.28 14.24c-.24-.72-.38-1.49-.38-2.24s.14-1.52.38-2.24V6.62H1.29C.47 8.24 0 10.06 0 12s.47 3.76 1.29 5.38l3.99-3.14z"
                />
                <path
                  fill="#EA4335"
                  d="M12 4.75c1.77 0 3.35.61 4.6 1.8l3.42-3.42C17.95 1.19 15.24 0 12 0 7.31 0 3.26 2.7 1.29 6.62l3.99 3.14c.95-2.85 3.6-4.96 6.72-4.96z"
                />
              </svg>
              เข้าสู่ระบบด้วย Google
            </button>
          </>
        )}
      </div>
    </main>
  );
}