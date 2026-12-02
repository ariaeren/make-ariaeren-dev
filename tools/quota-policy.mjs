// SATU SUMBER kebijakan kuota untuk semua agent/bounty.
// Harian habis = pause+preserve; total/hard habis = release; lainnya = tahan & pause.
export function classifyQuota(q) {
  const totalLeft = q?.total?.left ?? null;
  const hardLeft = q?.hard_limit?.left ?? null;
  const dayLeft = q?.day?.left ?? null;
  const reset = Date.parse(q?.day?.resets_at || 0) || null;
  const noSub = q?.can_submit === false || (q?.entries_left ?? 1) < 1;
  if (!q) return { state: "unknown", totalLeft, hardLeft, dayLeft, reset, noSub: false };
  if (!noSub) return { state: "ok", totalLeft, hardLeft, dayLeft, reset, noSub };
  if ((totalLeft != null && totalLeft <= 0) || (hardLeft != null && hardLeft <= 0)) {
    return { state: "total", totalLeft, hardLeft, dayLeft, reset, noSub };
  }
  if (dayLeft === 0) return { state: "daily", totalLeft, hardLeft, dayLeft, reset, noSub };
  // can_submit=false tetapi bukan batas harian/total (mis. validasi/akun/pre-open).
  return { state: "unknown", totalLeft, hardLeft, dayLeft, reset, noSub };
}
