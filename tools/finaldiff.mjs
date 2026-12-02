// Satu sumber pengetahuan: apakah bounty memakai practice set untuk dev tetapi set FINAL baru?
import fs from "node:fs";
export function finalSetDiffers(slug) {
  try {
    const t = fs.readFileSync(`/var/mf-agents/criteria/${slug}.md`, "utf8") + "\n" + fs.readFileSync(`/var/mf-agents/criteria/${slug}.json`, "utf8");
    const explicit = /final set is not the practice|final ranking runs every entry on a set drawn|scored set is drawn|final set is drawn|final evaluation[^.]*(new|fresh|unseen)[^.]*set|scored[^.]*(new|fresh|unseen)[^.]*set/i.test(t);
    if (explicit) return true;
    // Pola umum: "practice ... final draws N new instances from the first round after deadline".
    const practice = /practice/i.test(t);
    const finalNew = /final[^.]{0,120}\b(draws?|set|evaluation|ranking|scoring|round)\b[^.]{0,180}\b(new|fresh|unseen|different|after (the )?(deadline|close|entries close))\b/i.test(t);
    return practice && finalNew;
  } catch { return false; }
}
