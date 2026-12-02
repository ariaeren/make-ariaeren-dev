#!/usr/bin/env node
// Pure submit rules, importable by the gate and by the test suite.
//
// Root cause this fixes: on a score-saturated board (many entries at the same top
// score, e.g. the spreadsheet at 1,000,000) the only thing that moves rank is SIZE.
// The old gate only compared the candidate to our own best; it allowed 7.4 KB entries
// when the paid cutoff was 6.9 KB, burning quota without a paid place. These rules make
// the paid size cutoff a hard gate before submit.

/**
 * @param {object} p
 * @param {number} p.score          candidate score
 * @param {object} p.bands          rank -> score (e.g. {"50":1000000})
 * @param {object} p.bandSizes      rank -> size bytes (e.g. {"50":6983})
 * @param {number} p.paidPlaces     number of paid places (e.g. 50)
 * @param {number} p.candidateSize  official entry size in bytes
 * @param {number|null} p.bestSize  our best entry size at this score (null if no entry)
 * @param {boolean} p.hasEntry      do we already have an entry in this competition?
 * @param {number|null} p.paidCutoffSize live size at the paid cutoff (preferred over cached bandSizes)
 * @returns {{ok:boolean, code:string, reason:string}}
 */
export function saturatedSizeGate({ score, bands, bandSizes, paidPlaces, candidateSize, bestSize, hasEntry, paidCutoffSize }) {
  const vals = Object.values(bands || {}).map(Number).filter(Number.isFinite);
  if (!vals.length || candidateSize == null || !Number.isFinite(Number(candidateSize))) {
    return { ok: true, code: "NO_DATA", reason: "no bands/size data" };
  }
  const top = Math.max(...vals);
  if (!(Number(score) >= top)) {
    return { ok: true, code: "NOT_SATURATED", reason: `score ${score} < top band ${top}; size is not the tie-break yet` };
  }
  const paidRank = Number(paidPlaces) || 50;
  const cutoff = Number(paidCutoffSize ?? (bandSizes || {})[paidRank] ?? (bandSizes || {})[50] ?? 0);
  if (cutoff && Number(candidateSize) > cutoff) {
    return { ok: false, code: "SIZE_ABOVE_PAID_CUTOFF",
      reason: `size ${candidateSize}B > paid cutoff ${cutoff}B at rank ${paidRank} (score already saturated at ${top}); pack/code-golf first` };
  }
  if (hasEntry && bestSize != null && Number(candidateSize) >= Number(bestSize)) {
    return { ok: false, code: "NO_SIZE_IMPROVEMENT",
      reason: `size ${candidateSize}B >= best ${bestSize}B at the same saturated score; a resubmit must be strictly smaller` };
  }
  return { ok: true, code: "SIZE_OK", reason: `size ${candidateSize}B within paid cutoff ${cutoff || "?"}B` };
}