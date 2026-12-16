// app/new-year-party/admin/page.tsx
"use client";

import { useSession } from "next-auth/react";
import { useState, useEffect, useCallback } from "react";
import { db } from "@/lib/firebase";
import { doc, setDoc } from "firebase/firestore";

type Prize = {
  name: string;
  qty?: number;
  value: string;
  supporter: string;
  image?: string;
};

export default function NewYearPartyRemoteControl() {
  const { data: session, status } = useSession();

  const [prizeInput, setPrizeInput] = useState("");
  const [prizeSupporter, setPrizeSupporter] = useState("");
  const [prizeImage, setPrizeImage] = useState("");
  const [prizesList, setPrizesList] = useState<Prize[]>([]);
  const [isLoadingPrizes, setIsLoadingPrizes] = useState(true);
  const [useCustomPrize, setUseCustomPrize] = useState(false);

  const [searchTerm, setSearchTerm] = useState("");
  const [qtyInput, setQtyInput] = useState(1);
  const [isGrandPrize, setIsGrandPrize] = useState(false);
  const [isProcessing, setIsProcessing] = useState(false);

  const EXTRA_NEW_YEAR_ADMINS = [
    "sophisa.p@ihavecpu.com",
    "nichapa.w@ihavecpu.com",
  ];

const adminEmails = [
    ...(process.env.NEXT_PUBLIC_ADMIN_EMAIL || "")
      .split(",")
      .map((email) => email.trim().toLowerCase())
      .filter(Boolean),
    ...EXTRA_NEW_YEAR_ADMINS,
  ];

  const isAdmin = session?.user?.email
    ? adminEmails.includes(session.user.email.toLowerCase().trim())
    : false;

  const applyPrizeSelection = useCallback((selected: Prize) => {
    setPrizeInput(selected.name);
    setPrizeSupporter(selected.supporter || "");
    setPrizeImage(selected.image || "");
    setQtyInput(
      typeof selected.qty === "number" && selected.qty > 0 ? selected.qty : 1
    );
  }, []);

  const fetchPrizes = useCallback(
    async (preserveSelection = false) => {
      setIsLoadingPrizes(true);
      try {
        const res = await fetch("/api/get-new-year-prizes", {
          cache: "no-store",
        });
        const data = await res.json();

        if (data.prizes && data.prizes.length > 0) {
          setPrizesList(data.prizes);
          setUseCustomPrize(false);

          if (!preserveSelection) {
            applyPrizeSelection(data.prizes[0]);
          } else {
            const matched = data.prizes.find(
              (p: Prize) => p.name === prizeInput
            );
            if (matched) {
              applyPrizeSelection(matched);
            } else {
              applyPrizeSelection(data.prizes[0]);
            }
          }
        } else {
          setPrizesList([]);
          setUseCustomPrize(true);
        }
      } catch (error) {
        console.error("Failed to fetch New Year prizes", error);
        setUseCustomPrize(true);
      } finally {
        setIsLoadingPrizes(false);
      }
    },
    [applyPrizeSelection, prizeInput]
  );

  useEffect(() => {
    if (isAdmin) {
      fetchPrizes(false);
    } else if (status !== "loading") {
      setIsLoadingPrizes(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isAdmin, status]);

  const filteredPrizes = prizesList.filter(
    (p) =>
      p.name.toLowerCase().includes(searchTerm.toLowerCase()) ||
      p.supporter?.toLowerCase().includes(searchTerm.toLowerCase())
  );

  const handlePrizeDropdownChange = (
    e: React.ChangeEvent<HTMLSelectElement>
  ) => {
    const selectedName = e.target.value;
    const selectedPrize = prizesList.find((p) => p.name === selectedName);
    if (selectedPrize) {
      applyPrizeSelection(selectedPrize);
    } else {
      setPrizeInput(selectedName);
    }
  };

  const handleDrawWinner = async () => {
    if (!prizeInput.trim())
      return alert("กรุณาเลือกหรือพิมพ์ชื่อของรางวัลก่อนสุ่ม!");
    if (!confirm(`Ready to draw ${qtyInput} winner(s) for: ${prizeInput}?`))
      return;
    setIsProcessing(true);

    try {
      const eventRef = doc(db, "events", "ihavecpu-new-year-party");

      const selectedPrizeObj = !useCustomPrize
        ? prizesList.find((p) => p.name === prizeInput)
        : undefined;
      const currentImage = selectedPrizeObj?.image || prizeImage || null;
      const currentSupporter = prizeSupporter.trim() || null;

      await setDoc(
        eventRef,
        {
          isDrawing: true,
          currentWinners: [],
          prize: prizeInput.trim(),
          prizeSupporter: currentSupporter,
          prizeImage: currentImage,
          isGrandPrize: isGrandPrize,
        },
        { merge: true }
      );

      const res = await fetch("/api/new-year-draw", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          qty: Number(qtyInput),
          prizeName: prizeInput.trim(),
        }),
      });
      const data = await res.json();

      if (!res.ok) throw new Error(data.error || "Draw failed");

      const safeWinners: string[] = Array.isArray(data.winnerNames)
        ? data.winnerNames
        : Array.isArray(data.currentWinners)
          ? data.currentWinners
          : data.winner
            ? [data.winner]
            : [];

      await new Promise((resolve) =>
        setTimeout(resolve, isGrandPrize ? 5000 : 3000)
      );

      await setDoc(
        eventRef,
        {
          isDrawing: false,
          currentWinners: safeWinners,
        },
        { merge: true }
      );
    } catch (error: unknown) {
      console.error(error);
      alert(error instanceof Error ? error.message : "Draw failed");
      await setDoc(
        doc(db, "events", "ihavecpu-new-year-party"),
        { isDrawing: false, currentWinners: [] },
        { merge: true }
      );
    } finally {
      setIsProcessing(false);
    }
  };

  const handleResetScreen = async () => {
    if (!confirm("Reset the TV back to the waiting screen?")) return;
    await setDoc(
      doc(db, "events", "ihavecpu-new-year-party"),
      {
        isDrawing: false,
        currentWinners: [],
        prize: null,
        prizeSupporter: null,
        prizeImage: null,
        isGrandPrize: false,
      },
      { merge: true }
    );
    setIsGrandPrize(false);
  };

  if (status === "loading")
    return <div className="p-10 text-center">Loading...</div>;
  if (!session || !isAdmin)
    return (
      <div className="p-10 text-center text-red-500 font-bold">
        Access Denied.
      </div>
    );

  return (
    <div className="min-h-screen bg-gray-100 p-4 md:p-10 flex justify-center items-start">
      <div className="max-w-lg w-full bg-white rounded-3xl shadow-xl border border-gray-200 overflow-hidden mt-4">
        {/* Header */}
        <div className="bg-gradient-to-r from-indigo-950 via-purple-900 to-pink-900 text-white p-6 text-center">
          <span className="text-amber-300 font-extrabold text-xs tracking-widest uppercase mb-1 block">
            Remote Control
          </span>
          <h1 className="text-2xl font-black">iHAVECPU New Year Party</h1>
        </div>

        <div className="p-6 md:p-8 space-y-6">
          {/* ================================================================
              PRIZE SELECTION SECTION
          ================================================================ */}
          <div className="space-y-3">
            <div className="flex items-center justify-between gap-2">
              <label className="text-sm font-extrabold text-gray-800">
                🎁 เลือกของรางวัล (Prize Selection)
              </label>

              <div className="flex items-center gap-3">
                <button
                  type="button"
                  onClick={() => fetchPrizes(true)}
                  disabled={isLoadingPrizes}
                  className="text-xs font-bold text-indigo-600 hover:text-indigo-800 underline cursor-pointer"
                >
                  🔄 รีเฟรชรายการ
                </button>

                {prizesList.length > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      setUseCustomPrize((prev) => {
                        const next = !prev;
                        if (!next && prizesList.length > 0) {
                          applyPrizeSelection(prizesList[0]);
                        } else {
                          setPrizeInput("");
                          setPrizeSupporter("");
                          setPrizeImage("");
                          setQtyInput(1);
                        }
                        return next;
                      });
                    }}
                    className="text-xs font-bold text-pink-600 hover:underline cursor-pointer"
                  >
                    {useCustomPrize
                      ? "เลือกจาก Google Sheet"
                      : "+ พิมพ์รางวัลเอง"}
                  </button>
                )}
              </div>
            </div>

            {isLoadingPrizes ? (
              <div className="w-full p-4 border text-gray-500 bg-gray-50 border-gray-300 rounded-xl font-bold text-base animate-pulse">
                กำลังโหลดรายการของรางวัลจาก Google Sheet...
              </div>
            ) : !useCustomPrize && prizesList.length > 0 ? (
              <div className="space-y-3">
                {/* Search Input */}
                <input
                  type="text"
                  value={searchTerm}
                  onChange={(e) => setSearchTerm(e.target.value)}
                  placeholder="🔍 ค้นหาชื่อของรางวัล หรือ Support By..."
                  className="w-full px-4 py-2.5 border text-black border-gray-300 rounded-xl text-sm focus:ring-2 focus:ring-purple-500 outline-none"
                />

                {/* Quick Dropdown */}
                <select
                  value={prizeInput}
                  onChange={handlePrizeDropdownChange}
                  className="w-full p-3.5 border-2 text-black border-purple-200 rounded-xl font-bold text-base focus:ring-2 focus:ring-purple-500 outline-none bg-purple-50/40 cursor-pointer"
                >
                  {filteredPrizes.map((prize, index) => (
                    <option key={`${prize.name}-${index}`} value={prize.name}>
                      {index + 1}. {prize.name}
                      {typeof prize.qty === "number" ? ` (${prize.qty} รางวัล)` : ""}
                      {prize.supporter ? ` — Support By: ${prize.supporter}` : ""}
                    </option>
                  ))}
                </select>

                {/* Scrollable Clickable Prize Cards */}
                {filteredPrizes.length > 0 ? (
                  <div className="max-h-56 overflow-y-auto space-y-2 pr-1 border border-gray-200 rounded-2xl p-2 bg-gray-50">
                    {filteredPrizes.map((item, idx) => {
                      const isSelected = item.name === prizeInput;
                      return (
                        <button
                          key={`${item.name}-${idx}`}
                          type="button"
                          onClick={() => applyPrizeSelection(item)}
                          className={`w-full text-left px-3.5 py-2.5 rounded-xl border transition-all flex items-center justify-between gap-2 cursor-pointer ${
                            isSelected
                              ? "bg-purple-600 text-white border-purple-700 shadow-sm"
                              : "bg-white hover:bg-purple-50 text-gray-900 border-gray-200"
                          }`}
                        >
                          <div className="min-w-0">
                            <p className="font-bold text-sm truncate">
                              {item.name}
                            </p>
                            {item.supporter && (
                              <p
                                className={`text-xs truncate ${
                                  isSelected
                                    ? "text-purple-100"
                                    : "text-gray-500"
                                }`}
                              >
                                Support By: {item.supporter}
                              </p>
                            )}
                          </div>

                          <div className="flex items-center gap-1.5 shrink-0">
                            {typeof item.qty === "number" && (
                              <span
                                className={`text-[11px] font-extrabold px-2 py-0.5 rounded-full ${
                                  isSelected
                                    ? "bg-purple-800 text-amber-200"
                                    : "bg-indigo-100 text-indigo-800"
                                }`}
                              >
                                x{item.qty}
                              </span>
                            )}
                            {isSelected && (
                              <span className="text-xs font-black px-2 py-0.5 rounded-full bg-white text-purple-700">
                                ✓ เลือกอยู่
                              </span>
                            )}
                          </div>
                        </button>
                      );
                    })}
                  </div>
                ) : (
                  <div className="p-4 border text-center text-gray-500 bg-gray-50 border-gray-300 rounded-xl text-sm font-semibold">
                    ไม่พบของรางวัลที่ตรงกับ "{searchTerm}"
                  </div>
                )}
              </div>
            ) : (
              /* Custom Manual Prize Input */
              <div className="space-y-2.5">
                <input
                  type="text"
                  value={prizeInput}
                  onChange={(e) => setPrizeInput(e.target.value)}
                  placeholder="พิมพ์ชื่อของรางวัล เช่น ทองคำ 1 สลึง, iPhone..."
                  className="w-full p-3.5 border text-black border-gray-300 rounded-xl font-bold text-base focus:ring-2 focus:ring-purple-500 outline-none"
                />
                <input
                  type="text"
                  value={prizeSupporter}
                  onChange={(e) => setPrizeSupporter(e.target.value)}
                  placeholder="Support By (ไม่บังคับ) เช่น ASUS, NVIDIA, iHAVECPU..."
                  className="w-full p-3 border text-black border-gray-300 rounded-xl text-sm focus:ring-2 focus:ring-purple-500 outline-none"
                />
              </div>
            )}

            {/* Selected Prize Summary Preview */}
            {prizeInput.trim() && (
              <div className="p-3.5 rounded-2xl bg-amber-50 border border-amber-200 flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <p className="text-[11px] font-bold uppercase tracking-wider text-amber-700">
                    รางวัลที่จะขึ้นหน้าจอ TV • สุ่ม {qtyInput} รางวัล
                  </p>
                  <p className="text-base font-black text-gray-900 truncate">
                    {prizeInput}
                  </p>
                  {prizeSupporter && (
                    <p className="text-xs font-semibold text-amber-800 truncate">
                      Support By: {prizeSupporter}
                    </p>
                  )}
                </div>
                <span className="text-2xl shrink-0">🎁</span>
              </div>
            )}
          </div>

          {/* Quantity Input (Auto-filled from Google Sheet Column B, still editable) */}
          <div>
            <div className="flex items-center justify-between mb-2">
              <label className="block text-sm font-extrabold text-gray-800">
                Quantity (จำนวนผู้โชคดี)
              </label>
              <span className="text-xs font-semibold text-gray-500">
                ดึงอัตโนมัติจาก Sheet (แก้ไขได้)
              </span>
            </div>
            <input
              type="number"
              min="1"
              max="50"
              value={qtyInput}
              onChange={(e) => setQtyInput(Number(e.target.value))}
              className="w-full p-3.5 border text-black border-gray-300 rounded-xl font-bold text-lg focus:ring-2 focus:ring-purple-500 outline-none"
            />
          </div>

          {/* Grand Prize Mode Toggle */}
          <div className="flex items-center space-x-3 bg-pink-50 p-4 rounded-xl border border-pink-200">
            <input
              type="checkbox"
              id="grandPrize"
              checked={isGrandPrize}
              onChange={(e) => setIsGrandPrize(e.target.checked)}
              className="w-6 h-6 text-pink-600 bg-white border-gray-300 rounded focus:ring-pink-500"
            />
            <label
              htmlFor="grandPrize"
              className="text-lg font-black text-pink-600 uppercase tracking-wide cursor-pointer flex-grow select-none"
            >
              🌟 Grand Prize Mode
            </label>
          </div>

          {/* Action Buttons */}
          <div className="space-y-3 pt-2">
            <button
              onClick={handleDrawWinner}
              disabled={isProcessing || isLoadingPrizes || !prizeInput.trim()}
              className={`w-full py-5 rounded-2xl font-black text-2xl shadow-lg transition-transform hover:scale-[1.02] active:scale-95 text-white cursor-pointer ${
                isGrandPrize
                  ? "bg-gradient-to-r from-amber-400 via-pink-500 to-purple-600 animate-pulse"
                  : "bg-gradient-to-r from-purple-600 to-pink-600 hover:from-purple-500 hover:to-pink-500 disabled:from-gray-400 disabled:to-gray-400"
              }`}
            >
              {isProcessing
                ? "Drawing..."
                : isGrandPrize
                  ? `👑 DRAW GRAND PRIZE!`
                  : `🎉 DRAW ${qtyInput} WINNER(S)`}
            </button>
            <button
              onClick={handleResetScreen}
              disabled={isProcessing}
              className="w-full bg-gray-200 hover:bg-gray-300 text-gray-800 py-3.5 rounded-2xl font-bold text-base transition-colors cursor-pointer"
            >
              Reset TV Screen
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}