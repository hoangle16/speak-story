import * as cheerio from "cheerio";
import {
  ChapterNumberPattern,
  ScraperConfig,
} from "../interfaces/scraper.interface";

/**
 * Heuristic auto-detection of a ScraperConfig from chapter page(s), so a brand
 * new site doesn't need its selectors entered by hand.
 *
 *  - content : "dominant text block" - start at <body> and keep descending into
 *              the child that holds >= 80% of the (non-link) text.
 *  - title   : the heading closest to the content that looks like "Chương N".
 *  - nav     : every link is scored from several independent signals - the
 *              visible text ("Chương sau"), rel=next/prev, id/class and the
 *              direction in which the numbers in its URL change. Text and URL
 *              direction outvote a misleading class (e.g. class="next" on a
 *              "Chương trước" link).
 *
 * detectConfig() takes one OR two pages. The first is the reference page. When
 * a second (neighbouring) chapter is given, every selector is cross-checked on
 * it, which is what makes the first/last chapter of a story detect reliably:
 * the caller follows the "next" link and passes the 2nd chapter as reference.
 */

type N = any; // domhandler node

export interface PageInput {
  html: string;
  url: string;
}

const MIN_CONTENT_CHARS = 200;
const DOMINANCE = 0.8;

const NOISE_TAGS = new Set([
  "nav", "header", "footer", "aside", "form", "button", "select",
  "textarea", "option", "iframe", "svg", "noscript", "head",
]);
const NOISE_ATTR_RE =
  /(^|[\s_-])(comments?|sidebar|menu|navbar|nav|breadcrumbs?|related|share|social|advert\w*|ads?|banner|popup|modal|pagination|widget|footer|header|toolbar|rating|recommend\w*)($|[\s_-])/i;
const CONTAINER_TAGS = new Set(["div", "article", "section", "main", "td", "center"]);

const clean = (s: string): string =>
  s.normalize("NFC").replace(/\s+/g, " ").trim();

// ---------- text metrics ----------

interface Metric { text: number; link: number }

const measure = (root: N, isNoise: (n: N) => boolean): Map<N, Metric> => {
  const map = new Map<N, Metric>();
  const visit = (n: N, inLink: boolean): Metric => {
    if (n.type === "text") {
      const len = String(n.data).replace(/\s+/g, "").length;
      return { text: len, link: inLink ? len : 0 };
    }
    // domhandler uses type "script"/"style" for those tags, so they count 0.
    if (n.type !== "tag") return { text: 0, link: 0 };
    const m: Metric = { text: 0, link: 0 };
    if (!isNoise(n)) {
      const link = inLink || n.name === "a";
      for (const c of n.children ?? []) {
        const cm = visit(c, link);
        m.text += cm.text;
        m.link += cm.link;
      }
    }
    map.set(n, m);
    return m;
  };
  visit(root, false);
  return map;
};

const eff = (m: Metric | undefined): number => (m ? m.text - m.link : 0);

// ---------- selector generation ----------

const esc = (s: string): string => s.replace(/([^\w-])/g, "\\$1");

const stable = (t: string): boolean =>
  /^[A-Za-z][\w-]{1,29}$/.test(t) &&
  !/\d{3,}/.test(t) &&
  !/^(css|jsx|sc|svelte|ng)-/.test(t) &&
  !/^(?=.*\d)(?=.*[a-z])(?=.*[A-Z])[A-Za-z\d]{5,10}$/.test(t);

const isUnique = ($: cheerio.CheerioAPI, sel: string): boolean => {
  try {
    return $(sel).length === 1;
  } catch {
    return false;
  }
};

const classesOf = (el: N): string[] =>
  String(el.attribs?.class ?? "").split(/\s+/).filter((c) => c && stable(c));

const segment = (el: N): string => {
  const id = el.attribs?.id;
  if (id && stable(id)) return `#${esc(id)}`;
  const cls = classesOf(el)[0];
  let seg = cls ? `${el.name}.${esc(cls)}` : el.name;
  const sameTag = (el.parent?.children ?? []).filter(
    (c: N) => c.type === "tag" && c.name === el.name
  );
  if (sameTag.length > 1) seg += `:nth-of-type(${sameTag.indexOf(el) + 1})`;
  return seg;
};

/** id / class based selectors that match exactly this element. */
const simpleCandidates = ($: cheerio.CheerioAPI, el: N): string[] => {
  const out: string[] = [];
  const id = el.attribs?.id;
  if (id && stable(id)) out.push(`#${esc(id)}`);
  const cls = classesOf(el);
  out.push(...cls.map((c) => `.${esc(c)}`));
  out.push(...cls.map((c) => `${el.name}.${esc(c)}`));
  if (cls.length > 1) out.push(`${el.name}${cls.map((c) => "." + esc(c)).join("")}`);
  return out.filter((s) => isUnique($, s));
};

/**
 * Every selector we can think of that matches exactly this element, most
 * robust first: id/class, rel, visible text (links only), then DOM paths.
 * Callers validate them (e.g. on a second page) and take the first that holds.
 */
const selectorCandidates = (
  $: cheerio.CheerioAPI,
  el: N,
  opts: { text?: string } = {}
): string[] => {
  const out = new Set<string>();
  simpleCandidates($, el).forEach((s) => out.add(s));

  if (el.name === "a") {
    for (const d of ["next", "prev"]) {
      if (new RegExp(`\\b${d}\\b`, "i").test(el.attribs?.rel ?? "")) {
        const s = `a[rel~=${d}]`;
        if (isUnique($, s)) out.add(s);
      }
    }
  }

  if (opts.text) {
    const phrase = opts.text.replace(/["\\]/g, "");
    const q = `${el.name}:contains("${phrase}")`;
    let n: N = el.parent;
    for (let depth = 0; n?.type === "tag" && depth < 5; depth++, n = n.parent) {
      const scope = simpleCandidates($, n)[0];
      if (scope && isUnique($, `${scope} ${q}`)) {
        out.add(`${scope} ${q}`);
        break;
      }
    }
    if (isUnique($, q)) out.add(q);
  }

  const parts: string[] = [];
  let node: N = el;
  for (let depth = 0; node?.type === "tag" && depth < 7; depth++) {
    if (node.name === "body" || node.name === "html") break;
    parts.unshift(segment(node));
    const sel = parts.join(" > ");
    if (isUnique($, sel)) out.add(sel);
    node = node.parent;
  }
  return [...out];
};

const textLen = ($: cheerio.CheerioAPI, sel: string): number => {
  try {
    return $(sel).text().replace(/\s+/g, "").length;
  } catch {
    return 0;
  }
};

// ---------- content ----------

const findContent = ($: cheerio.CheerioAPI): N => {
  const body: N = $("body").get(0) ?? $.root().get(0);

  const base = measure(body, (n) => NOISE_TAGS.has(n.name));
  const bodyTotal = eff(base.get(body));

  // Second pass: also drop small blocks whose id/class says sidebar/comments/...
  // (the size guard keeps a wrapper like <div class="has-header"> alive).
  const m = measure(
    body,
    (n) =>
      NOISE_TAGS.has(n.name) ||
      (NOISE_ATTR_RE.test(`${n.attribs?.id ?? ""} ${n.attribs?.class ?? ""}`) &&
        eff(base.get(n)) < bodyTotal * 0.4)
  );

  let cur: N = body;
  for (;;) {
    const total = eff(m.get(cur));
    let best: N = null;
    let bestEff = 0;
    for (const c of cur.children ?? []) {
      if (c.type !== "tag" || !CONTAINER_TAGS.has(c.name)) continue;
      const e = eff(m.get(c));
      if (e > bestEff) {
        best = c;
        bestEff = e;
      }
    }
    if (best && bestEff >= DOMINANCE * total) cur = best;
    else break;
  }

  if (cur === body || eff(m.get(cur)) < MIN_CONTENT_CHARS) {
    throw new Error("no dominant text block found");
  }
  return cur;
};

// ---------- title ----------

const CHAPTER_WORD_RE =
  /(ch[uư][oơ]ng|chapter|chap\.?|hồi|tập|quyển|第)\s*[\dIVXivx一二三四五六七八九十百]*/i;

const titleCandidates = ($: cheerio.CheerioAPI, content: N): string[] => {
  const ancestors = new Map<N, number>();
  for (let n: N = content, i = 0; n; n = n.parent, i++) ancestors.set(n, i);

  // steps from heading up to an ancestor of the content (smaller = closer)
  const distance = (h: N): number => {
    let steps = 0;
    for (let n: N = h; n; n = n.parent, steps++) {
      if (ancestors.has(n)) return steps + (ancestors.get(n) as number);
    }
    return 999;
  };

  const heads = $("h1, h2, h3, h4").toArray() as N[];
  const text = (h: N) => clean($(h).text());

  const chapterHeads = heads
    .filter((h) => {
      const t = text(h);
      return t.length > 0 && t.length <= 160 && CHAPTER_WORD_RE.test(t);
    })
    .sort((a, b) => distance(a) - distance(b));

  const out: string[] = [];
  for (const h of chapterHeads.slice(0, 2)) out.push(...selectorCandidates($, h));
  const h1 = heads.find((h) => h.name === "h1" && text(h));
  if (h1) out.push(...selectorCandidates($, h1));
  out.push("title");
  return [...new Set(out)];
};

// ---------- navigation ----------

const NEXT_TEXT_RE =
  /(ch[uư][oơ]ng|chapter|chap)\s*(sau|ti[eế]p|k[eế]\b)|ti[eế]p theo|next\s*chap|^(sau|ti[eế]p|next|›|»|→|>|>>)$/i;
const PREV_TEXT_RE =
  /(ch[uư][oơ]ng|chapter|chap)\s*tr[uư][ơớo]c|prev(ious)?\s*chap|^(tr[uư][ơớo]c|prev|previous|‹|«|←|<|<<)$/i;
const NEXT_ATTR_RE = /(^|[\s_-])next([\s_-]|$|chap)/i;
const PREV_ATTR_RE = /(^|[\s_-])prev(ious)?([\s_-]|$|chap)/i;

const pathOf = (u: string, base: string = "http://x"): string => {
  try {
    const x = new URL(u, base);
    return decodeURI(x.pathname).replace(/\/+$/, "") + x.search;
  } catch {
    return u;
  }
};

/**
 * Which way do the numbers in `href` differ from those in `cur`?
 * +1 = all larger (a later chapter), -1 = all smaller, 0 = unknown/mixed.
 * Works for /chuong-12 -> /chuong-13 as well as slug+id URLs
 * (/chuong-2-xxx-181796 -> /chuong-3-yyy-181797).
 */
const urlDirection = (cur: string, href: string): number => {
  let a: number[], b: number[];
  try {
    const nums = (u: string) =>
      (decodeURI(new URL(u).pathname).match(/\d+/g) ?? []).map(Number);
    a = nums(cur);
    b = nums(href);
  } catch {
    return 0;
  }
  if (!a.length || a.length !== b.length) return 0;
  let dir = 0;
  for (let i = 0; i < a.length; i++) {
    if (a[i] === b[i]) continue;
    const d = b[i] > a[i] ? 1 : -1;
    if (dir && dir !== d) return 0;
    dir = d;
  }
  return dir;
};

interface NavHit {
  el: N;
  abs: string;
  vote: number;
  phrase?: string;
}

const findNav = (
  $: cheerio.CheerioAPI,
  url: string,
  dir: "next" | "prev"
): NavHit | null => {
  const want = dir === "next" ? 1 : -1;
  const here = pathOf(url);
  let best: NavHit | null = null;

  for (const a of $("a[href]").toArray() as N[]) {
    const href = String(a.attribs?.href ?? "").trim();
    if (!href || href.startsWith("#") || /^javascript:/i.test(href)) continue;
    let abs: string;
    try {
      abs = new URL(href, url).href;
    } catch {
      continue;
    }
    if (pathOf(abs) === here) continue;

    // --- label signals (what the link says it is) ---
    let label = 0;
    let phrase: string | undefined;
    const rel = a.attribs?.rel ?? "";
    if (/\bnext\b/i.test(rel)) label += 4;
    if (/\bprev(ious)?\b/i.test(rel)) label -= 4;

    const text = clean($(a).text() || a.attribs?.title || a.attribs?.["aria-label"] || "");
    if (text.length > 0 && text.length <= 40) {
      const low = text.toLowerCase();
      const n = NEXT_TEXT_RE.exec(low);
      const p = PREV_TEXT_RE.exec(low);
      if (n && !p) {
        label += 3;
        phrase = text.slice(n.index, n.index + n[0].length);
      } else if (p && !n) {
        label -= 3;
        phrase = text.slice(p.index, p.index + p[0].length);
      }
    }

    const attrs = `${a.attribs?.id ?? ""} ${a.attribs?.class ?? ""}`;
    if (NEXT_ATTR_RE.test(attrs)) label += 1;
    if (PREV_ATTR_RE.test(attrs)) label -= 1;

    // Needs some label evidence (otherwise every chapter-list link with a
    // larger number would look like "next"), and the URL direction must not
    // contradict it.
    if (label === 0) continue;
    const vote = label + urlDirection(url, abs) * 3;
    if (Math.sign(label) !== want || Math.sign(vote) !== want) continue;

    if (!best || Math.abs(vote) > Math.abs(best.vote)) {
      best = { el: a, abs, vote, phrase };
    }
  }
  return best;
};

/** The next/prev chapter URLs a page links to (absolute), or null. */
export const inspectNav = (
  html: string,
  url: string
): { next: string | null; prev: string | null } => {
  const $ = cheerio.load(html);
  return {
    next: findNav($, url, "next")?.abs ?? null,
    prev: findNav($, url, "prev")?.abs ?? null,
  };
};

// ---------- chapter-number pattern ----------

const escRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\\/-]/g, "\\$&");

const compile = (p: ChapterNumberPattern): RegExp =>
  new RegExp(p.regex.slice(1, p.regex.lastIndexOf("/")));

/** Regex string in the format the scraper stores ("/.../flags") + group. */
const deriveNumberPattern = (url: string): ChapterNumberPattern | null => {
  let path: string;
  try {
    path = new URL(url).pathname;
  } catch {
    return null;
  }
  let last: RegExpMatchArray | undefined;
  for (const m of path.matchAll(/\d+/g)) last = m;
  if (!last || last.index === undefined) return null;

  const prefix = /[A-Za-z_-]+$/.exec(path.slice(0, last.index))?.[0] ?? "";
  for (const tail of ["(?=\\D*$)", ""]) {
    const regex = `/${escRe(prefix)}(\\d+)${tail}/`;
    const m = url.match(new RegExp(regex.slice(1, -1)));
    if (m && m[1] === last[0]) return { regex, groupIndex: 1 };
  }
  return null;
};

const applyPattern = (
  url: string,
  n: number,
  p: ChapterNumberPattern
): string | null => {
  const re = compile(p);
  const m = url.match(re);
  if (!m) return null;
  return url.replace(re, (orig) => orig.replace(m[p.groupIndex], String(n)));
};

// ---------- main ----------

export interface DetectResult {
  config: ScraperConfig;
  notes: string[];
}

export const detectConfig = (pages: PageInput[]): DetectResult => {
  const [ref, ...others] = pages;
  const notes: string[] = [];
  const host = new URL(ref.url).hostname.toLowerCase().replace(/^www\./, "");

  const docs = new Map<PageInput, cheerio.CheerioAPI>();
  const $of = (p: PageInput): cheerio.CheerioAPI => {
    let d = docs.get(p);
    if (!d) docs.set(p, (d = cheerio.load(p.html)));
    return d;
  };
  const $ = $of(ref);

  // ---- content ----
  const contentEl = findContent($);
  const contentCands = selectorCandidates($, contentEl);
  if (!contentCands.length) throw new Error("could not build a selector for the content");
  const refLen = textLen($, contentCands[0]);
  const contentOk = (sel: string) =>
    others.every((o) => {
      const l = textLen($of(o), sel);
      return l >= MIN_CONTENT_CHARS && l >= refLen * 0.3;
    });
  const contentSel = contentCands.find(contentOk) ?? contentCands[0];
  if (others.length && !contentOk(contentSel)) {
    notes.push("WARNING: content selector did not hold on the 2nd page");
  }
  notes.push(`content: ${contentSel}`);

  // ---- title ----
  const titleCands = titleCandidates($, contentEl);
  const titleOk = (sel: string) =>
    others.every((o) => {
      try {
        const $o = $of(o);
        return $o(sel).length === 1 && $o(sel).text().trim().length > 0;
      } catch {
        return false;
      }
    });
  const titleSel = titleCands.find(titleOk) ?? titleCands[0];
  notes.push(`title: ${titleSel}`);

  const config: ScraperConfig = {
    domain: host,
    autoDetected: true,
    selectors: { content: contentSel, title: titleSel },
  };

  // ---- navigation ----
  const nextHit = findNav($, ref.url, "next");
  const prevHit = findNav($, ref.url, "prev");
  const nextPath = nextHit ? pathOf(nextHit.abs) : null;
  const prevPath = prevHit ? pathOf(prevHit.abs) : null;

  // (a) chapter-number pattern, only if every link we can see agrees with it
  const pattern = deriveNumberPattern(ref.url);
  let checked = 0;
  let bad = 0;
  if (pattern) {
    for (const page of pages) {
      const m = page.url.match(compile(pattern));
      if (!m) {
        bad++;
        continue;
      }
      const n = Number(m[pattern.groupIndex]);
      const $p = $of(page);
      const nx = findNav($p, page.url, "next");
      if (nx) {
        checked++;
        const exp = applyPattern(page.url, n + 1, pattern);
        if (!exp || pathOf(nx.abs) !== pathOf(exp)) bad++;
      }
      const pv = findNav($p, page.url, "prev");
      if (pv) {
        checked++;
        const exp = n - 1 >= 1 ? applyPattern(page.url, n - 1, pattern) : null;
        if (!exp || pathOf(pv.abs) !== pathOf(exp)) bad++;
      }
    }
  }
  if (pattern && bad === 0) {
    config.chapterNumber = { pattern };
    notes.push(
      `nav: chapter number ${pattern.regex} ` +
        (checked ? `(confirmed by ${checked} link${checked > 1 ? "s" : ""})` : "(no links to confirm, unverified)")
    );
    return { config, notes };
  }

  // (b) CSS selectors, validated on every page we have
  const firstHref = (p: PageInput, sel: string): string | null => {
    try {
      const h = $of(p)(sel).first().attr("href");
      return h && h.trim() ? pathOf(new URL(h, p.url).href) : null;
    } catch {
      return null;
    }
  };
  const relOf = (o: PageInput): "next" | "prev" | null => {
    const p = pathOf(o.url);
    return p === nextPath ? "next" : p === prevPath ? "prev" : null;
  };
  const refPath = pathOf(ref.url);

  const pickNav = (dir: "next" | "prev", hit: NavHit | null): string | null => {
    if (!hit) return null;
    const cands = selectorCandidates($, hit.el, { text: hit.phrase });
    const target = pathOf(hit.abs);
    const onRef = (sel: string) => firstHref(ref, sel) === target;
    const onOthers = (sel: string) =>
      others.every((o) => {
        const rel = relOf(o);
        if (!rel) return true;
        const got = firstHref(o, sel);
        // The neighbour lies in direction `rel`. A "toward ref" selector must
        // lead back to ref exactly; an "away from ref" selector may be absent
        // (first/last chapter) but must not lead back to ref or to itself.
        return rel !== dir
          ? got === refPath
          : got === null || (got !== refPath && got !== pathOf(o.url));
      });
    return cands.find((s) => onRef(s) && onOthers(s)) ?? cands.find(onRef) ?? null;
  };

  const nextSel = pickNav("next", nextHit);
  const prevSel = pickNav("prev", prevHit);
  config.selectors.nextChapter = {
    cheerio: nextSel ?? "a[rel~=next]",
    puppeteer: nextSel ?? "a[rel~=next]",
  };
  config.selectors.prevChapter = {
    cheerio: prevSel ?? "a[rel~=prev]",
    puppeteer: prevSel ?? "a[rel~=prev]",
  };
  notes.push(
    `nav: next=${nextSel ?? "NOT FOUND"} prev=${prevSel ?? "NOT FOUND"}` +
      (others.length ? " (cross-checked on 2 pages)" : "")
  );
  return { config, notes };
};
