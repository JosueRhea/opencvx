// Full-text and vector search. Scores of text search are never shown, so these scenarios compare the order of
// results over many documents. docs/search.md says what decides it.
import fs from "node:fs";
import { ConvexClient, ConvexHttpClient } from "convex/browser";
import WebSocket from "ws";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (f, ms = 15000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await f();
    if (v || Date.now() > end) return v;
    await sleep(25);
  }
};
// The same numbers on every run (mulberry32).
const random = (seed) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const WORDS = `the of and to in is was for on that by this with you it not or be are from at as your all have new more an we will can us about if page my has search free but our one other do no
  information time they site he up may what which their news out use any there see only so his when contact here business who web also now help get view online first been would how were services some
  river mountain mountaineer mount forest forester garden gardener stone stony bridge bridges harbour island islander valley winter summer autumn spring springs copper silver golden iron glass wooden
  walked walking walks runner running drives driver driven writes writer written painted painter paints singing singer song songs quiet quietly loud loudly bright brighter brightest shadow shadows`.split(/\s+/);
// Common words come first in the list and appear more often, as in real text.
const sentence = (rnd, n) => Array.from({ length: n }, () => WORDS[Math.min(WORDS.length - 1, Math.floor(WORDS.length * rnd() ** 2.2))]).join(" ");
const corpus = (count, seed = 1) => {
  const rnd = random(seed);
  return Array.from({ length: count }, (_, n) => ({ n, lang: ["en", "pt", "ja"][n % 3], kind: n % 7, text: sentence(rnd, 1 + Math.floor(60 * rnd() ** 2)) }));
};
const vec = (rnd, n) => Array.from({ length: n }, () => rnd() * 2 - 1);

const fresh = async (t, table) => { while (await t.http.mutation("search:clear", table ? { table } : {})); };
const put = async (t, docs, table) => { for (let i = 0; i < docs.length; i += 500) await t.http.mutation("search:put", { docs: docs.slice(i, i + 500), ...(table ? { table } : {}) }); };
const ask = (t) => (label, args, fn = "all") => t.try(label, () => t.http.query(`search:${fn}`, args));
const near = (t) => (label, args) => t.try(label, () => t.http.action("search:nearest", args));

// Pushes the app once for each step with one more index on a table, and in the end as it was.
const rebuild = async (t, table, steps) => {
  const file = t.tmp("convex/schema.ts");
  const before = fs.readFileSync(file, "utf8");
  const deploy = (label) => t.cli(label, ["deploy", "--typecheck", "disable", "--codegen", "disable", "-y"]);
  try {
    for (const [label, index, then] of steps) {
      t.write(file, before.replace(table, table + index));
      await deploy(`deploy ${label}`);
      await then();
    }
  } finally {
    t.write(file, before);
    await deploy("restore the app");
  }
};

export const scenarios = {
  // ---- Text -------------------------------------------------------------------------------------
  async searchRanking(t) {
    await fresh(t);
    await put(t, corpus(400));
    const texts = ["river", "mount", "the river", "the of and", "s", "wal", "walking walks", "bright shadow", "quiet garden bridge", "silver silver silver", "garden forest", "forest garden", "river the", "th", "a", "b", "zzz", "zzz river", "river zzz",
      "copper iron glass wooden stone", "singer", "sing song", "in is was for on that by this with you it not or be are from at", "the", "to", "RIVER Mountain", "river, mountain! (stone)", "river-stone", "spring winter summer autumn"];
    for (let i = 0; i < texts.length; i += 6) await ask(t)(`texts ${i}`, { texts: texts.slice(i, i + 6) }, "many");
    const rnd = random(7);
    await ask(t)("random texts", { texts: Array.from({ length: 60 }, () => sentence(rnd, 1 + Math.floor(rnd() * 5))) }, "many");
    await ask(t)("random prefixes", { texts: Array.from({ length: 40 }, () => { const s = sentence(rnd, 2); return s.slice(0, s.length - Math.floor(rnd() * 3)); }) }, "many");
    for (const [k, v] of [["lang", "pt"], ["kind", 3], ["kind", "3"], ["lang", "xx"], ["o.p", undefined]]) await ask(t)(`filter ${k} ${v}`, { text: "the river", filters: [v === undefined ? [k] : [k, v]] });
    await ask(t)("two filters", { text: "of stone", filters: [["lang", "en"], ["kind", 3]] });
  },
  // Term counts, lengths and ties, one effect at a time.
  async searchScoring(t) {
    const cases = {
      "more of a word": ["ant", "ant ant", "ant ant ant ant", "ant bee", "bee"],
      "shorter wins": ["ant bee cow dog", "ant bee", "ant", "ant bee cow dog elk fox gnu"],
      "rare words weigh more": ["ant cow", "ant dog", "ant elk", "bee cow", "ant fox"],
      "ties go to the newest": ["ant bee", "bee ant", "ant cow", "ant ant", "ant bee"],
      "prefix weighs half": ["antler", "ant", "antelope", "antelope antler", "ant antler", "bee"],
      "lengths are rounded": [40, 41, 42, 43, 44, 45, 46, 60, 63, 64, 100, 101, 1000, 1001, 1010, 1100].map((n) => "ant" + " bee".repeat(n - 1)),
      "documents without text": ["ant", null, undefined, 5, ["ant"], { ant: "ant" }, "", "...", "ant bee"],
      "one document": ["ant"],
      "in every document": ["ant", "ant ant", "ant bee", "ant cow cow"],
    };
    for (const [name, texts] of Object.entries(cases)) {
      await fresh(t);
      await put(t, texts.map((text, n) => (text === undefined ? { n } : { n, text })));
      await ask(t)(name, { texts: ["ant", "an", "ant bee", "bee ant", "bee", "cow ant", "dog elk", "ant ant", "ant an"] }, "many");
    }
  },
  async searchLanguages(t) {
    await fresh(t);
    const texts = ["Ação e reação na cidade", "acao sem acento", "ÜBER die Straße", "strasse und uber", "ΟΔΥΣΣΕΥΣ και ὀδυσσεύς", "İstanbul ISTANBUL istanbul ıstanbul", "日本語のテキスト検索", "日本 語", "検索エンジン", "中文搜索引擎", "한국어 검색 엔진", "Привет мир ПРИВЕТ",
      "مرحبا بالعالم", "שלום עולם", "नमस्ते दुनिया", "ภาษาไทย ค้นหา", "emoji 😀 fun😀fun", "e\u0301te\u0301 decomposed", "été composed", "don't can't it's", "snake_case kebab-case dot.case a@b.com", "x1 1x 123 12.5 1,000", "ﬁne ligature fine", "Ⅷ roman ⅷ", "½ x² H₂O",
      "ǅ ǆ Ǆ", "Ω Ω ω", "naïve cafe\u0301 café", "tab\tnew\nline\u00a0space\u200bzero", "\u0000null\u0000byte", "ßß SS ss", "ﷺ", "𝔘𝔫𝔦 𝐁𝐨𝐥𝐝", "๑๒๓ ٣٤٥", "ʰ ˢ ª º", "a\u0308b c\u0327d"];
    await put(t, texts.map((text, n) => ({ n, text })));
    const asked = ["ação", "AÇÃO", "acao", "aç", "über", "UBER", "straße", "strasse", "STRASSE", "οδυσσευς", "ὀδυσσεύς", "ΟΔΥΣΣΕΎΣ", "istanbul", "ISTANBUL", "İstanbul", "ıstanbul", "日本", "日本語", "検索", "語", "中文", "한국어", "한국", "привет", "ПРИВЕТ МИР", "مرحبا", "שלום", "नमस्ते", "नम",
      "ภาษา", "😀", "fun", "été", "e\u0301te\u0301", "e", "t", "don", "don't", "s", "snake", "snake_case", "case", "a@b.com", "com", "x1", "1x", "12", "5", "1,000", "ﬁne", "fine", "fi", "ⅷ", "Ⅷ", "½", "x²", "h₂o", "2", "ǆ", "ǅ", "ω", "Ω", "Ω", "naïve", "café", "cafe", "line", "space", "zero", "null", "byte",
      "ss", "SS", "ß", "ẞ", "ﷺ", "𝔘𝔫𝔦", "𝐛𝐨𝐥𝐝", "๑๒๓", "٣٤٥", "ʰ", "ª", "º", "b", "d"];
    for (let i = 0; i < asked.length; i += 12) await ask(t)(`asked ${i}`, { texts: asked.slice(i, i + 12) }, "many");
  },
  // Which characters belong to a word: every one that is asked about is found between two others, or splits them.
  async searchCharacters(t) {
    await fresh(t);
    const points = [];
    for (let c = 0x21; c < 0x3000; c += 1) if (!(c >= 0x300 && c < 0x340 && c % 3)) points.push(c);
    for (const c of [0x3005, 0x3007, 0x3031, 0x309d, 0x30fb, 0x30fc, 0x4e00, 0xa015, 0xa4d0, 0xa610, 0xa66e, 0xa670, 0xa674, 0xa8fb, 0xa8fd, 0xaa70, 0xabe3, 0xabe9, 0xac00, 0xfb1e, 0xfb20, 0xfdf2, 0xfe70, 0xff10, 0xff21, 0xff3f, 0xff66, 0x10107, 0x10341, 0x10400, 0x1d400, 0x1d7ce, 0x1f130, 0x1f600, 0x20000, 0x2ebf0, 0x30000, 0x31350]) points.push(c);
    // Those that split leave the word "yend" alone; the others do not.
    const split = [];
    for (let i = 0; i < points.length; i += 500) await put(t, points.slice(i, i + 500).map((c) => ({ n: c, text: `x${String.fromCodePoint(c)}yend`, kind: 100 + i / 500 })));
    for (let i = 0; i < points.length; i += 500) split.push(...(await t.http.query("search:all", { text: "yend", filters: [["kind", 100 + i / 500]] })));
    const letters = new Set(points);
    for (const c of split) letters.delete(c);
    const runs = [];
    for (const c of [...letters].sort((a, b) => a - b)) { const l = runs.at(-1); if (l && l[1] + 1 === c) l[1] = c; else runs.push([c, c]); }
    t.rec("parts of words", runs.map(([a, b]) => (a === b ? a.toString(16) : `${a.toString(16)}-${b.toString(16)}`)).join(" "));
    // Case: the lower case of a letter finds the letter itself.
    const lone = [...letters].filter((c) => c > 0x7f && String.fromCodePoint(c).toLowerCase() !== String.fromCodePoint(c));
    await fresh(t);
    for (let i = 0; i < lone.length; i += 400) await put(t, lone.slice(i, i + 400).map((c) => ({ n: c, text: `z${String.fromCodePoint(c)}z`, kind: 1 })));
    // The word at the end keeps the others from being prefixes. The lower case of U+0130 leaves a lone "z", and which
    // 64 words that begins depends in the reference on what other scenarios deleted.
    const found = [];
    for (let i = 0; i < lone.length; i += 100) found.push(...(await t.http.query("search:many", { texts: lone.slice(i, i + 100).map((c) => `z${String.fromCodePoint(c).toLowerCase()}z nothing`) })));
    t.rec("lower case", found.map(([w, ns]) => `${w}:${ns}`).join(" "));
    await fresh(t);
  },
  async searchTerms(t) {
    await fresh(t);
    const long = (n, c = "a") => c.repeat(n);
    await put(t, [long(30), long(31), long(32), long(33), long(1000), "é".repeat(15), "é".repeat(16), "İ".repeat(15), "İ".repeat(16), `${long(40)} short`, "a b c d e f g h i j k l m n o p q r s t u v w x y z"].map((text, n) => ({ n, text })));
    for (const n of [1, 29, 30, 31, 32, 33, 1000]) await ask(t)(`word of ${n}`, { text: long(n) });
    for (const n of [14, 15, 16]) await ask(t)(`é by ${n}`, { text: "é".repeat(n) });
    for (const n of [14, 15, 16]) await ask(t)(`İ by ${n}`, { text: "İ".repeat(n) });
    await ask(t)("dropped word last", { text: `short ${long(40)}` });
    await ask(t)("dropped word first", { text: `${long(40)} sho` });
    // Sixteen words count, and only the sixteenth is then a prefix.
    const q = "k1 k2 k3 k4 k5 k6 k7 k8 k9 k10 k11 k12 k13 k14 k15";
    await fresh(t);
    await put(t, ["sixteen", "seventeen", "sixteenth", "seventeenth", "k15", "k150"].map((text, n) => ({ n, text })));
    for (const tail of ["", " sixteen", " sixteen seventeen", " sixte", " sixte seventeen", " nothing seventeen"]) await ask(t)(`sixteen words${tail}`, { text: q + tail });
    await ask(t)("long query", { text: "nothing ".repeat(5000) + "sixteen" });
    await ask(t)("repeated last word", { text: "sixteen sixteen" });
    for (const text of ["", " ", "...", "\u0000", "!?", "\n"]) await ask(t)(`empty ${JSON.stringify(text)}`, { text });
    // A prefix stands for at most 64 words, the first in order.
    await fresh(t);
    await put(t, Array.from({ length: 100 }, (_, n) => ({ n, lang: n % 2 ? "en" : "pt", kind: n, text: `pre${String(n * 7 % 100).padStart(2, "0")}` })));
    await ask(t)("hundred words with a prefix", { text: "pre" });
    await ask(t)("beside an exact word", { text: "pre99 pre" });
    await ask(t)("beside an unknown word", { text: "nope pre" });
    await ask(t)("beside a filter", { text: "pre", filters: [["lang", "en"]] });
    await ask(t)("beside two filters", { text: "pre", filters: [["lang", "en"], ["kind", 1]] });
    await ask(t)("narrower prefix", { text: "pre9" });
  },
  async searchFilters(t) {
    await fresh(t);
    const values = [1, -0, 0, 1n, 1.5, NaN, null, true, false, "x", "", "x".repeat(30), "x".repeat(31), "x".repeat(200), [], [1], [1, [2]], {}, { a: 1 }, { a: { b: "c" } }, new Uint8Array([1, 2]).buffer];
    await put(t, [...values.map((kind, n) => ({ n, text: "ant", kind, o: { p: kind } })), { n: 100, text: "ant" }, { n: 101, text: "ant", o: {} }, { n: 102, text: "ant", o: 5 }]);
    for (const x of values) await ask(t)(`kind ${t.show(x)}`, { text: "ant", filters: [["kind", x]] });
    await ask(t)("missing", { text: "ant", filters: [["kind"]] });
    await ask(t)("deep", { text: "ant", filters: [["o.p", "x"]] });
    await ask(t)("deep missing", { text: "ant", filters: [["o.p"]] });
    await ask(t)("same filter twice", { text: "ant", filters: [["kind", 1], ["kind", 1]] });
    await ask(t)("contradiction", { text: "ant", filters: [["kind", 1], ["kind", "x"]] });
    await ask(t)("three filters", { text: "ant", filters: [["kind", 1], ["o.p", 1], ["lang"]] });
    await ask(t)("eight filters", { text: "ant", filters: Array.from({ length: 8 }, () => ["kind", 1]) });
    await ask(t)("nine filters", { text: "ant", filters: Array.from({ length: 9 }, () => ["kind", 1]) });
    await ask(t)("filter and .filter", { text: "ant", filters: [["lang"]], above: 5 });
  },
  async searchErrors(t) {
    await fresh(t);
    await put(t, [{ n: 1, text: "ant", o: { text: "bee" } }]);
    await ask(t)("deep search field", { index: "by_deep", field: "o.text", text: "be" });
    await ask(t)("wrong search field", { field: "lang", text: "ant" });
    await ask(t)("wrong search field, empty text", { field: "lang", text: "" });
    await ask(t)("bad search field", { field: "a..b", text: "ant" });
    await ask(t)("reserved search field", { field: "$x", text: "ant" });
    await ask(t)("no search", {});
    await ask(t)("only a filter", { filters: [["kind", 1]] });
    await ask(t)("two searches", { text: "ant", again: "bee" });
    await ask(t)("two searches, the first empty", { text: "", again: "bee" });
    await ask(t)("not a filter field", { text: "ant", filters: [["n", 1]] });
    await ask(t)("not a filter field, empty text", { text: "", filters: [["n", 1]] });
    await ask(t)("no filters on this index", { index: "by_deep", field: "o.text", text: "bee", filters: [["kind", 1]] });
    await ask(t)("bad filter field", { text: "ant", filters: [["a..b", 1]] });
    await ask(t)("no such index", { index: "by_nope", text: "ant" });
    await ask(t)("no such index, empty text", { index: "by_nope", text: "" });
    await ask(t)("database index", { index: "by_n", text: "ant" });
    await ask(t)("built-in index", { index: "by_creation_time", text: "ant" });
    await ask(t)("vector index", { table: "searchVecs", index: "by_v", text: "ant" });
    await ask(t)("no such table", { table: "searchNope", text: "ant" });
    await ask(t)("bad table name", { table: "no-table", text: "ant" });
    await ask(t)("bad index name", { index: "no-index", text: "ant" });
    await ask(t)("system table", { table: "_storage", index: "by_text", text: "ant" });
    for (const text of [5, null, ["ant"], { a: 1 }]) await ask(t)(`text ${t.show(text)}`, { text });
    await ask(t)("order asc", { text: "ant", order: "asc" });
    await ask(t)("order desc", { text: "ant", order: "desc" });
    await ask(t)("nine filters and a wrong one", { text: "ant", filters: [...Array.from({ length: 9 }, () => ["kind", 1]), ["n", 1]] });
  },
  // Writes and searches in one mutation.
  async searchOwnWrites(t) {
    await fresh(t);
    await put(t, [{ n: 1, lang: "en", text: "ant bee" }, { n: 2, lang: "en", text: "ant" }, { n: 3, lang: "pt", text: "bee cow" }]);
    const s = (text, filters) => ({ op: "search", text, ...(filters ? { filters } : {}) });
    const run = (label, steps, fail) => t.try(label, () => t.http.mutation("search:steps", { steps, ...(fail ? { fail } : {}) }));
    await run("insert", [s("ant"), { op: "insert", doc: { n: 4, lang: "en", text: "ant ant" } }, s("ant"), s("an"), s("ant", [["lang", "en"]])]);
    await run("patch", [{ op: "patch", n: 1, with: { text: "bee" } }, s("ant"), s("bee"), { op: "patch", n: 1, with: { text: "ant dog" } }, s("ant"), s("do")]);
    await run("patch a filter", [{ op: "patch", n: 2, with: { lang: "pt" } }, s("ant", [["lang", "en"]]), s("ant", [["lang", "pt"]])]);
    await run("patch something else", [{ op: "patch", n: 2, with: { extra: 1 } }, s("ant")]);
    await run("delete", [{ op: "delete", n: 2 }, s("ant"), { op: "insert", doc: { n: 2, text: "ant" } }, s("ant")]);
    await run("insert and delete", [{ op: "insert", doc: { n: 9, text: "wasp" } }, s("wasp"), { op: "delete", n: 9 }, s("wasp"), s("was")]);
    await run("remove the text", [{ op: "patch", n: 3, with: { text: null } }, s("bee"), s("cow"), { op: "replace", n: 3, doc: { n: 3, text: "cow cow" } }, s("cow")]);
    await run("nested", [{ op: "insert", doc: { n: 20, text: "newt" } }, { op: "nested", steps: [s("newt"), { op: "insert", doc: { n: 21, text: "newt newt" } }, s("newt")] }, s("newt")]);
    await run("nested undone", [{ op: "nested", steps: [{ op: "insert", doc: { n: 22, text: "newt" } }, { op: "delete", n: 20 }, s("newt")], fail: true }, s("newt")]);
    await run("undone", [{ op: "insert", doc: { n: 30, text: "yak" } }, s("yak")], true);
    await ask(t)("after all", { texts: ["ant", "bee", "cow", "dog", "newt", "yak", "wasp"] }, "many");
    // Statistics move with the transaction's own writes: "bee" becomes common, so "cow" outweighs it.
    await fresh(t);
    await put(t, [{ n: 1, text: "ant" }, { n: 2, text: "bee" }, { n: 3, text: "cow cow" }]);
    await run("statistics", [s("ant bee"), ...Array.from({ length: 6 }, (_, i) => ({ op: "insert", doc: { n: 40 + i, text: "bee dog elk" } })), s("ant bee"), s("bee ant"), { op: "delete", n: 2 }, s("bee ant")]);
  },
  async searchPages(t) {
    await fresh(t);
    await put(t, corpus(300, 3));
    const walk = async (label, args, size, more = {}) => {
      const pages = [];
      let cursor = null;
      for (let i = 0; i < 40; i++) {
        const r = await t.http.query("search:page", { ...args, opts: { numItems: size, cursor, ...more } });
        pages.push({ ...r, continueCursor: r.continueCursor === "" ? "" : "<cursor>" });
        cursor = r.continueCursor;
        if (r.isDone) break;
      }
      t.rec(label, pages);
    };
    await walk("by ten", { text: "river stone" }, 10);
    await walk("by one", { text: "harbour", filters: [["lang", "en"]] }, 1);
    await walk("filtered", { text: "the", above: 250 }, 7);
    await walk("nothing", { text: "zzz" }, 5);
    await walk("empty text", { text: "" }, 5);
    await walk("rows read", { text: "the river" }, 20, { maximumRowsRead: 8 });
    await t.try("page of none", () => t.http.query("search:page", { text: "the", opts: { numItems: 0, cursor: null } }));
    await t.try("bad cursor", () => t.http.query("search:page", { text: "the", opts: { numItems: 5, cursor: "nope" } }));
    await t.try("other cursor", async () => { const r = await t.http.query("search:page", { text: "the", opts: { numItems: 5, cursor: null } }); return await t.http.query("search:page", { text: "river", opts: { numItems: 5, cursor: r.continueCursor } }); });
    // Between two pages the best of all appears, then what was seen goes.
    const one = await t.http.query("search:page", { text: "bridge", opts: { numItems: 4, cursor: null } });
    await put(t, [{ n: 1000, text: "bridge" }]);
    const args = { text: "bridge", opts: { numItems: 4, cursor: one.continueCursor } };
    t.rec("next page after a change", (await t.http.query("search:page", args)).page.length);
    await t.try("fixed end", async () => (await t.http.query("search:page", { text: "bridge", opts: { numItems: 4, cursor: null, endCursor: one.continueCursor } })).page.length > 3);
    for (const count of [0, 1, 5, 299]) await ask(t)(`take ${count}`, { text: "the river", count }, "take");
    await ask(t)("take less than nothing", { text: "the river", count: -1 }, "take");
    await ask(t)("take from a filter", { text: "the river", count: 5, above: 200 }, "take");
    await ask(t)("first", { text: "stone" }, "first");
    await ask(t)("first of none", { text: "zzz" }, "first");
    await ask(t)("unique", { text: "stone" }, "unique");
    await ask(t)("unique of none", { text: "zzz" }, "unique");
    await ask(t)("metrics", { text: "harbour" }, "metrics");
    await ask(t)("metrics of nothing", { text: "zzz" }, "metrics");
    await ask(t)("metrics of an empty text", { text: "" }, "metrics");
  },
  async searchLimits(t) {
    await fresh(t);
    await put(t, Array.from({ length: 1023 }, (_, n) => ({ n, text: "ant" })));
    await ask(t)("1023 matches", { text: "ant" }, "count");
    await put(t, [{ n: 1023, text: "ant" }]);
    await ask(t)("1024 matches", { text: "ant" }, "count");
    await ask(t)("1024 of 1024", { text: "ant", count: 1024 }, "take");
    await put(t, [{ n: 1024, text: "ant ant" }]);
    await ask(t)("1025 matches", { text: "ant" }, "count");
    await ask(t)("1024 of 1025", { text: "ant", count: 1024 }, "take");
    await ask(t)("filtered to nothing", { text: "ant", above: 5000 }, "first");
    await t.try("last page", async () => { let cursor = null, n = 0; for (;;) { const r = await t.http.query("search:page", { text: "ant", opts: { numItems: 500, cursor } }); n += r.page.length; if (r.isDone) return n; cursor = r.continueCursor; } });
    for (const numItems of [1024, 1025, 2000]) await t.try(`page of ${numItems}`, async () => { const r = await t.http.query("search:page", { text: "ant", opts: { numItems, cursor: null } }); return [r.page.length, r.isDone]; });
    await t.try("rows to read", async () => { const r = await t.http.query("search:page", { text: "ant", opts: { numItems: 20, cursor: null, maximumRowsRead: 5 } }); return [r.page.length, r.isDone]; });
  },
  async searchLongTexts(t) {
    await fresh(t);
    await put(t, [{ n: 1, text: "needle" }, { n: 2, text: "needle in a haystack" }]);
    for (const [n, words] of [[3, 1000], [4, 5000], [5, 60000]]) await t.try(`${words} words`, () => t.http.mutation("search:putLong", { n, text: "needle", words, base: n * 100000 }));
    await ask(t)("found in all", { text: "needle" });
    await ask(t)("a word of one", { text: "w" + (3 * 100000 + 999).toString(36) });
    await ask(t)("the last word", { text: "w" + (5 * 100000 + 59999).toString(36) });
    await t.try("same word many times", () => t.http.mutation("search:put", { docs: [{ n: 6, text: "needle ".repeat(100000) }] }));
    await ask(t)("repeated", { text: "needle" });
    await t.try("shorten", () => t.http.mutation("search:steps", { steps: [{ op: "patch", n: 5, with: { text: "short needle" } }, { op: "search", text: "needle" }] }));
    await ask(t)("after shortening", { text: "needle" });
    await fresh(t);
  },
  // What a watched search sees, and what it is not told.
  async searchLive(t) {
    await fresh(t);
    await put(t, [{ n: 1, lang: "en", text: "ant bee" }, { n: 2, lang: "en", text: "ant" }]);
    const c = new ConvexClient(t.target.url, { webSocketConstructor: WebSocket });
    try {
      const seen = { ant: [], an: [], en: [], none: [], page: [] };
      const watch = (k, args, fn = "all") => c.onUpdate(`search:${fn}`, args, (r) => seen[k].push(r));
      watch("ant", { text: "ant" });
      watch("an", { text: "an" });
      watch("en", { text: "ant", filters: [["lang", "en"]] });
      watch("none", { text: "zzz" });
      watch("page", { text: "ant", count: 1 }, "take");
      await until(() => Object.values(seen).every((s) => s.length));
      const now = async (label, f, done) => { await f(); await until(done, 5000); await sleep(100); t.rec(label, JSON.parse(JSON.stringify(seen))); };
      const last = (k) => JSON.stringify(seen[k].at(-1));
      await now("insert", () => put(t, [{ n: 3, lang: "pt", text: "ant ant" }]), () => last("ant").includes("3") && last("an").includes("3"));
      await now("longer word", () => put(t, [{ n: 4, lang: "en", text: "antler" }]), () => last("an").includes("4") && last("en").includes("4") && last("ant").includes("4"));
      await now("a new match for none", () => put(t, [{ n: 5, text: "zzzz" }]), () => last("none").includes("5"));
      await now("unrelated", () => put(t, [{ n: 6, text: "wasp" }]), () => true);
      await now("update", () => t.http.mutation("search:steps", { steps: [{ op: "patch", n: 2, with: { text: "gone" } }] }), () => !last("ant").includes("2") && !last("en").includes("2") && !last("an").includes("2"));
      await now("filter field", () => t.http.mutation("search:steps", { steps: [{ op: "patch", n: 3, with: { lang: "en" } }] }), () => last("en").includes("3"));
      await now("delete", () => t.http.mutation("search:steps", { steps: [{ op: "delete", n: 3 }] }), () => !last("ant").includes("3") && !last("en").includes("3") && !last("an").includes("3"));
    } finally { await c.close(); }
  },
  // Documents that do not match change how common words are. Who watches hears of it only by chance.
  async searchLiveStatistics(t) {
    await fresh(t);
    await put(t, [{ n: 1, lang: "en", text: "ant" }, { n: 2, lang: "en", text: "bee" }, { n: 3, lang: "en", text: "cow" }]);
    const c = new ConvexClient(t.target.url, { webSocketConstructor: WebSocket });
    try {
      const seen = { plain: [], en: [] };
      c.onUpdate("search:all", { text: "ant bee" }, (r) => seen.plain.push(r));
      c.onUpdate("search:all", { text: "ant bee", filters: [["lang", "en"]] }, (r) => seen.en.push(r));
      await until(() => seen.plain.length && seen.en.length);
      await put(t, Array.from({ length: 5 }, (_, i) => ({ n: 10 + i, lang: "pt", text: "ant dog elk fox gnu hen" })));
      await until(() => seen.plain.length > 1);
      await sleep(200);
      t.rec("words made common elsewhere", seen);
      await put(t, [{ n: 20, lang: "en", text: "yak" }]);
      await sleep(200);
      t.rec("after a document with the filter's value", seen);
    } finally { await c.close(); }
  },
  async searchConflicts(t) {
    await fresh(t);
    const rs = await Promise.allSettled(Array.from({ length: 12 }, () => t.http.mutation("search:addOne", { word: "tick" })));
    t.rec("each saw another count", rs.map((r) => (r.status === "fulfilled" ? r.value : r.reason.message)).sort((a, b) => a - b));
    await ask(t)("all are there", { text: "tick" });
  },
  // ---- Pushes -----------------------------------------------------------------------------------
  // An index built over documents that are there already, staged first, then put into use, changed and dropped.
  async searchBuild(t) {
    await fresh(t);
    await put(t, corpus(300, 9).map((d) => ({ ...d, title: d.text.split(" ").slice(0, 5).join(" ") })));
    const look = (label, more = "") => ask(t)(label, { index: "by_title", field: "title", texts: ["river", "the", "mou", "of stone", "walking"].map((w) => w + more) }, "many");
    const index = (more) => `.searchIndex("by_title", { searchField: "title", ${more} })`;
    await rebuild(t, "searchDocs: defineTable(v.any())", [
      ["staged", index(`filterFields: ["lang"], staged: true`), async () => { await look("staged"); await put(t, [{ n: 1000, title: "river", text: "x" }]); }],
      ["enabled", index(`filterFields: ["lang"]`), async () => {
        await look("enabled");
        await t.try("changed in the same mutation", () => t.http.mutation("search:steps", { steps: [{ op: "delete", n: 1000 }, { op: "patch", n: 5, with: { title: "river river" } }, { op: "search", index: "by_title", field: "title", text: "river" }] }));
        await look("changed documents");
      }],
      ["other filters", index(`filterFields: ["kind"]`), async () => {
        await ask(t)("new filter", { index: "by_title", field: "title", text: "river", filters: [["kind", 3]] });
        await ask(t)("old filter", { index: "by_title", field: "title", text: "river", filters: [["lang", "en"]] });
        await look("other filters");
      }],
    ]);
    // Other words than before: the reference may still answer the same question from its cache of results.
    await look("dropped", " now");
    await fresh(t);
  },
  async searchBuildVectors(t) {
    await fresh(t, "searchVecs");
    const rnd = random(5);
    await put(t, Array.from({ length: 200 }, (_, n) => ({ n, tag: n % 2 ? "a" : "b", w: vec(rnd, 4) })), "searchVecs");
    const w = { index: "by_w", v: [1, 0, 0, 0] };
    const look = async (label) => { await near(t)(label, w); await near(t)(`${label}, filtered`, { ...w, filter: ["eq", "tag", "a"] }); };
    const index = (more) => `.vectorIndex("by_w", { vectorField: "w", dimensions: 4, ${more} })`;
    await rebuild(t, "searchVecs: defineTable(v.any())", [
      ["staged", index(`filterFields: ["tag"], staged: true`), async () => { await look("staged"); await put(t, [{ n: 1000, tag: "a", w: [1, 0, 0, 0] }], "searchVecs"); }],
      ["enabled", index(`filterFields: ["tag"]`), async () => {
        await look("enabled");
        await t.http.mutation("search:steps", { steps: [{ op: "delete", table: "searchVecs", n: 1000 }, { op: "patch", table: "searchVecs", n: 5, with: { w: [1, 0.01, 0, 0] } }] });
        await look("changed documents");
      }],
      ["other filters", index(`filterFields: ["kind"]`), () => look("other filters")],
    ]);
    await look("dropped");
    await fresh(t, "searchVecs");
  },
  async searchComponents(t) {
    const files = {
      "convex.config.ts": `import { defineApp } from "convex/server"; import library from "./searchLibrary/convex.config"; const app = defineApp(); app.use(library, { name: "one" }); app.use(library, { name: "two" }); export default app;`,
      "searchLibrary/convex.config.ts": `import { defineComponent } from "convex/server"; export default defineComponent("library");`,
      "searchLibrary/schema.ts": `import { defineSchema, defineTable } from "convex/server"; import { v } from "convex/values";
        export default defineSchema({ searchDocs: defineTable(v.any()).searchIndex("by_text", { searchField: "text" }), vecs: defineTable(v.any()).vectorIndex("by_v", { vectorField: "v", dimensions: 2 }) });`,
      "searchLibrary/lib.ts": `import { queryGeneric as query, mutationGeneric as mutation, actionGeneric as action } from "convex/server"; import { v } from "convex/values";
        export const put = mutation({ args: { table: v.string(), doc: v.any() }, handler: async (ctx, a) => { await ctx.db.insert(a.table, a.doc); return null; } });
        export const find = query({ args: { text: v.string() }, handler: async (ctx, a) => (await ctx.db.query("searchDocs").withSearchIndex("by_text", (q) => q.search("text", a.text)).collect()).map((d) => d.n) });
        export const near = action({ args: { v: v.array(v.number()) }, handler: async (ctx, a) => (await ctx.vectorSearch("vecs", "by_v", { vector: a.v })).map((r) => r._score) });`,
      "searchMounted.ts": `import { queryGeneric as query, mutationGeneric as mutation, actionGeneric as action, componentsGeneric } from "convex/server"; const { one, two } = componentsGeneric() as any;
        export const fill = mutation({ handler: async (ctx) => { for (const [c, k] of [[one, 0], [two, 10]] as any) { for (const [i, text] of ["ant", "ant ant", "bee"].entries()) await ctx.runMutation(c.lib.put, { table: "searchDocs", doc: { n: k + i, text } }); await ctx.runMutation(c.lib.put, { table: "vecs", doc: { v: [1, k] } }); } return null; } });
        export const find = query({ handler: async (ctx) => [await ctx.runQuery(one.lib.find, { text: "an" }), await ctx.runQuery(two.lib.find, { text: "ant bee" })] });
        export const near = action({ handler: async (ctx) => [await ctx.runAction(one.lib.near, { v: [1, 0] }), await ctx.runAction(two.lib.near, { v: [1, 0] })] });`,
    };
    await fresh(t);
    await put(t, [{ n: 99, text: "ant" }]);
    fs.mkdirSync(t.tmp("convex/searchLibrary"), { recursive: true });
    try {
      for (const [name, source] of Object.entries(files)) t.write(t.tmp(`convex/${name}`), source);
      await t.cli("deploy", ["deploy", "--typecheck", "disable", "--codegen", "disable", "-y"]);
      await t.try("fill", () => t.http.mutation("searchMounted:fill", {}));
      await t.try("text", () => t.http.query("searchMounted:find", {}));
      await t.try("vectors", () => t.http.action("searchMounted:near", {}));
      await ask(t)("the app's own", { text: "ant" });
    } finally {
      for (const name of [...Object.keys(files), "searchLibrary"]) fs.rmSync(t.tmp(`convex/${name}`), { recursive: true, force: true });
      await t.cli("restore the app", ["deploy", "--typecheck", "disable", "--codegen", "disable", "-y"]);
    }
  },
  // ---- Vectors ----------------------------------------------------------------------------------
  async searchVectors(t) {
    await fresh(t, "searchVecs");
    const rnd = random(11);
    const docs = Array.from({ length: 300 }, (_, n) => ({ n, tag: "abc"[n % 3], kind: n % 5, v: vec(rnd, 4), o: { wide: vec(rnd, 100), p: n % 2 }, ...(n < 40 ? { large: vec(rnd, 1536) } : {}) }));
    for (let i = 0; i < docs.length; i += 40) await put(t, docs.slice(i, i + 40), "searchVecs");
    const go = near(t);
    for (let i = 0; i < 6; i++) await go(`by_v ${i}`, { v: vec(rnd, 4) });
    for (let i = 0; i < 6; i++) await go(`by_wide ${i}`, { index: "by_wide", v: vec(rnd, 100), limit: 20 });
    for (let i = 0; i < 4; i++) await go(`by_large ${i}`, { index: "by_large", v: vec(rnd, 1536), limit: 40 });
    // Processors have another way of multiplying for vectors of this size.
    const other = random(12);
    for (let i = 0; i < 3; i++) await put(t, Array.from({ length: 40 }, (_, n) => ({ n: 1000 + 40 * i + n, mid: vec(other, 27) })), "searchVecs");
    for (let i = 0; i < 6; i++) await go(`by_mid ${i}`, { index: "by_mid", v: vec(other, 27), limit: 20 });
    await go("a stored one", { v: docs[7].v, limit: 3 });
    await go("the same, longer", { v: docs[7].v.map((x) => x * 1000), limit: 3 });
    await go("its opposite", { v: docs[7].v.map((x) => -x), limit: 3 });
    for (const limit of [1, 255, 256]) await t.try(`limit ${limit}`, async () => (await t.http.action("search:nearest", { v: [1, 0, 0, 0], limit })).map((r) => r[0]));
    for (const limit of [0, 257, -1, 1.5, "3", 5000000000]) await go(`limit ${t.show(limit)}`, { v: [1, 0, 0, 0], limit });
    for (const [label, filter] of Object.entries({
      tag: ["eq", "tag", "a"], number: ["eq", "kind", 2], "deep field": ["eq", "o.p", 1], "no such value": ["eq", "tag", "zzz"], missing: ["eq", "tag"],
      "or on one field": ["or", ["eq", "tag", "a"], ["eq", "tag", "b"]], "or on two fields": ["or", ["eq", "tag", "a"], ["eq", "kind", 2]], "nested or": ["or", ["or", ["eq", "tag", "a"], ["eq", "kind", 1]], ["eq", "o.p", 0]], "the same twice": ["or", ["eq", "tag", "a"], ["eq", "tag", "a"]],
      "empty or": ["or"], "or of one": ["or", ["eq", "tag", "c"]], literal: ["literal", true], "literal string": ["literal", "x"], "unknown field": ["eq", "n", 1], "bad field": ["eq", "a..b", 1],
      "64 values": ["or", ...Array.from({ length: 64 }, (_, i) => ["eq", "kind", i])], "65 values": ["or", ...Array.from({ length: 65 }, (_, i) => ["eq", "kind", i])], "65 equal values": ["or", ...Array.from({ length: 65 }, () => ["eq", "kind", 1])],
    })) await go(`filter ${label}`, { v: [1, 0.5, 0, 0], filter });
  },
  async searchVectorErrors(t) {
    await fresh(t, "searchVecs");
    const go = near(t), raw = (label, args) => t.try(label, () => t.http.action("search:nearestRaw", args));
    await go("nothing there", { v: [1, 0, 0, 0] });
    await put(t, [{ n: 1, v: [1, 0, 0, 0] }, { n: 2, v: [1, 0, 0] }, { n: 3, v: [1, 0, 0, "x"] }, { n: 4, v: [1, 0, 0, 0n] }, { n: 5, v: "x" }, { n: 6 }, { n: 7, v: [0, 0, 0, 0] }, { n: 8, v: [NaN, 0, 0, 0] }, { n: 9, v: [Infinity, 0, 0, 0] }, { n: 10, v: [1e300, 1, 0, 0] }, { n: 11, v: [1e-30, 0, 0, 0] }, { n: 12, v: [1e30, 1e30, 0, 0] }], "searchVecs");
    await t.try("odd vectors", async () => (await t.http.action("search:nearest", { v: [1, 0, 0, 0], limit: 20 })).map(([n, s]) => [n, t.show(s)]).sort((a, b) => a[0] - b[0]));
    await t.try("zero query", async () => (await t.http.action("search:nearest", { v: [0, 0, 0, 0], limit: 20 })).map(([n, s]) => [n, t.show(s)]).sort((a, b) => a[0] - b[0]));
    for (const v of [[], [1], [1, 0, 0], [1, 0, 0, 0, 0], Array(4097).fill(0), "x", null, [1, 0, 0, "x"], [1, 0, 0, null], [1, 0, 0, NaN], [1, 0, 0, Infinity], [1, 0, 0, 1n], [1e300, 0, 0, 0]]) await raw(`vector ${t.show(v).slice(0, 40)}`, { v });
    await raw("no such index", { index: "by_nope", v: [1, 0, 0, 0] });
    await raw("no such table", { table: "searchNope", v: [1, 0, 0, 0] });
    await raw("bad table", { table: "no-table", v: [1, 0, 0, 0] });
    await raw("bad index", { index: "no-index", v: [1, 0, 0, 0] });
    await raw("database index", { index: "by_n", v: [1, 0, 0, 0] });
    await raw("text index", { table: "searchDocs", index: "by_text", v: [1, 0, 0, 0] });
    await raw("wrong size and limit", { v: [1], limit: 1000 });
    await raw("wrong field, size and limit", { v: [1], limit: 1000, filter: ["eq", "n", 1] });
    await raw("wrong field and size", { v: [1], filter: ["eq", "n", 1] });
    for (const x of [{ $and: [] }, { $neq: [{ $field: "tag" }, { $literal: 1 }] }, { $eq: [{ $literal: 1 }, { $literal: 1 }] }, { $eq: [{ $field: "tag" }, { $field: "kind" }] }, { $eq: [{ $literal: 1 }, { $field: "tag" }] }, { $field: "tag" }, { $nope: 1 }, { $eq: 1 }, 5, null, { $or: 1 }, { $or: [{ $literal: true }] }])
      await raw(`expression ${JSON.stringify(x)}`, { v: [1, 0, 0, 0], filter: ["raw", JSON.stringify(x)] });
    await t.try("not in queries", () => t.http.query("search:inQuery", {}));
    // Vectors come and go with their documents.
    await fresh(t, "searchVecs");
    await put(t, [{ n: 1, tag: "a", v: [1, 0, 0, 0] }, { n: 2, tag: "a", v: [0, 1, 0, 0] }], "searchVecs");
    const step = (...steps) => t.http.mutation("search:steps", { steps: steps.map((s) => ({ table: "searchVecs", ...s })) });
    await step({ op: "patch", n: 1, with: { v: [0, 0, 1, 0] } });
    await go("moved", { v: [1, 0.5, 0, 0] });
    await step({ op: "patch", n: 1, with: { v: [1] } });
    await go("no longer a vector", { v: [1, 0.5, 0, 0] });
    await step({ op: "patch", n: 2, with: { tag: "b" } });
    await go("another tag", { v: [1, 0.5, 0, 0], filter: ["eq", "tag", "b"] });
    await go("the old tag", { v: [1, 0.5, 0, 0], filter: ["eq", "tag", "a"] });
    await step({ op: "delete", n: 2 });
    await go("deleted", { v: [1, 0.5, 0, 0] });
    await fresh(t, "searchVecs");
  },
  // The route that Node.js actions use. Without the token of a running action it tells nothing.
  async searchDashboard(t) {
    await fresh(t);
    await put(t, [...Array(6).keys()].map((n) => ({ n, text: `box ${"red ".repeat(n)}`, lang: n % 2 ? "en" : "de", ...(n > 2 ? { kind: n } : {}) })));
    const a = new ConvexHttpClient(t.target.url, { logger: false });
    a.setAdminAuth(t.target.adminKey);
    const page = (label, filters, cursor = null) => t.try(label, async () => { const r = await a.query("_system/frontend/paginatedTableDocuments:default", { table: "searchDocs", filters: Buffer.from(JSON.stringify(filters)).toString("base64"), paginationOpts: { numItems: 4, cursor } }); return { done: r.isDone, page: r.page.map((d) => d.n ?? d) }; });
    const by = (index, more) => ({ clauses: [], order: "asc", index: { name: "by_text", search: "red", clauses: [], ...index }, ...more });
    const on = (field, value, enabled = true) => ({ field, value, enabled });
    await page("words", by({}));
    await page("no words", by({ search: "" }));
    await page("descending", by({}, { order: "desc" }));
    await page("no order", by({}, { order: undefined }));
    await page("filter", by({ clauses: [on("lang", "en")] }));
    await page("filter off", by({ clauses: [on("lang", "en", false), on("n", 1, false)] }));
    await page("two filters", by({ clauses: [on("lang", "en"), on("kind", 3)] }));
    await page("filter on nothing", by({ clauses: [on("kind", null)] }));
    await page("filter twice", by({ clauses: [on("kind", 3, false), on("lang", "en"), on("lang", "de")] }));
    await page("wrong filter", by({ clauses: [on("lang", "en"), on("n", 1)] }));
    await page("and a clause", by({}, { clauses: [{ id: "a", field: "n", op: "gt", value: 3 }] }));
    await page("no such index", by({ name: "by_nope" }));
    await page("database index", by({ name: "by_n" }));
    await page("not as a search", by({ search: undefined }));
  },
  async searchCallback(t) {
    const post = async (headers, body) => { const r = await t.fetch("/api/actions/vector_search", { method: "POST", headers: { "content-type": "application/json", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) }); return { status: r.status, type: r.headers.get("content-type"), body: await r.text() }; };
    const body = { query: { indexName: "searchVecs.by_v", vector: [1, 0, 0, 0], limit: 1, expressions: null } };
    await t.try("no token", () => post({}, body));
    await t.try("admin key instead", () => post({ authorization: `Convex ${t.target.adminKey}` }, body));
    await t.try("bad token", () => post({ "Convex-Action-Callback-Token": "nope" }, body));
    await t.try("no token, bad body", () => post({}, "{"));
    await t.try("GET", async () => { const r = await t.fetch("/api/actions/vector_search"); return { status: r.status, body: await r.text() }; });
  },
};
