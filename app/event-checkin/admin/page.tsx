"use client";

import { useState, useEffect, useRef, useCallback } from "react";
import { useSession, signIn } from "next-auth/react";
import { Html5Qrcode } from "html5-qrcode";

type VerifiedAttendee = {
  found: boolean;
  rowIndex: number;
  checkinId: string;
  email: string;
  name: string;
  phone: string;
  status: string;
};

const STAFF_SESSION_KEY = "ihavecpu_staff_verified";

export default function EventCheckInAdminPage() {
  const { data: session, status: sessionStatus } = useSession();

  // 🔐 Staff Password Auth State
  const [staffUnlocked, setStaffUnlocked] = useState(false);
  const [passwordInput, setPasswordInput] = useState("");
  const [authLoading, setAuthLoading] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);

  const [manualQuery, setManualQuery] = useState("");
  const [attendee, setAttendee] = useState<VerifiedAttendee | null>(null);
  const [loadingLookup, setLoadingLookup] = useState(false);
  const [claiming, setClaiming] = useState(false);
  const [feedback, setFeedback] = useState<{
    type: "success" | "error" | "info";
    text: string;
  } | null>(null);

  // 📷 Direct Html5Qrcode Camera State
  const [isScanning, setIsScanning] = useState(false);
  const [cameraError, setCameraError] = useState<string | null>(null);
  const html5QrRef = useRef<Html5Qrcode | null>(null);
  const lastScannedRef = useRef<{ text: string; time: number }>({
    text: "",
    time: 0,
  });

  // Restore staff password unlock from current browser tab session
  useEffect(() => {
    if (typeof window !== "undefined") {
      if (sessionStorage.getItem(STAFF_SESSION_KEY) === "true") {
        setStaffUnlocked(true);
      }
    }
  }, []);

  // Optional Google Admin check (auto-unlocks if signed in as admin)
  const adminEmails = (process.env.NEXT_PUBLIC_ADMIN_EMAIL || "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);

  const isGoogleAdmin =
    sessionStatus === "authenticated" &&
    adminEmails.length > 0 &&
    Boolean(session?.user?.email) &&
    adminEmails.includes(session!.user!.email!.toLowerCase());

  const hasAccess = staffUnlocked || isGoogleAdmin;

  // 🔑 Verify Staff Event Password
  const handlePasswordLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!passwordInput.trim()) return;

    setAuthLoading(true);
    setAuthError(null);

    try {
      const res = await fetch("/api/staff-auth", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password: passwordInput }),
      });

      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || "รหัสผ่านไม่ถูกต้อง");
      }

      sessionStorage.setItem(STAFF_SESSION_KEY, "true");
      setStaffUnlocked(true);
      setPasswordInput("");
    } catch (err: unknown) {
      const message =
        err instanceof Error ? err.message : "ไม่สามารถเข้าสู่ระบบได้";
      setAuthError(message);
    } finally {
      setAuthLoading(false);
    }
  };

  const stopScanner = useCallback(async () => {
    if (html5QrRef.current) {
      try {
        if (html5QrRef.current.isScanning) {
          await html5QrRef.current.stop();
        }
        html5QrRef.current.clear();
      } catch {
        // Ignore cleanup errors
      }
      html5QrRef.current = null;
    }
    setIsScanning(false);
  }, []);

  const handleStaffLogout = async () => {
    await stopScanner();
    sessionStorage.removeItem(STAFF_SESSION_KEY);
    setStaffUnlocked(false);
    setAttendee(null);
    setFeedback(null);
  };

  // 🔍 Lookup Attendee by Email, Name, or Telephone Number
  const lookupAttendee = useCallback(async (rawQuery: string) => {
    const cleaned = rawQuery.trim();
    if (!cleaned) return;

    setLoadingLookup(true);
    setFeedback(null);
    setAttendee(null);

    try {
      const res = await fetch(
        `/api/event-verify?query=${encodeURIComponent(cleaned)}`,
        { cache: "no-store" }
      );
      const data = await res.json();

      if (!res.ok) {
        throw new Error(data.error || "Failed to lookup attendee");
      }

      if (!data.found) {
        setFeedback({
          type: "error",
          text: `ไม่พบข้อมูล "${cleaned}" ในระบบลงทะเบียน (ตรวจสอบอีเมล ชื่อ-นามสกุล หรือเบอร์โทรศัพท์อีกครั้ง)`,
        });
        return;
      }

      setAttendee({
        found: true,
        rowIndex: data.rowIndex,
        checkinId: data.checkinId,
        email: data.email || "N/A",
        name: data.name || "N/A",
        phone: data.phone || "N/A",
        status: data.status || "NOT CLAIMED",
      });
    } catch (err: unknown) {
      const message =
        err instanceof Error ? err.message : "เกิดข้อผิดพลาดในการค้นหาข้อมูล";
      setFeedback({ type: "error", text: message });
    } finally {
      setLoadingLookup(false);
    }
  }, []);

  // 📷 Start Camera & Trigger Browser Permission Prompt
  const startScanner = useCallback(async () => {
    setCameraError(null);

    if (typeof window !== "undefined" && !window.isSecureContext) {
      setCameraError(
        "เบราว์เซอร์บล็อกกล้องเนื่องจากไม่ได้เปิดผ่าน HTTPS กรุณาเข้าผ่าน https:// หรือ localhost"
      );
      return;
    }

    try {
      await stopScanner();

      // Explicitly request camera access first to trigger browser permission popup
      const cameras = await Html5Qrcode.getCameras();
      if (!cameras || cameras.length === 0) {
        setCameraError("ไม่พบกล้องบนอุปกรณ์นี้");
        return;
      }

      const scanner = new Html5Qrcode("staff-qr-reader");
      html5QrRef.current = scanner;

      await scanner.start(
        { facingMode: "environment" },
        { fps: 10, qrbox: { width: 240, height: 240 } },
        (decodedText) => {
          const scannedValue = decodedText.trim();
          if (!scannedValue) return;

          // Debounce identical scans within 3 seconds
          const now = Date.now();
          if (
            lastScannedRef.current.text === scannedValue &&
            now - lastScannedRef.current.time < 3000
          ) {
            return;
          }
          lastScannedRef.current = { text: scannedValue, time: now };

          setManualQuery(scannedValue);
          lookupAttendee(scannedValue);
        },
        () => {
          // Ignore continuous frame scan misses
        }
      );

      setIsScanning(true);
    } catch (err: unknown) {
      const rawMessage = err instanceof Error ? err.message : String(err);
      if (
        rawMessage.includes("NotAllowedError") ||
        rawMessage.toLowerCase().includes("permission")
      ) {
        setCameraError(
          "ไม่ได้รับอนุญาตให้ใช้กล้อง กรุณากดอนุญาต (Allow) ในการตั้งค่าเบราว์เซอร์แล้วลองใหม่"
        );
      } else {
        setCameraError(`ไม่สามารถเปิดกล้องได้: ${rawMessage}`);
      }
      setIsScanning(false);
    }
  }, [lookupAttendee, stopScanner]);

  // Auto-start camera once unlocked & clean up on unmount
  useEffect(() => {
    if (!hasAccess) return;
    const timer = setTimeout(() => {
      startScanner();
    }, 150);

    return () => {
      clearTimeout(timer);
      stopScanner();
    };
  }, [hasAccess, startScanner, stopScanner]);

  // ✅ Confirm Check-In / Mark as CLAIMED
  const handleConfirmVerify = async () => {
    if (!attendee || claiming) return;

    setClaiming(true);
    setFeedback(null);

    try {
      const res = await fetch("/api/event-verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          rowIndex: attendee.rowIndex,
          email: attendee.email,
          name: attendee.name,
        }),
      });

      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || "Failed to verify attendee");
      }

      setAttendee((prev) => (prev ? { ...prev, status: "CLAIMED" } : null));
      setFeedback({
        type: "success",
        text: `ยืนยันสิทธิ์ให้คุณ "${attendee.name}" สำเร็จ! หน้าจอผู้เข้าร่วมเปลี่ยนเป็นสีเขียวแล้ว`,
      });
    } catch (err: unknown) {
      const message =
        err instanceof Error ? err.message : "เกิดข้อผิดพลาดในการยืนยันสิทธิ์";
      setFeedback({ type: "error", text: message });
    } finally {
      setClaiming(false);
    }
  };

  const handleManualSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!manualQuery.trim()) return;
    lookupAttendee(manualQuery);
  };

  const handleReset = () => {
    setManualQuery("");
    setAttendee(null);
    setFeedback(null);
    lastScannedRef.current = { text: "", time: 0 };
  };

  // ============================================================================
  // 🔐 STAFF PASSWORD GATE (No Google Sign-In Required)
  // ============================================================================
  if (!hasAccess) {
    return (
      <main className="min-h-screen bg-gray-900 flex flex-col items-center justify-center p-6 text-white">
        <div className="max-w-md w-full bg-black/50 backdrop-blur-lg border border-white/15 rounded-3xl p-8 shadow-2xl">
          <div className="text-center mb-6">
            <span className="inline-block px-3.5 py-1 rounded-full bg-red-600/20 border border-red-500/40 text-red-400 text-xs font-bold uppercase tracking-widest mb-3">
              Staff Access
            </span>
            <h1 className="text-2xl font-extrabold">Staff Verification</h1>
            <p className="text-sm text-gray-300 mt-1">
              กรอกรหัสผ่านสำหรับเจ้าหน้าที่เพื่อเปิดใช้งานระบบสแกน
            </p>
          </div>

          {authError && (
            <div className="mb-4 p-3 rounded-xl bg-red-500/15 border border-red-500/40 text-red-200 text-sm text-center">
              {authError}
            </div>
          )}

          <form onSubmit={handlePasswordLogin} className="space-y-4">
            <div>
              <label
                htmlFor="staffPassword"
                className="block text-xs font-semibold uppercase tracking-wider text-gray-400 mb-1.5"
              >
                Staff Password
              </label>
              <input
                id="staffPassword"
                type="password"
                required
                value={passwordInput}
                onChange={(e) => setPasswordInput(e.target.value)}
                placeholder="••••••••"
                disabled={authLoading}
                className="w-full px-4 py-3 rounded-xl bg-white/10 border border-white/20 text-white placeholder-gray-500 focus:outline-none focus:border-red-500 focus:ring-1 focus:ring-red-500 transition-all"
              />
            </div>

            <button
              type="submit"
              disabled={authLoading || !passwordInput.trim()}
              className="w-full py-3.5 px-4 rounded-xl bg-red-600 hover:bg-red-500 disabled:bg-gray-700 disabled:text-gray-400 font-bold text-white shadow-lg transition-all cursor-pointer"
            >
              {authLoading ? "กำลังตรวจสอบ..." : "เข้าสู่ระบบเจ้าหน้าที่"}
            </button>
          </form>

          {/* Optional Google Admin Sign-In */}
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
            className="w-full py-2.5 px-4 rounded-xl bg-white/10 hover:bg-white/15 border border-white/15 text-gray-200 font-medium text-sm transition-all cursor-pointer"
          >
            Sign In with Admin Google Account
          </button>
        </div>
      </main>
    );
  }

  // ============================================================================
  // 📷 STAFF SCANNER & VERIFICATION DASHBOARD
  // ============================================================================
  return (
    <main className="min-h-screen bg-gray-900 text-white py-8 px-4">
      <div className="max-w-xl mx-auto space-y-6">
        {/* Header */}
        <div className="text-center relative">
          <span className="inline-block px-3.5 py-1 rounded-full bg-red-600/20 border border-red-500/40 text-red-400 text-xs font-bold uppercase tracking-widest mb-2">
            Staff Verification Panel
          </span>
          <h1 className="text-3xl font-extrabold">
            iHAVECPU <span className="text-red-500">EVENT</span>
          </h1>
          <p className="text-sm text-gray-400 mt-1">
            สแกน QR Code หรือค้นหาด้วย อีเมล / ชื่อ-นามสกุล / เบอร์โทรศัพท์
          </p>

          {staffUnlocked && !isGoogleAdmin && (
            <button
              type="button"
              onClick={handleStaffLogout}
              className="mt-2 text-xs text-gray-400 hover:text-red-400 underline transition-colors"
            >
              ล็อกหน้าจอเจ้าหน้าที่ (Lock)
            </button>
          )}
        </div>

        {/* QR Scanner Card */}
        <div className="bg-black/40 border border-white/15 rounded-3xl p-5 shadow-xl space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-bold uppercase tracking-wider text-gray-300">
              📷 สแกน QR Code ผู้เข้าร่วมงาน
            </h2>
            {!isScanning ? (
              <button
                type="button"
                onClick={startScanner}
                className="px-3.5 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-xs font-bold text-white transition-all cursor-pointer"
              >
                เปิดกล้องสแกน
              </button>
            ) : (
              <button
                type="button"
                onClick={stopScanner}
                className="px-3.5 py-1.5 rounded-xl bg-white/10 hover:bg-white/20 text-xs font-bold text-gray-200 transition-all cursor-pointer"
              >
                ปิดกล้อง
              </button>
            )}
          </div>

          {cameraError && (
            <div className="p-3 rounded-xl bg-amber-500/15 border border-amber-500/40 text-amber-200 text-xs text-center">
              {cameraError}
            </div>
          )}

          <div
            id="staff-qr-reader"
            className="w-full min-h-[260px] overflow-hidden rounded-2xl bg-black/60"
          />
        </div>

        {/* Manual Multi-Field Lookup Card */}
        <div className="bg-black/40 border border-white/15 rounded-3xl p-6 shadow-xl">
          <h2 className="text-sm font-bold uppercase tracking-wider text-gray-300 mb-3">
            🔍 ค้นหาข้อมูลด้วยตนเอง (อีเมล / ชื่อ / เบอร์โทร)
          </h2>

          <form onSubmit={handleManualSubmit} className="flex flex-col sm:flex-row gap-3">
            <input
              type="text"
              value={manualQuery}
              onChange={(e) => setManualQuery(e.target.value)}
              placeholder="อีเมล, ชื่อ-นามสกุล หรือ เบอร์โทร (เช่น 0812345678)"
              disabled={loadingLookup}
              className="flex-1 px-4 py-3 rounded-xl bg-white/10 border border-white/20 text-white placeholder-gray-500 focus:outline-none focus:border-red-500 focus:ring-1 focus:ring-red-500 transition-all"
            />
            <button
              type="submit"
              disabled={loadingLookup || !manualQuery.trim()}
              className="px-6 py-3 rounded-xl bg-red-600 hover:bg-red-500 disabled:bg-gray-700 disabled:text-gray-400 font-bold text-white transition-all cursor-pointer whitespace-nowrap"
            >
              {loadingLookup ? "กำลังค้นหา..." : "ค้นหา"}
            </button>
          </form>
        </div>

        {/* Status / Feedback Banner */}
        {feedback && (
          <div
            className={`p-4 rounded-2xl border text-sm font-medium text-center ${
              feedback.type === "success"
                ? "bg-emerald-500/15 border-emerald-500/40 text-emerald-200"
                : feedback.type === "error"
                  ? "bg-red-500/15 border-red-500/40 text-red-200"
                  : "bg-blue-500/15 border-blue-500/40 text-blue-200"
            }`}
          >
            {feedback.text}
          </div>
        )}

        {/* Attendee Verification Result Card */}
        {attendee && attendee.found && (
          <div className="bg-white/10 backdrop-blur-lg border border-white/20 rounded-3xl p-6 shadow-2xl space-y-5">
            <div className="flex items-start justify-between gap-4 border-b border-white/10 pb-4">
              <div>
                <p className="text-xs uppercase tracking-wider text-gray-400">
                  ชื่อผู้ลงทะเบียน (Row #{attendee.rowIndex})
                </p>
                <h3 className="text-2xl font-extrabold text-white mt-0.5">
                  {attendee.name}
                </h3>
              </div>

              <span
                className={`px-3.5 py-1.5 rounded-full text-xs font-black uppercase tracking-wider ${
                  attendee.status === "CLAIMED"
                    ? "bg-emerald-500/20 border border-emerald-400/50 text-emerald-300"
                    : "bg-amber-500/20 border border-amber-400/50 text-amber-300"
                }`}
              >
                {attendee.status}
              </span>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-sm">
              <div className="bg-black/30 rounded-xl p-3 border border-white/10">
                <p className="text-xs text-gray-400">อีเมล (Email)</p>
                <p className="font-mono text-gray-100 truncate mt-0.5">
                  {attendee.email}
                </p>
              </div>
              <div className="bg-black/30 rounded-xl p-3 border border-white/10">
                <p className="text-xs text-gray-400">เบอร์โทรศัพท์ (Phone)</p>
                <p className="font-mono text-gray-100 mt-0.5">
                  {attendee.phone}
                </p>
              </div>
            </div>

            {attendee.status === "CLAIMED" ? (
              <div className="p-4 rounded-2xl bg-emerald-500/20 border border-emerald-500/40 text-center">
                <p className="text-emerald-300 font-bold">
                  ✓ ผู้เข้าร่วมรายนี้ยืนยันตัวตนและรับสิทธิ์แล้ว
                </p>
              </div>
            ) : (
              <button
                type="button"
                onClick={handleConfirmVerify}
                disabled={claiming}
                className="w-full py-4 px-6 rounded-2xl bg-emerald-600 hover:bg-emerald-500 disabled:bg-gray-700 text-white font-extrabold text-lg shadow-lg shadow-emerald-900/30 transition-all cursor-pointer"
              >
                {claiming
                  ? "กำลังบันทึกข้อมูล..."
                  : "✅ ยืนยันสิทธิ์ (Verify & Claim)"}
              </button>
            )}

            <div className="text-center">
              <button
                type="button"
                onClick={handleReset}
                className="text-xs text-gray-400 hover:text-white underline transition-colors"
              >
                ล้างข้อมูล / สแกนคนถัดไป
              </button>
            </div>
          </div>
        )}
      </div>
    </main>
  );
}