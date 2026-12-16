/* eslint-disable react-hooks/set-state-in-effect */
"use client";

import Image from "next/image";
import { useEffect, useState } from "react";
import { db } from "@/lib/firebase";
import { doc, onSnapshot } from "firebase/firestore";

type PrizeItem = {
  name: string;
  qty?: number;
  image?: string;
  value?: string;
  supporter?: string;
};

const FLOATING_CHARMS = [
  { emoji: "🎈", top: "10%", left: "6%", size: "text-4xl", delay: "0s", duration: "6s" },
  { emoji: "✨", top: "18%", left: "88%", size: "text-3xl", delay: "1s", duration: "5s" },
  { emoji: "🎁", top: "72%", left: "7%", size: "text-4xl", delay: "0.5s", duration: "7s" },
  { emoji: "🎊", top: "75%", left: "89%", size: "text-4xl", delay: "1.5s", duration: "6.5s" },
  { emoji: "💖", top: "42%", left: "4%", size: "text-3xl", delay: "2s", duration: "5.5s" },
  { emoji: "🌟", top: "45%", left: "92%", size: "text-3xl", delay: "0.8s", duration: "6s" },
  { emoji: "🧸", top: "84%", left: "22%", size: "text-3xl", delay: "1.2s", duration: "7.5s" },
  { emoji: "🍭", top: "82%", left: "76%", size: "text-3xl", delay: "2.2s", duration: "6.8s" },
];

const CONFETTI_PIECES = Array.from({ length: 28 }, (_, i) => ({
  id: i,
  left: `${(i * 3.7) % 100}%`,
  delay: `${(i % 7) * 0.25}s`,
  duration: `${2.8 + (i % 4) * 0.5}s`,
  color: [
    "bg-pink-400",
    "bg-yellow-300",
    "bg-sky-400",
    "bg-emerald-400",
    "bg-purple-400",
    "bg-rose-400",
  ][i % 6],
  shape: i % 3 === 0 ? "rounded-full" : i % 3 === 1 ? "rounded-sm rotate-45" : "rounded-md",
}));

function parseDisplayLabel(raw: string) {
  const [namePart, rolePart] = raw.split("\n");
  return {
    name: namePart || raw,
    role: rolePart || "",
  };
}

export default function NewYearPartyDisplayBoard() {
  const [winnerNames, setWinnerNames] = useState<string[]>([]);
  const [prize, setPrize] = useState<string | null>(null);
  const [prizeSupporter, setPrizeSupporter] = useState<string | null>(null);
  const [prizeImage, setPrizeImage] = useState<string | null>(null);
  const [isDrawing, setIsDrawing] = useState(false);
  const [isGrandPrize, setIsGrandPrize] = useState(false);

  const [shufflingName, setShufflingName] = useState("???");
  const [realNamesPool, setRealNamesPool] = useState<string[]>([]);
  const [employeesLoaded, setEmployeesLoaded] = useState(false);

  const [allPrizes, setAllPrizes] = useState<PrizeItem[]>([]);
  const [currentSlideIndex, setCurrentSlideIndex] = useState(0);

  const fetchEmployees = async () => {
    try {
      const res = await fetch("/api/get-new-year-employees", {
        cache: "no-store",
      });
      const data = await res.json();
      if (Array.isArray(data.participants)) {
        setRealNamesPool(data.participants);
        setEmployeesLoaded(true);
      }
    } catch (error) {
      console.error("Failed to load employee list", error);
    }
  };

  const fetchAllPrizes = async () => {
    try {
      const res = await fetch("/api/get-new-year-prizes", {
        cache: "no-store",
      });
      const data = await res.json();
      if (data.prizes && data.prizes.length > 0) {
        setAllPrizes(data.prizes);
        setCurrentSlideIndex(Math.floor(Math.random() * data.prizes.length));
      }
    } catch (error) {
      console.error("Failed to load prizes for carousel", error);
    }
  };

  useEffect(() => {
    fetchEmployees();
    fetchAllPrizes();

    const employeesInterval = setInterval(fetchEmployees, 10000);
    return () => clearInterval(employeesInterval);
  }, []);

  useEffect(() => {
    if (allPrizes.length <= 1) return;
    const slideTimer = setInterval(() => {
      setCurrentSlideIndex((prev) => {
        let nextIndex = Math.floor(Math.random() * allPrizes.length);
        while (allPrizes.length > 1 && nextIndex === prev) {
          nextIndex = Math.floor(Math.random() * allPrizes.length);
        }
        return nextIndex;
      });
    }, 3500);
    return () => clearInterval(slideTimer);
  }, [allPrizes.length]);

  useEffect(() => {
    const unsub = onSnapshot(
      doc(db, "events", "ihavecpu-new-year-party"),
      (docSnap) => {
        if (docSnap.exists()) {
          const data = docSnap.data();
          setWinnerNames(data.currentWinners || []);
          setPrize(data.prize || null);
          setPrizeSupporter(data.prizeSupporter || null);
          setPrizeImage(data.prizeImage || null);
          setIsDrawing(Boolean(data.isDrawing));
          setIsGrandPrize(Boolean(data.isGrandPrize));
        }
      }
    );
    return () => unsub();
  }, []);

  useEffect(() => {
    if (isDrawing) {
      fetchEmployees();
    }
  }, [isDrawing]);

  useEffect(() => {
    let interval: NodeJS.Timeout;
    if (isDrawing && realNamesPool.length > 0) {
      interval = setInterval(() => {
        const randomName =
          realNamesPool[Math.floor(Math.random() * realNamesPool.length)];
        setShufflingName(randomName);
      }, 70);
    } else {
      setShufflingName("???");
    }
    return () => clearInterval(interval);
  }, [isDrawing, realNamesPool]);

  const activeShowcasePrize = allPrizes[currentSlideIndex];
  const parsedShuffling = parseDisplayLabel(shufflingName);

  return (
    <main className="fixed inset-0 z-[9999] min-h-screen bg-gradient-to-br from-indigo-950 via-purple-900 to-pink-900 flex flex-col overflow-y-auto overflow-x-hidden select-none text-white">
      <style jsx global>{`
        /* Hide global site navbar/header on the New Year Party stage display */
        header,
        nav {
          display: none !important;
        }
        @keyframes cuteFloat {
          0%, 100% {
            transform: translateY(0px) rotate(-4deg) scale(1);
          }
          50% {
            transform: translateY(-16px) rotate(6deg) scale(1.08);
          }
        }
        @keyframes capsuleWobble {
          0%, 100% {
            transform: rotate(-3deg) scale(1);
          }
          25% {
            transform: rotate(3deg) scale(1.03);
          }
          50% {
            transform: rotate(-2deg) scale(0.99);
          }
          75% {
            transform: rotate(2.5deg) scale(1.02);
          }
        }
        @keyframes winnerPop {
          0% {
            opacity: 0;
            transform: scale(0.4) translateY(25px);
          }
          70% {
            opacity: 1;
            transform: scale(1.06) translateY(-4px);
          }
          100% {
            opacity: 1;
            transform: scale(1) translateY(0);
          }
        }
        @keyframes confettiFall {
          0% {
            transform: translateY(-10vh) rotate(0deg);
            opacity: 1;
          }
          100% {
            transform: translateY(110vh) rotate(720deg);
            opacity: 0.2;
          }
        }
        @keyframes slideBounceIn {
          0% {
            opacity: 0;
            transform: scale(0.88) translateY(12px);
          }
          70% {
            opacity: 1;
            transform: scale(1.02) translateY(-2px);
          }
          100% {
            opacity: 1;
            transform: scale(1) translateY(0);
          }
        }
      `}</style>

      {/* Soft Glowing Pastel Blobs in Background */}
      <div className="absolute -top-24 -left-24 w-96 h-96 bg-pink-500/30 rounded-full blur-3xl pointer-events-none" />
      <div className="absolute top-1/3 -right-24 w-96 h-96 bg-amber-400/25 rounded-full blur-3xl pointer-events-none" />
      <div className="absolute -bottom-24 left-1/3 w-96 h-96 bg-sky-400/25 rounded-full blur-3xl pointer-events-none" />

      {/* Optional Subtle Banner Overlay */}
      <div className="absolute inset-0 z-0 opacity-20 mix-blend-soft-light pointer-events-none">
        <Image
          src="/event-banner.jpg"
          alt="Background"
          fill
          className="object-cover blur-sm"
        />
      </div>

      {/* Cute Floating Charms */}
      <div className="absolute inset-0 z-10 pointer-events-none overflow-hidden">
        {FLOATING_CHARMS.map((charm, idx) => (
          <div
            key={idx}
            style={{
              top: charm.top,
              left: charm.left,
              animation: `cuteFloat ${charm.duration} ease-in-out ${charm.delay} infinite`,
            }}
            className={`absolute ${charm.size} opacity-80 drop-shadow-lg`}
          >
            {charm.emoji}
          </div>
        ))}
      </div>

      {/* Confetti Rain on Winner Reveal */}
      {!isDrawing && winnerNames.length > 0 && (
        <div className="absolute inset-0 z-30 pointer-events-none overflow-hidden">
          {CONFETTI_PIECES.map((piece) => (
            <span
              key={piece.id}
              style={{
                left: piece.left,
                animation: `confettiFall ${piece.duration} linear ${piece.delay} infinite`,
              }}
              className={`absolute -top-6 w-3.5 h-3.5 ${piece.color} ${piece.shape} shadow-md`}
            />
          ))}
        </div>
      )}

      {/* Main Cute Party Header */}
      <div className="relative z-20 pt-8 pb-4 px-6 text-center">
        <div
          className={`inline-flex items-center gap-2 py-2 px-6 rounded-full text-sm md:text-base font-black tracking-wider mb-3 shadow-lg border-2 ${
            isGrandPrize
              ? "bg-gradient-to-r from-amber-300 via-yellow-400 to-orange-400 text-amber-950 border-white animate-bounce"
              : "bg-gradient-to-r from-pink-400 via-rose-400 to-amber-300 text-indigo-950 border-white/80"
          }`}
        >
          <span>🎉</span>
          <span>iHAVECPU STAFF LUCKY DRAW</span>
          <span>🎉</span>
        </div>

        <h1 className="text-5xl md:text-7xl font-black tracking-tight text-white drop-shadow-[0_6px_0_rgba(88,28,135,0.85)]">
          iHAVECPU
        </h1>
        <h2 className="text-3xl md:text-5xl font-black tracking-wide bg-gradient-to-r from-amber-200 via-pink-200 to-sky-200 bg-clip-text text-transparent drop-shadow-sm mt-1">
          ✨ NEW YEAR PARTY ✨
        </h2>
      </div>

      {/* Main Stage Interactive Kawaii Card */}
      <div className="relative z-20 flex-grow flex items-center justify-center p-4 pb-10">
        <div
          className={`w-full max-w-4xl rounded-[2.5rem] p-7 md:p-12 text-center transition-all duration-500 border-4 shadow-[0_20px_60px_rgba(0,0,0,0.45)] backdrop-blur-xl ${
            isGrandPrize
              ? "bg-gradient-to-b from-amber-500/30 via-pink-600/30 to-purple-950/60 border-yellow-300 scale-[1.02]"
              : "bg-white/15 border-pink-200/40"
          }`}
        >
          {/* STATE 1: DRAWING / CUTE GACHAPON SHUFFLER */}
          {isDrawing ? (
            <div className="flex flex-col items-center justify-center">
              <div
                style={{ animation: "capsuleWobble 0.45s ease-in-out infinite" }}
                className="text-6xl md:text-7xl mb-3 drop-shadow-lg"
              >
                {isGrandPrize ? "👑" : "🎰"}
              </div>

              <span className="px-5 py-1.5 rounded-full bg-pink-500/30 border border-pink-300/60 text-pink-100 text-lg md:text-xl font-extrabold mb-4">
                {isGrandPrize
                  ? "✨ กำลังสุ่มรางวัลใหญ่สุดพิเศษ! ✨"
                  : "🎲 กำลังหมุนหาผู้โชคดี..."}
              </span>

              {prizeImage && (
                <div className="relative w-40 h-40 md:w-52 md:h-52 mx-auto mb-5 bg-white/90 rounded-3xl border-4 border-pink-300 p-4 shadow-xl flex items-center justify-center overflow-hidden">
                  <Image
                    src={prizeImage}
                    alt={prize || "Prize"}
                    fill
                    className="object-contain p-2"
                  />
                </div>
              )}

              <div className="mb-6 space-y-1">
                <p className="text-3xl md:text-4xl font-black text-amber-200 drop-shadow">
                  🎁 {prize || "รางวัลพิเศษ"}
                </p>
                {prizeSupporter && (
                  <p className="text-base md:text-lg font-bold text-pink-200">
                    Supported by {prizeSupporter}
                  </p>
                )}
              </div>

              {/* Cute Capsule Shuffler Window */}
              <div
                style={{ animation: "capsuleWobble 0.35s ease-in-out infinite" }}
                className={`w-full max-w-2xl mx-auto py-6 px-6 rounded-[2rem] border-4 shadow-inner relative overflow-hidden ${
                  isGrandPrize
                    ? "bg-gradient-to-r from-amber-300 via-yellow-200 to-amber-300 border-white text-amber-950"
                    : "bg-white text-indigo-950 border-pink-400"
                }`}
              >
                <div className="flex items-center justify-center gap-3">
                  <span className="text-3xl animate-bounce">🌟</span>
                  <div className="min-w-0">
                    <h3 className="text-3xl md:text-5xl font-black tracking-wide truncate px-2">
                      {parsedShuffling.name}
                    </h3>
                    {parsedShuffling.role && (
                      <p className="text-sm md:text-lg font-bold opacity-75 truncate mt-1">
                        {parsedShuffling.role}
                      </p>
                    )}
                  </div>
                  <span className="text-3xl animate-bounce">🌟</span>
                </div>
              </div>
            </div>
          ) : winnerNames.length > 0 ? (
            /* STATE 2: WINNER REVEALED (CELEBRATION) */
            <div className="flex flex-col items-center">
              <div className="inline-flex items-center gap-2 px-6 py-2 rounded-full bg-amber-300 text-indigo-950 font-black text-lg md:text-xl uppercase tracking-wider shadow-md mb-4 animate-bounce">
                <span>{isGrandPrize ? "👑" : "🥳"}</span>
                <span>ขอแสดงความยินดีกับผู้โชคดี!</span>
                <span>{isGrandPrize ? "👑" : "🥳"}</span>
              </div>

              {prizeImage && (
                <div className="relative w-44 h-44 md:w-56 md:h-56 mx-auto my-3 bg-white rounded-3xl border-4 border-amber-300 p-4 shadow-2xl flex items-center justify-center overflow-hidden">
                  <Image
                    src={prizeImage}
                    alt={prize || "Prize"}
                    fill
                    className="object-contain p-2"
                  />
                </div>
              )}

              <p className="text-2xl md:text-4xl font-black text-amber-200 drop-shadow mt-1">
                🎁 {prize || "รางวัลพิเศษ"}
              </p>

              {prizeSupporter && (
                <p className="text-base md:text-lg font-semibold text-pink-200 mt-1">
                  Supported by {prizeSupporter}
                </p>
              )}

              {/* Bouncy Winner Sticker Cards: Line 1 Name, Line 2 Position - Department */}
              <div
                className={`grid gap-4 ${
                  winnerNames.length > 1
                    ? "grid-cols-1 md:grid-cols-2"
                    : "grid-cols-1"
                } my-7 w-full`}
              >
                {winnerNames.map((rawWinner, index) => {
                  const { name, role } = parseDisplayLabel(rawWinner);
                  return (
                    <div
                      key={`${rawWinner}-${index}`}
                      style={{
                        animation: `winnerPop 0.55s cubic-bezier(0.34, 1.56, 0.64, 1) ${
                          index * 0.12
                        }s both`,
                      }}
                      className={`rounded-3xl py-6 px-6 border-4 shadow-xl flex items-center justify-center gap-4 ${
                        isGrandPrize
                          ? "bg-gradient-to-r from-amber-200 via-yellow-100 to-amber-200 border-amber-400 text-amber-950"
                          : "bg-white border-pink-400 text-indigo-950"
                      }`}
                    >
                      <span className="text-3xl md:text-4xl shrink-0">🎈</span>
                      <div className="min-w-0 text-center">
                        <h2 className="text-3xl md:text-5xl font-black truncate">
                          {name}
                        </h2>
                        {role && (
                          <p
                            className={`text-base md:text-xl font-bold mt-1.5 truncate ${
                              isGrandPrize
                                ? "text-amber-800"
                                : "text-purple-700"
                            }`}
                          >
                            {role}
                          </p>
                        )}
                      </div>
                      <span className="text-3xl md:text-4xl shrink-0">🎊</span>
                    </div>
                  );
                })}
              </div>

              <p className="text-xl md:text-2xl font-extrabold text-pink-200">
                Happy New Year! รับรางวัลที่หน้าเวทีได้เลยคร้าบ 💖✨
              </p>
            </div>
          ) : (
            /* STATE 3: WAITING / IDLE (KAWAII PRIZE SHOWCASE) */
            <div className="flex flex-col items-center">
              {activeShowcasePrize ? (
                <div
                  key={`slide-${currentSlideIndex}`}
                  style={{ animation: "slideBounceIn 0.55s ease-out" }}
                  className="w-full max-w-md bg-white/95 text-indigo-950 border-4 border-pink-300 rounded-[2rem] p-6 shadow-2xl mb-6 relative"
                >
                  <div className="inline-block px-4 py-1 rounded-full bg-pink-500 text-white text-xs font-black uppercase tracking-wider mb-2 shadow">
                    🎀 ของรางวัลสุดพิเศษ 🎀
                  </div>

                  {activeShowcasePrize.supporter && (
                    <p className="text-xs font-bold text-purple-600 mb-1">
                      Supported by {activeShowcasePrize.supporter}
                    </p>
                  )}

                  <div className="relative w-full h-44 md:h-52 my-2 flex items-center justify-center">
                    {activeShowcasePrize.image ? (
                      <Image
                        src={activeShowcasePrize.image}
                        alt={activeShowcasePrize.name}
                        fill
                        className="object-contain"
                      />
                    ) : (
                      <div className="text-7xl animate-bounce">🎁</div>
                    )}
                  </div>

                  <h3 className="text-xl md:text-2xl font-black text-indigo-950 mt-2 line-clamp-2 px-2">
                    {activeShowcasePrize.name}
                  </h3>

                  {typeof activeShowcasePrize.qty === "number" && (
                    <div className="mt-2.5">
                      <span className="inline-block px-3.5 py-1 rounded-full bg-indigo-100 text-indigo-800 text-xs md:text-sm font-extrabold">
                        จำนวน {activeShowcasePrize.qty} รางวัล
                      </span>
                    </div>
                  )}
                </div>
              ) : (
                <div className="w-40 h-40 mx-auto mb-6 rounded-full bg-white/15 border-4 border-pink-300/50 flex items-center justify-center shadow-xl">
                  <div className="text-7xl animate-bounce">🎁</div>
                </div>
              )}

              <div className="space-y-2">
                <h2 className="text-3xl md:text-4xl font-black text-white drop-shadow">
                  สุขสันต์วันปีใหม่ชาว iHAVECPU! 🥳🎊
                </h2>
                <p className="text-lg md:text-xl font-medium text-pink-100">
                  เตรียมตัวลุ้นรับของรางวัลน่ารักๆ และรางวัลใหญ่ประจำปี
                </p>

                <div className="pt-3">
                  <span className="inline-flex items-center gap-2 px-4 py-1.5 rounded-full bg-white/15 border border-white/25 text-sm font-bold text-amber-200">
                    <span>👥</span>
                    <span>
                      Employees ready:{" "}
                      {employeesLoaded ? realNamesPool.length : "..."}
                    </span>
                  </span>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </main>
  );
}