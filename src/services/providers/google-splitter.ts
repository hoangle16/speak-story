const MAX_CHARS = 190;

const packPieces = (pieces: string[], max: number): string[] => {
  const out: string[] = [];
  let cur = "";
  for (const p of pieces) {
    if (cur && cur.length + 1 + p.length > max) {
      out.push(cur);
      cur = p;
    } else {
      cur = cur ? `${cur} ${p}` : p;
    }
  }
  if (cur) out.push(cur);
  return out;
};

const splitLongSentence = (sentence: string, max: number): string[] => {
  if (sentence.length <= max) return [sentence];

  const mid = sentence.length / 2;
  const nearestMid = (re: RegExp, minSide: number): number =>
    Array.from(sentence.matchAll(re), (m) => m.index!)
      .filter((i) => i >= minSide && sentence.length - i >= minSide)
      .sort((x, y) => Math.abs(x - mid) - Math.abs(y - mid))[0] ?? -1;

  let at = nearestMid(/(?<=[,;:—–])\s/g, sentence.length * 0.25);
  if (at < 0) at = nearestMid(/\s/g, 1);
  if (at < 0) return sentence.match(new RegExp(`.{1,${max}}`, "gu")) ?? [];

  return [
    ...splitLongSentence(sentence.slice(0, at).trim(), max),
    ...splitLongSentence(sentence.slice(at).trim(), max),
  ];
};

export const splitForGoogle = (text: string, max = MAX_CHARS): string[] =>
  text
    .normalize("NFC")
    .split(/[\r\n]+/)
    .flatMap((raw) => {
      const paragraph = raw.replace(/\s+/g, " ").trim();
      if (!paragraph) return [];
      const sentences = paragraph.split(/(?:(?<=[.!?…])|(?<=[.!?…]["”’»)\]]))\s+/);
      return packPieces(sentences.flatMap((s) => splitLongSentence(s, max)), max);
    })
    .filter((chunk) => /[\p{L}\p{N}]/u.test(chunk));
