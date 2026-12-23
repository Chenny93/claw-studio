"use strict";
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const VALID_STATUS = new Set(["pending", "sent", "replied", "skipped"]);
const VALID_BUCKET = new Set(["recon", "fee", "hobby", "other"]);

function extractTweetId(url) {
  const m = String(url || "").match(/status\/(\d{10,25})/);
  return m ? m[1] : "";
}

function makeId(seed) {
  return crypto.createHash("sha1").update(String(seed || Math.random())).digest("hex").slice(0, 12);
}

const SEED_ITEMS = [
  {
    id: makeId("2135435466581176514"),
    tweetId: "2135435466581176514",
    url: "https://x.com/i/web/status/2135435466581176514",
    handle: "@KoldiBricks",
    bucket: "recon",
    status: "sent",
    text: "My LEGO sheet shows about 527 sealed sets (307 different sets). Roughly $17,900 paid, estimated value around $32,900. Looks nice on paper, but that's not profit. eBay fees, shipping, and time to sell eat into it.",
    numbers: "527 sets · $17,900 paid vs $32,900 est. ($15k spread)",
    draft: "527 sets is a serious inventory — totally get that gap between paper value and realized profit. Once eBay fees (~13.6%) and shipping hit 527 boxes, that $15k spread drops fast. How are you tracking actual net per sold set right now — still in that same sheet?",
    note: "Day 1 sent (eBay reseller using Grok bots)",
    createdAt: Date.parse("2026-12-23T13:10:00Z"),
    updatedAt: Date.parse("2026-12-23T13:12:00Z"),
  },
  {
    id: makeId("@hvperlazr-kofi-paypal-20261223"),
    tweetId: "",
    url: "https://x.com/hvperlazr",
    handle: "@hvperlazr",
    bucket: "fee",
    status: "sent",
    text: "wow kofi doesnt even give me the full dollar $1 -> $0.40 because of paypal processing fees too 😭😭😭😭",
    numbers: "$1.00 -> $0.40 (~60% eaten by fees)",
    draft: "Yeah that fixed fee is brutal on small tips — PayPal's flat $0.49 per transaction alone eats ~50% of a $1 Ko-fi donation before the percentage or cross-border fee even kicks in. Have you thought about bumping the preset tip to $3-$5?",
    note: "Day 1 sent (if replies, ask PayPal country / cross-border)",
    createdAt: Date.parse("2026-12-23T11:36:00Z"),
    updatedAt: Date.parse("2026-12-23T11:38:00Z"),
  },
  {
    id: makeId("@iitsnotbee-poshmark-20261223"),
    tweetId: "",
    url: "https://x.com/iitsnotbee",
    handle: "@iitsnotbee",
    bucket: "fee",
    status: "sent",
    text: "Poshmark fees are absolutely ridiculous",
    numbers: "No $ given yet (Poshmark: $2.95 <$15 / 20% >=$15)",
    draft: "Agreed — that 20% cut hits hard on $15+ items (and $2.95 flat under $15). Was it a smaller sale or did a shipping discount eat the rest of your margin?",
    note: "Day 1 sent (warm-up fee rant)",
    createdAt: Date.parse("2026-12-23T11:36:00Z"),
    updatedAt: Date.parse("2026-12-23T11:38:00Z"),
  },
];

module.exports = function createXPicksStore({ dataDir }) {
  const file = path.join(dataDir, "x-picks.json");

  function load() {
    try {
      if (fs.existsSync(file)) {
        const d = JSON.parse(fs.readFileSync(file, "utf8"));
        if (d && Array.isArray(d.items)) return d;
      }
    } catch {}
    const init = { items: SEED_ITEMS, updatedAt: Date.now() };
    save(init);
    return init;
  }

  function save(state) {
    state.updatedAt = Date.now();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), "utf8");
    fs.renameSync(tmp, file);
  }

  function withCounts(state) {
    const items = (state.items || []).slice().sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    const counts = { total: items.length, pending: 0, sent: 0, replied: 0, skipped: 0, reconSent: 0, reconReplied: 0, feeReplied: 0, hobbyReplied: 0 };
    for (const it of items) {
      const s = VALID_STATUS.has(it.status) ? it.status : "pending";
      counts[s]++;
      if (it.bucket === "recon") {
        if (s === "sent" || s === "replied") counts.reconSent++;
        if (s === "replied") counts.reconReplied++;
      }
      if (it.bucket === "fee" && s === "replied") counts.feeReplied++;
      if (it.bucket === "hobby" && s === "replied") counts.hobbyReplied++;
    }
    return { items, counts, updatedAt: state.updatedAt || Date.now() };
  }

  return {
    getState() { return withCounts(load()); },
    add(input = {}) {
      const state = load();
      const url = String(input.url || "").trim();
      const text = String(input.text || "").trim();
      if (!url && !text) throw new Error("需要原帖链接或正文");
      const tweetId = String(input.tweetId || extractTweetId(url)).trim();
      const existing = state.items.find(x => (tweetId && x.tweetId === tweetId) || (url && x.url === url));
      if (existing) return withCounts(state);
      const now = Date.now();
      const item = {
        id: makeId(tweetId || url || (text + ":" + now)),
        tweetId,
        url: url || (tweetId ? "https://x.com/i/web/status/" + tweetId : ""),
        handle: String(input.handle || "").trim(),
        bucket: VALID_BUCKET.has(input.bucket) ? input.bucket : "recon",
        status: VALID_STATUS.has(input.status) ? input.status : "pending",
        text,
        numbers: String(input.numbers || "").trim(),
        draft: String(input.draft || "").trim(),
        note: String(input.note || "").trim(),
        createdAt: Number(input.createdAt) || now,
        updatedAt: now,
      };
      state.items.unshift(item);
      save(state);
      return withCounts(state);
    },
    setStatus(id, status, note) {
      const state = load();
      const it = state.items.find(x => x.id === id);
      if (!it) throw new Error("未找到该条目");
      if (!VALID_STATUS.has(status)) throw new Error("无效状态");
      it.status = status;
      if (note !== undefined) it.note = String(note || "").trim();
      it.updatedAt = Date.now();
      save(state);
      return withCounts(state);
    },
    update(id, patch = {}) {
      const state = load();
      const it = state.items.find(x => x.id === id);
      if (!it) throw new Error("未找到该条目");
      if (patch.draft !== undefined) it.draft = String(patch.draft || "").trim();
      if (patch.note !== undefined) it.note = String(patch.note || "").trim();
      if (patch.numbers !== undefined) it.numbers = String(patch.numbers || "").trim();
      if (patch.handle !== undefined) it.handle = String(patch.handle || "").trim();
      if (patch.bucket && VALID_BUCKET.has(patch.bucket)) it.bucket = patch.bucket;
      if (patch.status && VALID_STATUS.has(patch.status)) it.status = patch.status;
      it.updatedAt = Date.now();
      save(state);
      return withCounts(state);
    },
    remove(id) {
      const state = load();
      state.items = state.items.filter(x => x.id !== id);
      save(state);
      return withCounts(state);
    },
  };
};
