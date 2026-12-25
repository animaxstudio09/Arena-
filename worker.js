// Cloudflare Worker: Telegram থেকে ডিপোজিট/উইথড্র অ্যাপ্রুভ-রিজেক্ট
// Secrets: BOT_TOKEN, CHAT_ID, WEBHOOK_SECRET, FIREBASE_SA
const API_KEY = "AIzaSyDZsMSi1eFNTZbw3m_BnjzWQYvkJyMt68g"; // Firebase web key (public)
const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "Authorization,Content-Type", "Access-Control-Allow-Methods": "POST,OPTIONS" };
const COL = { d: "deposits", w: "withdrawals" };
let cached = { t: "", exp: 0 };

export default { 
  async fetch(req, env) {
    const url = new URL(req.url);
    const out = (b, s = 200) => new Response(b, { status: s, headers: CORS });
    if (req.method === "OPTIONS") return out(null, 204);
    try {
      if (url.pathname === "/setup" && url.searchParams.get("key") === env.WEBHOOK_SECRET) {
        const r = await tg(env, "setWebhook", { url: url.origin + "/tg", secret_token: env.WEBHOOK_SECRET, allowed_updates: ["callback_query"] });
        await tg(env, "sendMessage", { chat_id: env.CHAT_ID, text: "✅ বট চালু হয়েছে" });
        return out(JSON.stringify(r));
      }
      if (url.pathname === "/notify" && req.method === "POST") return out(await notify(req, env));
      if (url.pathname === "/tg" && req.method === "POST") {
        if (req.headers.get("X-Telegram-Bot-Api-Secret-Token") !== env.WEBHOOK_SECRET) return out("no", 401);
        const u = await req.json();
        if (u.callback_query) await button(u.callback_query, env);
        return out("ok");
      }
      return out("not found", 404);
    } catch (e) { console.error(e.stack || e.message); return out("error", 500); }
  },
};

async function tg(env, method, body) {
  const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const j = await r.json();
  if (!j.ok) console.error(method, j.description);
  return j;
}
const keys = (k, id) => ({ inline_keyboard: [[{ text: k === "d" ? "✅ Approve" : "✅ Paid", callback_data: `a|${k}|${id}` }, { text: "❌ Reject", callback_data: `r|${k}|${id}` }]] });

// ---------- নতুন রিকোয়েস্ট ----------
async function notify(req, env) {
  const idToken = (req.headers.get("Authorization") || "").slice(7);
  const u = await (await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${API_KEY}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ idToken }) })).json();
  const uid = u.users?.[0]?.localId;
  const { kind, id } = await req.json();
  const k = kind === "deposit" ? "d" : "w";
  if (!uid || !/^[A-Za-z0-9]{10,40}$/.test(id || "")) return "denied";
  const d = await transact(env, async (db) => {
    const x = await db.get(`${COL[k]}/${id}`);
    if (!x || x.uid !== uid || x.status !== "pending" || x.tgSent) return { writes: [], result: null };
    return { writes: [db.update(`${COL[k]}/${id}`, { tgSent: true })], result: x };
  });
  if (!d) return "skipped";
  const text = k === "d"
    ? `💰 New Deposit\n👤 ${d.username}\n💳 ${d.method}\n📱 Sender: ${d.sender || "নেই"}\n🧾 Trx: ${d.trxId}\n💵 ${d.amount} TK`
    : `💸 New Withdraw\n👤 ${d.username}\n💳 ${d.method}\n📱 ${d.number}\n💵 ${d.amount} TK\n🏷 Fee: ${d.fee || 0} TK → পাঠাবেন: ${d.amount - (d.fee || 0)} TK`;
  const r = await tg(env, "sendMessage", { chat_id: env.CHAT_ID, text, reply_markup: keys(k, id) });
  if (!r.ok) await transact(env, async (db) => ({ writes: [db.update(`${COL[k]}/${id}`, { tgSent: false })] }));
  return r.ok ? "sent" : "failed";
}

// ---------- বাটন চাপলে ----------
async function button(q, env) {
  const answer = (text) => tg(env, "answerCallbackQuery", { callback_query_id: q.id, text });
  const m = q.message;
  if (!m || String(m.chat.id) !== String(env.CHAT_ID)) return answer("অনুমতি নেই");
  const [act, k, id] = String(q.data).split("|");
  if (!COL[k] || !id) return answer("ভুল বাটন");
  const markup = (reply_markup) => tg(env, "editMessageReplyMarkup", { chat_id: m.chat.id, message_id: m.message_id, reply_markup });
  // ভুল করে চাপ লাগা ঠেকাতে দ্বিতীয়বার নিশ্চিত করতে হয়
  if (act === "a" || act === "r") {
    await markup({ inline_keyboard: [[{ text: act === "a" ? "✔️ হ্যাঁ, অ্যাপ্রুভ" : "✔️ হ্যাঁ, রিজেক্ট", callback_data: `${act.toUpperCase()}|${k}|${id}` }, { text: "↩️ ফিরে যান", callback_data: `b|${k}|${id}` }]] });
    return answer("নিশ্চিত করুন");
  }
  if (act === "b") { await markup(keys(k, id)); return answer(""); }
  if (act !== "A" && act !== "R") return answer("ভুল বাটন");
  let msg;
  try { msg = await decide(env, k, id, act === "A"); }
  catch (e) { console.error(e.message); return answer("সমস্যা হয়েছে, আবার চাপুন"); }
  await tg(env, "editMessageText", { chat_id: m.chat.id, message_id: m.message_id, text: `${m.text}\n\n${msg}` });
  return answer(msg);
}

// সব পরিবর্তন এক ট্রানজ্যাকশনে: হয় সবটা হবে, নয়তো কিছুই না। একই রিকোয়েস্ট দুইবার হবে না।
function decide(env, k, id, ok) {
  return transact(env, async (db) => {
    const path = `${COL[k]}/${id}`, d = await db.get(path);
    if (!d) return { writes: [], result: "⚠️ রিকোয়েস্টটি পাওয়া যায়নি" };
    if (d.status !== "pending") return { writes: [], result: `⚠️ আগেই প্রসেস হয়েছে (${d.status})` };
    if (!(typeof d.amount === "number" && d.amount > 0)) throw new Error("bad amount");
    const writes = [];
    if (k === "w") {
      writes.push(db.update(path, { status: ok ? "paid" : "rejected" }));
      if (!ok) writes.push(db.inc(`users/${d.uid}`, "winBalance", d.amount), db.tx(d.uid, d.amount, "Withdraw rejected — refunded", "admin"));
      return { writes, result: ok ? "✅ PAID" : `❌ REJECTED — ${d.amount} TK ফেরত গেছে` };
    }
    if (!ok) return { writes: [db.update(path, { status: "rejected" })], result: "❌ REJECTED" };
    const s = (await db.get("settings/app")) || {};
    let bonus = 0;
    if (s.bonusEnabled !== false) for (const t of [...(s.bonusTiers || [])].sort((a, b) => a.amt - b.amt)) if (d.amount >= t.amt) bonus = Number(t.bonus) || 0;
    writes.push(db.update(path, { status: "approved", bonus }), db.inc(`users/${d.uid}`, "balance", d.amount + bonus), db.tx(d.uid, d.amount, `Deposit (${d.method})`, "deposit"));
    if (bonus) writes.push(db.tx(d.uid, bonus, "Deposit bonus 🎁", "bonus"));
    return { writes, result: `✅ APPROVED — ${d.amount + bonus} TK যোগ হয়েছে` };
  });
}

// ---------- Firestore REST ----------
const b64 = (x) => btoa(typeof x === "string" ? x : String.fromCharCode(...new Uint8Array(x))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
async function token(sa) {
  const now = Math.floor(Date.now() / 1000);
  if (cached.exp > now + 60) return cached.t;
  const head = b64(JSON.stringify({ alg: "RS256", typ: "JWT" })) + "." + b64(JSON.stringify({ iss: sa.client_email, scope: "https://www.googleapis.com/auth/datastore", aud: "https://oauth2.googleapis.com/token", iat: now, exp: now + 3600 }));
  const der = Uint8Array.from(atob(sa.private_key.replace(/-----[^-]+-----|\s/g, "")), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey("pkcs8", der, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(head));
  const r = await (await fetch("https://oauth2.googleapis.com/token", { method: "POST", body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: head + "." + b64(sig) }) })).json();
  if (!r.access_token) throw new Error("auth failed");
  cached = { t: r.access_token, exp: now + 3600 };
  return r.access_token;
}
const dec = (v) => "integerValue" in v ? Number(v.integerValue) : "mapValue" in v ? obj(v.mapValue.fields) : "arrayValue" in v ? (v.arrayValue.values || []).map(dec) : "nullValue" in v ? null : Object.values(v)[0];
const obj = (f = {}) => Object.fromEntries(Object.entries(f).map(([k, v]) => [k, dec(v)]));
const enc = (v) => typeof v === "boolean" ? { booleanValue: v } : typeof v === "number" ? (Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v }) : { stringValue: String(v) };
const fields = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, enc(v)]));
const now = (fieldPath) => ({ fieldPath, setToServerValue: "REQUEST_TIME" });

async function transact(env, work) {
  const sa = JSON.parse(env.FIREBASE_SA);
  const root = `projects/${sa.project_id}/databases/(default)/documents`;
  const headers = { Authorization: "Bearer " + (await token(sa)), "Content-Type": "application/json" };
  const call = async (op, body) => {
    const r = await fetch(`https://firestore.googleapis.com/v1/${root}:${op}`, { method: "POST", headers, body: JSON.stringify(body) });
    const j = await r.json();
    if (!r.ok) throw Object.assign(new Error(JSON.stringify(j)), { status: r.status });
    return j;
  };
  for (let i = 0; ; i++) {
    const { transaction } = await call("beginTransaction", {});
    const db = {
      get: async (p) => { const r = await call("batchGet", { documents: [`${root}/${p}`], transaction }); return r[0]?.found ? obj(r[0].found.fields) : null; },
      update: (p, o) => ({ update: { name: `${root}/${p}`, fields: fields(o) }, updateMask: { fieldPaths: Object.keys(o) }, currentDocument: { exists: true } }),
      inc: (p, f, n) => ({ transform: { document: `${root}/${p}`, fieldTransforms: [{ fieldPath: f, increment: enc(n) }] }, currentDocument: { exists: true } }),
      tx: (uid, amount, note, type) => ({ update: { name: `${root}/transactions/${crypto.randomUUID().replace(/-/g, "")}`, fields: fields({ uid, type, amount, note }) }, updateTransforms: [now("createdAt")] }),
    };
    try {
      const { writes, result } = await work(db);
      await call("commit", { transaction, writes });
      return result;
    } catch (e) { if (e.status !== 409 || i >= 3) throw e; }
  }
}
