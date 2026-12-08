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
  duplicateNameWarning?: boolean;
  duplicateClaimedDetails?: Array<{
    rowIndex: number;
    email: string;
    phone: string;
  }>;
};

type QueuedClaim = {
  rowIndex: number;
  email: string;
  name: string;
  queuedAt: string;
};

const STAFF_SESSION_KEY = "ihavecpu_staff_verified";
const OFFLINE_QUEUE_KEY = "ihavecpu_offline_claim_queue";
const AUTO_CLAIM_PREF_KEY = "ihavecpu_auto_claim_mode";

// 🔊 Generate real WAV audio data-URIs so HTML5 <audio> plays over the Media channel
function createWavDataUri(
  notes: Array<{ freq: number; durationMs: number; volume?: number }>
): string {
  const sampleRate = 22050;
  const samplesList: number[] = [];

  for (const note of notes) {
    const numSamples = Math.floor((sampleRate * note.durationMs) / 1000);
    const vol = note.volume ?? 0.6;
    for (let i = 0; i < numSamples; i++) {
      const t = i / sampleRate;
      const attack = Math.min(1, i / (sampleRate * 0.01));
      const release = Math.min(1, (numSamples - i) / (sampleRate * 0.02));
      const envelope = attack * release;
      const sample =
        note.freq > 0
          ? Math.sin(2 * Math.PI * note.freq * t) * vol * envelope
          : 0;
      samplesList.push(sample);
    }
  }

  const numSamples = samplesList.length;
  const buffer = new ArrayBuffer(44 + numSamples * 2);
  const view = new DataView(buffer);

  const writeString = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i++) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  writeString(0, "RIFF");
  view.setUint32(4, 36 + numSamples * 2, true);
  writeString(8, "WAVE");
  writeString(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeString(36, "data");
  view.setUint32(40, numSamples * 2, true);

  let offset = 44;
  for (let i = 0; i < numSamples; i++) {
    const s = Math.max(-1, Math.min(1, samplesList[i]));
    view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    offset += 2;
  }

  const bytes = new Uint8Array(buffer);
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return `data:audio/wav;base64,${btoa(binary)}`;
}

let soundCache: Record<
  "found" | "success" | "warning" | "error",
  HTMLAudioElement
> | null = null;

function getSoundClips() {
  if (typeof window === "undefined") return null;
  if (!soundCache) {
    const foundAudio = new Audio(
      createWavDataUri([{ freq: 880, durationMs: 140, volume: 0.7 }])
    );
    const successAudio = new Audio(
      createWavDataUri([
        { freq: 659.25, durationMs: 110, volume: 0.75 },
        { freq: 0, durationMs: 30 },
        { freq: 1046.5, durationMs: 220, volume: 0.85 },
      ])
    );
    const warningAudio = new Audio(
      createWavDataUri([
        { freq: 440, durationMs: 130, volume: 0.75 },
        { freq: 0, durationMs: 60 },
        { freq: 440, durationMs: 130, volume: 0.75 },
      ])
    );
    const errorAudio = new Audio(
      createWavDataUri([{ freq: 220, durationMs: 300, volume: 0.75 }])
    );

    foundAudio.preload = "auto";
    successAudio.preload = "auto";
    warningAudio.preload = "auto";
    errorAudio.preload = "auto";

    soundCache = {
      found: foundAudio,
      success: successAudio,
      warning: warningAudio,
      error: errorAudio,
    };
  }
  return soundCache;
}

let audioUnlocked = false;
function unlockMediaAudio() {
  if (audioUnlocked || typeof window === "undefined") return;
  const clips = getSoundClips();
  if (!clips) return;

  audioUnlocked = true;
  Object.values(clips).forEach((clip) => {
    const origVol = clip.volume;
    clip.volume = 0;
    clip
      .play()
      .then(() => {
        clip.pause();
        clip.currentTime = 0;
        clip.volume = origVol;
      })
      .catch(() => {
        clip.volume = origVol;
        audioUnlocked = false;
      });
  });
}

function triggerStaffFeedback(
  kind: "found" | "success" | "warning" | "error"
) {
  if (typeof window === "undefined") return;

  if ("vibrate" in navigator) {
    try {
      if (kind === "found") navigator.vibrate(120);
      else if (kind === "success") navigator.vibrate([150, 60, 220]);
      else if (kind === "warning") navigator.vibrate([120, 80, 120]);
      else if (kind === "error") navigator.vibrate([250, 100, 250]);
    } catch {
      // Ignore unsupported devices
    }
  }

  try {
    const clips = getSoundClips();
    const audio = clips?.[kind];
    if (audio) {
      audio.volume = 1.0;
      audio.currentTime = 0;
      audio.play().catch(() => {});
    }
  } catch {
    // Ignore playback errors
  }
}

export default function EventCheckInAdminPage() {
  const { data: session, status: sessionStatus } = useSession();

  // 🔐 Staff Password Auth State
  const [staffUnlocked, setStaffUnlocked] = useState(false);
  const [passwordInput, setPasswordInput] = useState("");
  const [authLoading, setAuthLoading] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);

  // ⚡ Auto-Claim on Scan Toggle State
  const [autoClaimOnScan, setAutoClaimOnScan] = useState(true);

  const [manualQuery, setManualQuery] = useState("");
  const [attendee, setAttendee] = useState<VerifiedAttendee | null>(null);
  const [duplicateMatches, setDuplicateMatches] = useState<VerifiedAttendee[]>(
    []
  );
  const [loadingLookup, setLoadingLookup] = useState(false);
  const [claiming, setClaiming] = useState(false);
  const [feedback, setFeedback] = useState<{
    type: "success" | "error" | "warning";
    text: string;
  } | null>(null);

  // 🎉 Verification Completed Modal State
  const [completedModalData, setCompletedModalData] = useState<{
    attendee: VerifiedAttendee;
    syncState: "syncing" | "synced" | "offline-queued";
    verifiedAt: string;
  } | null>(null);

  // 📡 Offline Queue & Network Status State
  const [isOnline, setIsOnline] = useState(true);
  const [offlineQueue, setOfflineQueue] = useState<QueuedClaim[]>([]);
  const [syncingQueue, setSyncingQueue] = useState(false);

  // 📷 Direct Html5Qrcode Camera State
  const [isScanning, setIsScanning] = useState(false);
  const [cameraError, setCameraError] = useState<string | null>(null);
  const html5QrRef = useRef<Html5Qrcode | null>(null);
  const lastScannedRef = useRef<{ text: string; time: number }>({
    text: "",
    time: 0,
  });

  // Guards against scanning behind open modal & concurrent queue flushes
  const scannerPausedRef = useRef(false);
  const isFlushingRef = useRef(false);

  useEffect(() => {
    scannerPausedRef.current = Boolean(completedModalData || loadingLookup);
  }, [completedModalData, loadingLookup]);

  // Preload & unlock audio on first user touch/click
  useEffect(() => {
    getSoundClips();
    const handleFirstInteraction = () => {
      unlockMediaAudio();
    };
    window.addEventListener("pointerdown", handleFirstInteraction, {
      passive: true,
    });
    window.addEventListener("touchstart", handleFirstInteraction, {
      passive: true,
    });
    return () => {
      window.removeEventListener("pointerdown", handleFirstInteraction);
      window.removeEventListener("touchstart", handleFirstInteraction);
    };
  }, []);

  // Restore staff password unlock, Auto-Claim preference & offline queue
  useEffect(() => {
    if (typeof window === "undefined") return;

    if (sessionStorage.getItem(STAFF_SESSION_KEY) === "true") {
      setStaffUnlocked(true);
    }

    const savedAutoClaim = localStorage.getItem(AUTO_CLAIM_PREF_KEY);
    if (savedAutoClaim !== null) {
      setAutoClaimOnScan(savedAutoClaim === "true");
    }

    setIsOnline(navigator.onLine);
    try {
      const savedQueue = localStorage.getItem(OFFLINE_QUEUE_KEY);
      if (savedQueue) {
        setOfflineQueue(JSON.parse(savedQueue));
      }
    } catch {
      // Ignore corrupt storage
    }
  }, []);

  const toggleAutoClaimMode = () => {
    unlockMediaAudio();
    setAutoClaimOnScan((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(AUTO_CLAIM_PREF_KEY, String(next));
      } catch {
        // Ignore storage errors
      }
      return next;
    });
  };

  const persistQueue = useCallback((nextQueue: QueuedClaim[]) => {
    setOfflineQueue(nextQueue);
    try {
      localStorage.setItem(OFFLINE_QUEUE_KEY, JSON.stringify(nextQueue));
    } catch {
      // Ignore storage quota errors
    }
  }, []);

  // 🔄 Flush Offline Queue safely (with concurrency lock)
  const flushOfflineQueue = useCallback(async () => {
    if (
      typeof window === "undefined" ||
      !navigator.onLine ||
      isFlushingRef.current
    ) {
      return;
    }

    let currentQueue: QueuedClaim[] = [];
    try {
      const raw = localStorage.getItem(OFFLINE_QUEUE_KEY);
      currentQueue = raw ? JSON.parse(raw) : [];
    } catch {
      currentQueue = [];
    }

    if (currentQueue.length === 0) return;

    isFlushingRef.current = true;
    setSyncingQueue(true);
    const remaining: QueuedClaim[] = [];

    try {
      for (const item of currentQueue) {
        try {
          const res = await fetch("/api/event-verify", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              rowIndex: item.rowIndex,
              email: item.email,
              name: item.name,
            }),
          });
          if (!res.ok) {
            remaining.push(item);
          }
        } catch {
          remaining.push(item);
        }
      }

      persistQueue(remaining);

      if (remaining.length === 0 && currentQueue.length > 0) {
        triggerStaffFeedback("success");
        setFeedback({
          type: "success",
          text: `ซิงค์ข้อมูลที่บันทึกแบบออฟไลน์ทั้งหมด (${currentQueue.length} รายการ) เข้า Google Sheets สำเร็จแล้ว!`,
        });
      }
    } finally {
      isFlushingRef.current = false;
      setSyncingQueue(false);
    }
  }, [persistQueue]);

  useEffect(() => {
    const handleOnline = () => {
      setIsOnline(true);
      flushOfflineQueue();
    };
    const handleOffline = () => setIsOnline(false);

    window.addEventListener("online", handleOnline);
    window.addEventListener("offline", handleOffline);
    flushOfflineQueue();

    return () => {
      window.removeEventListener("online", handleOnline);
      window.removeEventListener("offline", handleOffline);
    };
  }, [flushOfflineQueue]);

  // Optional Google Admin check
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

  // 📱 Keep staff phone screen awake while scanner is unlocked
  useEffect(() => {
    if (!hasAccess || typeof navigator === "undefined" || !("wakeLock" in navigator)) {
      return;
    }

    let wakeLock: WakeLockSentinel | null = null;
    const requestWakeLock = async () => {
      try {
        wakeLock = await navigator.wakeLock.request("screen");
      } catch {
        // Ignore if low battery or unsupported browser
      }
    };

    requestWakeLock();
    const handleVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        requestWakeLock();
      }
    };

    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => {
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      wakeLock?.release().catch(() => {});
    };
  }, [hasAccess]);

  // 🔑 Verify Staff Event Password
  const handlePasswordLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    unlockMediaAudio();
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
      triggerStaffFeedback("found");
    } catch (err: unknown) {
      triggerStaffFeedback("error");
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
    setDuplicateMatches([]);
    setCompletedModalData(null);
    setFeedback(null);
  };

  // ⚡ Optimistic Claim Execution (Reads latest queue directly from localStorage)
  const executeClaimForRecord = useCallback(
    async (record: VerifiedAttendee, isAutoTriggered = false) => {
      setClaiming(true);
      setFeedback(null);

      const claimedRecord = { ...record, status: "CLAIMED" };
      const nowIso = new Date().toISOString();

      setAttendee(claimedRecord);
      setCompletedModalData({
        attendee: claimedRecord,
        syncState:
          typeof navigator !== "undefined" && !navigator.onLine
            ? "offline-queued"
            : "syncing",
        verifiedAt: nowIso,
      });
      triggerStaffFeedback("success");

      const queueForOfflineSync = () => {
        let latestQueue: QueuedClaim[] = [];
        try {
          const raw = localStorage.getItem(OFFLINE_QUEUE_KEY);
          latestQueue = raw ? JSON.parse(raw) : [];
        } catch {
          latestQueue = [];
        }

        const alreadyQueued = latestQueue.some(
          (q) => q.rowIndex === record.rowIndex
        );
        if (!alreadyQueued) {
          persistQueue([
            ...latestQueue,
            {
              rowIndex: record.rowIndex,
              email: record.email,
              name: record.name,
              queuedAt: nowIso,
            },
          ]);
        }

        setCompletedModalData((prev) =>
          prev && prev.attendee.rowIndex === record.rowIndex
            ? { ...prev, syncState: "offline-queued" }
            : prev
        );
      };

      if (typeof navigator !== "undefined" && !navigator.onLine) {
        queueForOfflineSync();
        setClaiming(false);
        return;
      }

      try {
        const res = await fetch("/api/event-verify", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            rowIndex: record.rowIndex,
            email: record.email,
            name: record.name,
          }),
        });

        const data = await res.json();
        if (!res.ok) {
          throw new Error(data.error || "Failed to verify attendee");
        }

        setCompletedModalData((prev) =>
          prev && prev.attendee.rowIndex === record.rowIndex
            ? { ...prev, syncState: "synced" }
            : prev
        );
        setFeedback({
          type: "success",
          text: `${isAutoTriggered ? "⚡ Auto-Claim สำเร็จ! " : ""}ยืนยันสิทธิ์ให้คุณ "${record.name}" เรียบร้อยแล้ว`,
        });
      } catch {
        queueForOfflineSync();
      } finally {
        setClaiming(false);
      }
    },
    [persistQueue]
  );

  // Select a single attendee record
  const selectAttendeeRecord = useCallback(
    async (record: VerifiedAttendee, fromQrScan = false) => {
      const isQueuedLocally = offlineQueue.some(
        (q) => q.rowIndex === record.rowIndex
      );
      const effectiveStatus = isQueuedLocally ? "CLAIMED" : record.status;

      setDuplicateMatches([]);
      setAttendee({ ...record, status: effectiveStatus });

      if (effectiveStatus === "CLAIMED") {
        triggerStaffFeedback("warning");
        setFeedback({
          type: "warning",
          text: `⚠️ คุณ "${record.name}" เคยยืนยันตัวตนและรับสิทธิ์ไปแล้ว`,
        });
        return;
      }

      // If duplicate name was already claimed under another email, pause Auto-Claim so staff can inspect
      if (record.duplicateNameWarning) {
        triggerStaffFeedback("warning");
        setFeedback({
          type: "warning",
          text: `⚠️ พบชื่อ "${record.name}" เคยยืนยันสิทธิ์ไปแล้วด้วยอีเมลอื่น กรุณาตรวจสอบก่อนกดยืนยัน`,
        });
        return;
      }

      if (fromQrScan && autoClaimOnScan) {
        await executeClaimForRecord(record, true);
      } else {
        triggerStaffFeedback("found");
      }
    },
    [offlineQueue, autoClaimOnScan, executeClaimForRecord]
  );

  // 🔍 Lookup Attendee(s) by Email, Name, or Telephone Number
  const lookupAttendee = useCallback(
    async (rawQuery: string, fromQrScan = false) => {
      const cleaned = rawQuery.trim();
      if (!cleaned) return;

      setLoadingLookup(true);
      setFeedback(null);
      setAttendee(null);
      setDuplicateMatches([]);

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
          triggerStaffFeedback("error");
          setFeedback({
            type: "error",
            text: `ไม่พบข้อมูล "${cleaned}" ในระบบลงทะเบียน (ตรวจสอบอีเมล ชื่อ-นามสกุล หรือเบอร์โทรศัพท์อีกครั้ง)`,
          });
          return;
        }

        const matches: VerifiedAttendee[] = Array.isArray(data.matches)
          ? data.matches
          : [
              {
                found: true,
                rowIndex: data.rowIndex,
                checkinId: data.checkinId,
                email: data.email || "N/A",
                name: data.name || "N/A",
                phone: data.phone || "N/A",
                status: data.status || "NOT CLAIMED",
                duplicateNameWarning: Boolean(data.duplicateNameWarning),
                duplicateClaimedDetails: data.duplicateClaimedDetails || [],
              },
            ];

        if (matches.length > 1) {
          triggerStaffFeedback("warning");
          setDuplicateMatches(matches);
          setFeedback({
            type: "warning",
            text: `พบรายชื่อที่ตรงกัน ${matches.length} รายการ กรุณาเลือกผู้เข้าร่วมจากเบอร์โทรหรืออีเมลด้านล่าง`,
          });
          return;
        }

        await selectAttendeeRecord(matches[0], fromQrScan);
      } catch (err: unknown) {
        triggerStaffFeedback("error");
        const message =
          err instanceof Error ? err.message : "เกิดข้อผิดพลาดในการค้นหาข้อมูล";
        setFeedback({ type: "error", text: message });
      } finally {
        setLoadingLookup(false);
      }
    },
    [selectAttendeeRecord]
  );

  // 📷 Start Camera & Trigger Browser Permission Prompt
  const startScanner = useCallback(async () => {
    unlockMediaAudio();
    setCameraError(null);

    if (typeof window !== "undefined" && !window.isSecureContext) {
      setCameraError(
        "เบราว์เซอร์บล็อกกล้องเนื่องจากไม่ได้เปิดผ่าน HTTPS กรุณาเข้าผ่าน https:// หรือ localhost"
      );
      return;
    }

    try {
      await stopScanner();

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
          if (scannerPausedRef.current) return;

          const scannedValue = decodedText.trim();
          if (!scannedValue) return;

          const now = Date.now();
          if (
            lastScannedRef.current.text === scannedValue &&
            now - lastScannedRef.current.time < 3500
          ) {
            return;
          }
          lastScannedRef.current = { text: scannedValue, time: now };

          setManualQuery(scannedValue);
          lookupAttendee(scannedValue, true);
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

  const handleConfirmVerify = async () => {
    unlockMediaAudio();
    if (!attendee || claiming) return;
    await executeClaimForRecord(attendee, false);
  };

  const handleManualSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    unlockMediaAudio();
    if (!manualQuery.trim()) return;
    lookupAttendee(manualQuery, false);
  };

  const handleCloseCompletedModal = () => {
    unlockMediaAudio();
    setCompletedModalData(null);
    setManualQuery("");
    setAttendee(null);
    setDuplicateMatches([]);
    setFeedback(null);
  };

  const handleReset = () => {
    unlockMediaAudio();
    setCompletedModalData(null);
    setManualQuery("");
    setAttendee(null);
    setDuplicateMatches([]);
    setFeedback(null);
    lastScannedRef.current = { text: "", time: 0 };
  };

  // ============================================================================
  // 🔐 STAFF PASSWORD GATE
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
    <main className="min-h-screen bg-gray-900 text-white py-8 px-4 relative">
      {/* ========================================================================
          ⏳ INSTANT SCANNING / VERIFYING LOADING OVERLAY
      ======================================================================== */}
      {loadingLookup && !completedModalData && (
        <div
          className="fixed inset-0 z-40 bg-black/75 backdrop-blur-sm flex flex-col items-center justify-center p-6 text-center"
          role="status"
          aria-live="polite"
        >
          <div className="bg-gray-900/95 border border-white/20 rounded-3xl p-8 max-w-xs w-full shadow-2xl flex flex-col items-center space-y-4">
            <div className="w-16 h-16 rounded-full border-4 border-red-500/30 border-t-red-500 animate-spin" />
            <div>
              <p className="text-lg font-extrabold text-white">
                กำลังตรวจสอบข้อมูล...
              </p>
              <p className="text-xs text-gray-400 mt-1">
                กรุณารอสักครู่ ระบบกำลังยืนยันสิทธิ์
              </p>
            </div>
          </div>
        </div>
      )}

      {/* ========================================================================
          🎉 VERIFICATION COMPLETED MODAL
      ======================================================================== */}
      {completedModalData && (
        <div
          className="fixed inset-0 z-50 bg-black/80 backdrop-blur-md flex items-center justify-center p-4"
          role="dialog"
          aria-modal="true"
        >
          <div className="w-full max-w-md bg-gradient-to-b from-emerald-950 via-gray-900 to-gray-950 border-2 border-emerald-400/60 rounded-3xl p-7 shadow-[0_0_50px_rgba(16,185,129,0.4)] text-center space-y-5">
            <div className="w-20 h-20 bg-emerald-500 rounded-full flex items-center justify-center mx-auto shadow-[0_0_30px_rgba(16,185,129,0.7)]">
              <svg
                className="w-11 h-11 text-white"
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

            <div>
              <span className="inline-block px-3.5 py-1 rounded-full bg-emerald-500/20 border border-emerald-400/40 text-emerald-300 text-xs font-extrabold uppercase tracking-widest mb-2">
                Verification Completed
              </span>
              <h2 className="text-2xl font-extrabold text-white">
                ยืนยันสิทธิ์สำเร็จ!
              </h2>
              <p className="text-xs text-gray-400 mt-1">
                Row #{completedModalData.attendee.rowIndex} •{" "}
                {new Date(completedModalData.verifiedAt).toLocaleTimeString(
                  "th-TH",
                  { hour: "2-digit", minute: "2-digit", second: "2-digit" }
                )}
              </p>
            </div>

            <div className="bg-black/50 border border-white/15 rounded-2xl p-4 text-left space-y-3">
              <div>
                <p className="text-[11px] uppercase tracking-wider text-gray-400">
                  ชื่อ-นามสกุล (Name)
                </p>
                <p className="text-xl font-extrabold text-white mt-0.5">
                  {completedModalData.attendee.name}
                </p>
              </div>

              <div className="grid grid-cols-1 gap-2.5 pt-2 border-t border-white/10">
                <div>
                  <p className="text-[11px] uppercase tracking-wider text-gray-400">
                    เบอร์โทรศัพท์ (Tel)
                  </p>
                  <p className="text-base font-mono font-bold text-emerald-300">
                    {completedModalData.attendee.phone}
                  </p>
                </div>

                <div>
                  <p className="text-[11px] uppercase tracking-wider text-gray-400">
                    อีเมล (Email)
                  </p>
                  <p className="text-sm font-mono text-gray-200 break-all">
                    {completedModalData.attendee.email}
                  </p>
                </div>
              </div>
            </div>

            {completedModalData.syncState === "syncing" && (
              <p className="text-xs text-emerald-300/90 flex items-center justify-center gap-2">
                <span className="w-3 h-3 rounded-full border-2 border-emerald-300 border-t-transparent animate-spin" />
                <span>กำลังบันทึกข้อมูลลง Google Sheets...</span>
              </p>
            )}

            {completedModalData.syncState === "offline-queued" && (
              <p className="text-xs text-amber-300 bg-amber-500/15 border border-amber-400/30 rounded-xl p-2.5">
                📡 บันทึกในคิวออฟไลน์แล้ว จะซิงค์เข้า Google Sheets อัตโนมัติเมื่อออนไลน์
              </p>
            )}

            <button
              type="button"
              onClick={handleCloseCompletedModal}
              autoFocus
              className="w-full py-4 px-6 rounded-2xl bg-emerald-500 hover:bg-emerald-400 text-gray-950 font-extrabold text-lg shadow-lg transition-all cursor-pointer"
            >
              ปิดหน้าต่าง / สแกนคนถัดไป (Close)
            </button>
          </div>
        </div>
      )}

      <div className="max-w-xl mx-auto space-y-6">
        {/* Offline / Pending Sync Status Banner */}
        {(!isOnline || offlineQueue.length > 0) && (
          <div className="p-3.5 rounded-2xl bg-amber-500/20 border border-amber-400/50 text-amber-200 text-xs flex items-center justify-between gap-3">
            <div>
              <p className="font-bold">
                {!isOnline
                  ? "📡 โหมดออฟไลน์ (ไม่มีสัญญาณอินเทอร์เน็ต)"
                  : `⏳ มีรายการรอซิงค์ ${offlineQueue.length} รายการ`}
              </p>
              <p className="text-amber-300/80 mt-0.5">
                {offlineQueue.length > 0
                  ? `บันทึกคิวไว้ในเครื่องแล้ว ${offlineQueue.length} คน`
                  : "สามารถสแกนและกดยืนยันสิทธิ์ต่อได้ ระบบจะซิงค์ให้อัตโนมัติเมื่อออนไลน์"}
              </p>
            </div>
            {isOnline && offlineQueue.length > 0 && (
              <button
                type="button"
                onClick={flushOfflineQueue}
                disabled={syncingQueue}
                className="px-3.5 py-2 rounded-xl bg-amber-400 hover:bg-amber-300 text-gray-950 font-bold whitespace-nowrap cursor-pointer"
              >
                {syncingQueue ? "กำลังซิงค์..." : "ซิงค์ทันที"}
              </button>
            )}
          </div>
        )}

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

          <div className="mt-2 flex items-center justify-center gap-4">
            <button
              type="button"
              onClick={() => {
                unlockMediaAudio();
                triggerStaffFeedback("success");
              }}
              className="text-xs text-emerald-400 hover:text-emerald-300 underline transition-colors cursor-pointer"
            >
              🔊 ทดสอบเสียงแจ้งเตือน
            </button>

            {staffUnlocked && !isGoogleAdmin && (
              <button
                type="button"
                onClick={handleStaffLogout}
                className="text-xs text-gray-400 hover:text-red-400 underline transition-colors cursor-pointer"
              >
                ล็อกหน้าจอเจ้าหน้าที่ (Lock)
              </button>
            )}
          </div>
        </div>

        {/* ⚡ Auto-Claim on Scan Mode Toggle Card */}
        <div className="bg-black/40 border border-white/15 rounded-2xl p-4 flex items-center justify-between gap-4">
          <div>
            <div className="flex items-center gap-2">
              <span className="text-sm font-bold text-white">
                ⚡ Auto-Claim on Scan
              </span>
              <span
                className={`px-2 py-0.5 rounded-full text-[10px] font-black uppercase ${
                  autoClaimOnScan
                    ? "bg-emerald-500/20 text-emerald-300 border border-emerald-400/40"
                    : "bg-gray-700 text-gray-300"
                }`}
              >
                {autoClaimOnScan ? "ON" : "OFF"}
              </span>
            </div>
            <p className="text-xs text-gray-400 mt-0.5">
              {autoClaimOnScan
                ? "สแกน QR Code ปุ๊บๆ ยืนยันสิทธิ์ ปั๊ปๆ อัตโนมัติทันทีไม่ต้องกดปุ่มซ้ำ"
                : "สแกนแล้วแสดงข้อมูลให้เจ้าหน้าที่ตรวจสอบก่อนกดปุ่มยืนยันสิทธิ์"}
            </p>
          </div>

          <button
            type="button"
            role="switch"
            aria-checked={autoClaimOnScan}
            onClick={toggleAutoClaimMode}
            className={`relative inline-flex h-7 w-12 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out focus:outline-none ${
              autoClaimOnScan ? "bg-emerald-500" : "bg-gray-700"
            }`}
          >
            <span
              className={`pointer-events-none inline-block h-6 w-6 transform rounded-full bg-white shadow ring-0 transition duration-200 ease-in-out ${
                autoClaimOnScan ? "translate-x-5" : "translate-x-0"
              }`}
            />
          </button>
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

          <form
            onSubmit={handleManualSubmit}
            className="flex flex-col sm:flex-row gap-3"
          >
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
                  : "bg-amber-500/15 border-amber-500/40 text-amber-200"
            }`}
          >
            {feedback.text}
          </div>
        )}

        {/* 👥 Duplicate Name Disambiguation Picker */}
        {duplicateMatches.length > 1 && (
          <div className="bg-white/10 backdrop-blur-lg border border-amber-400/40 rounded-3xl p-5 shadow-2xl space-y-3">
            <p className="text-xs font-bold uppercase tracking-wider text-amber-300">
              เลือกรายชื่อที่ตรงกับผู้เข้าร่วมงาน ({duplicateMatches.length} คน)
            </p>
            <div className="space-y-2">
              {duplicateMatches.map((match) => (
                <button
                  key={`${match.rowIndex}-${match.email}`}
                  type="button"
                  onClick={() => selectAttendeeRecord(match, false)}
                  className="w-full text-left p-3.5 rounded-2xl bg-black/40 hover:bg-white/15 border border-white/10 transition-all flex items-center justify-between gap-3 cursor-pointer"
                >
                  <div className="min-w-0">
                    <p className="font-bold text-white truncate">
                      {match.name}{" "}
                      <span className="text-xs text-gray-400 font-normal">
                        (Row #{match.rowIndex})
                      </span>
                    </p>
                    <p className="text-xs text-gray-300 font-mono truncate">
                      📞 {match.phone} • ✉️ {match.email}
                    </p>
                    {match.duplicateNameWarning && (
                      <p className="text-[11px] text-amber-300 mt-1">
                        ⚠️ ชื่อนี้เคยเช็คอินแล้วด้วยอีเมลอื่น
                      </p>
                    )}
                  </div>
                  <span
                    className={`px-2.5 py-1 rounded-full text-[10px] font-black uppercase shrink-0 ${
                      match.status === "CLAIMED"
                        ? "bg-emerald-500/20 text-emerald-300 border border-emerald-400/40"
                        : "bg-amber-500/20 text-amber-300 border border-amber-400/40"
                    }`}
                  >
                    {match.status}
                  </span>
                </button>
              ))}
            </div>
          </div>
        )}

        {/* Attendee Verification Result Card */}
        {attendee && attendee.found && !completedModalData && (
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

            {/* ⚠️ Duplicate Name Warning Banner */}
            {attendee.duplicateNameWarning && (
              <div className="p-4 rounded-2xl bg-amber-500/20 border-2 border-amber-400 text-amber-100 text-left space-y-1.5 shadow-lg">
                <div className="flex items-center gap-2 font-bold text-amber-300 text-sm">
                  <span>⚠️ พบชื่อ-นามสกุลซ้ำที่เช็คอินไปแล้ว!</span>
                </div>
                <p className="text-xs text-amber-100/90 leading-relaxed">
                  ชื่อ <strong>{attendee.name}</strong> เคยยืนยันสิทธิ์ไปแล้วด้วยข้อมูลอื่น
                  กรุณาตรวจสอบบัตรประชาชนว่าไม่ใช่คนเดียวกันที่ลงทะเบียนซ้ำหลายอีเมล:
                </p>
                {attendee.duplicateClaimedDetails?.map((dup) => (
                  <div
                    key={dup.rowIndex}
                    className="text-xs font-mono bg-black/40 px-3 py-1.5 rounded-lg border border-amber-400/30 text-amber-200"
                  >
                    • แถวที่ {dup.rowIndex}: {dup.email} ({dup.phone})
                  </div>
                ))}
              </div>
            )}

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