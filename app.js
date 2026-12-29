// ナソの書斎：ドライブの音声作品を聴くプレイヤー
// - ドライブは「読むだけ」の許可（＋このアプリが作った「書斎の頼み」フォルダにだけ書ける）。音声は一度落としたらスマホの中（IndexedDB）にとっておく
// - 続きから再生：曲ごとの位置を5秒おきに覚える
// - ロック画面・通知バーの操作：Media Session
const $ = id => document.getElementById(id);
const audio = $("audio");
let token = null, tokenClient = null, works = [], queue = [], cur = -1, objUrl = null;

const store = {
  get(k, d) { try { return JSON.parse(localStorage.getItem(k)) ?? d } catch { return d } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)) } catch {} },
};

// ---- IndexedDB（音声のとっておき） ----
const db = new Promise((ok, ng) => {
  const r = indexedDB.open("shosai", 1);
  r.onupgradeneeded = () => r.result.createObjectStore("audio");
  r.onsuccess = () => ok(r.result); r.onerror = () => ng(r.error);
});
// 2026-12-13 スマホに保存した章の一覧（IndexedDB の鍵）。棚・章の一覧に「保存ずみ」を出すのに使う
let saved = new Set();
const savedReady = db.then(d => new Promise(ok => { const q = d.transaction("audio").objectStore("audio").getAllKeys(); q.onsuccess = () => { saved = new Set(q.result); ok(); }; q.onerror = () => ok(); })).catch(() => {});
// 保存した音声を、スマホの空き容量が減っても勝手に消されないようにお願いしておく
try { navigator.storage?.persist?.(); } catch {}
async function idb(mode, fn) {
  const d = await db;
  return new Promise((ok, ng) => { const t = d.transaction("audio", mode); const q = fn(t.objectStore("audio")); q.onsuccess = () => ok(q.result); q.onerror = () => ng(q.error); });
}

// ---- ログイン ----
// 2026-12-20 ナソ「ドライブを見るを押すと、書斎じゃなく買い物リストが開く」：
//  ホーム画面のアプリから Google の小窓（ポップアップ）を開くと、ブラウザのいちばん前のタブ（買い物リスト）に飛ばされて戻ってこられないことがある。
//  → config.js の REDIRECT_LOGIN が true なら、小窓を使わず、このページごと Google へ行って戻ってくる（Google Cloud に戻り先の登録が要る）。
//  → 小窓のときも、前のアカウント（login_hint）を伝えて、選ぶ画面を出さず一瞬で閉じるようにした（キャラガチャと同じ）
const SCOPE = "https://www.googleapis.com/auth/drive.readonly https://www.googleapis.com/auth/drive.file";
const BACK = location.origin + location.pathname.replace(/index\.html$/, "");
function gotToken(t, sec) {
  token = t; store.set("token", t); store.set("tokenExp", Date.now() + (sec - 60) * 1000); $("login").hidden = true;
  if (!store.get("email", null)) fetch("https://www.googleapis.com/drive/v3/about?fields=user(emailAddress)", { headers: { Authorization: "Bearer " + t } })
    .then(r => r.json()).then(d => { if (d.user?.emailAddress) store.set("email", d.user.emailAddress); }).catch(() => {});
  if (!window.loaded) { window.loaded = true; load(); }
}
function redirectLogin(consent) {
  const st = Math.random().toString(36).slice(2); sessionStorage.setItem("oauthState", st);
  const q = new URLSearchParams({ client_id: window.CLIENT_ID, redirect_uri: BACK, response_type: "token", scope: SCOPE, include_granted_scopes: "true", state: st, prompt: consent ? "consent" : "" });
  const em = store.get("email", null); if (em) q.set("login_hint", em);
  location.href = "https://accounts.google.com/o/oauth2/v2/auth?" + q;
}
// Google から戻ってきたとき：アドレスの # に鍵が付いている
(function fromGoogle() {
  if (!location.hash.includes("access_token=") && !location.hash.includes("error=")) return;
  const h = new URLSearchParams(location.hash.slice(1));
  history.replaceState(null, "", BACK);
  if (h.get("state") !== sessionStorage.getItem("oauthState")) return;
  sessionStorage.removeItem("oauthState");
  if (h.get("access_token")) { store.set("token", h.get("access_token")); store.set("tokenExp", Date.now() + ((+h.get("expires_in") || 3600) - 60) * 1000); store.set("scope2", true); store.set("signedIn", true); }
})();
function askLogin(consent) {
  window.loaded = false;
  if (window.REDIRECT_LOGIN) return redirectLogin(consent);
  if (!tokenClient) { if (window.google?.accounts?.oauth2) window.gsiReady(); else { alert("ログインの部品がまだ読めていないよ。少し待ってもう一度押してね"); return; } }
  tokenClient.requestAccessToken({ prompt: consent ? "consent" : "" });
}
let started = false;
window.gsiReady = () => {
  const em = store.get("email", null);
  tokenClient = google.accounts.oauth2.initTokenClient({
    client_id: window.CLIENT_ID, scope: SCOPE,
    ...(em ? { login_hint: em, hint: em } : {}),
    callback: r => { if (r.access_token) gotToken(r.access_token, r.expires_in); },
    error_callback: () => { $("msg").innerHTML = 'ログインの窓が閉じちゃった。もう一度 <button id="refresh">ドライブを見る</button>'; $("refresh").onclick = () => askLogin(false); },
  });
  startUp();
};
function startUp() {
  if (started) return; started = true;
  // 開き直したとき：通行証がまだ有効（1時間）なら、そのまま使う。切れていたら、
  // とってある一覧と音声で聴けるようにしておき、ドライブが要るとき（新しい章・更新）だけログインする
  const saved = store.get("token", null);
  // 2026-12-06 書斎から PC に頼む（📌・🗑）ための許可を足した → 一度だけログインし直してもらう
  if (!store.get("scope2", false)) { $("login").hidden = false; $("login").querySelector("p").textContent = "ワサビの部屋のボタン（📌・🗑）を使えるように、一度だけログインし直してね。"; }
  if (saved && Date.now() < store.get("tokenExp", 0) && store.get("scope2", false)) { token = saved; window.loaded = true; load(); }
  else if (!store.get("signedIn", false) || !works.length) $("login").hidden = false;
  else $("msg").innerHTML = '新しい作品を見るときは <button id="refresh">ドライブを見る</button>';
  const rb = $("refresh"); if (rb) rb.onclick = () => askLogin(false);
}
// 2026-12-16 ログインの部品（GSI）が app.js より先に読み終わると gsiReady が呼ばれず、tokenClient が空のまま
// →「スマホに保存」で "Cannot read properties of null (reading 'callback')" で止まっていた。yt と同じく、あとからでも必ず準備する
let gsiDone = false;
{ const f = window.gsiReady; window.gsiReady = () => { if (gsiDone || !window.google?.accounts?.oauth2) return; gsiDone = true; f(); }; }
if (window.google?.accounts?.oauth2) window.gsiReady();
else { const iv = setInterval(() => { if (window.google?.accounts?.oauth2) { clearInterval(iv); window.gsiReady(); } }, 300); setTimeout(() => clearInterval(iv), 20000); }
// ログインの部品が使えるようになるまで少し待つ（通信がゆっくりのとき用）
async function gsiWait(ms = 10000) {
  const end = Date.now() + ms;
  while (!tokenClient && Date.now() < end) { window.gsiReady(); if (tokenClient) break; await new Promise(r => setTimeout(r, 300)); }
  if (!tokenClient) throw new Error("ログインの部品が読めなかったよ（電波が弱いかも）。少し待ってもう一度押してね");
}
$("signin").onclick = async () => {
  if (!window.REDIRECT_LOGIN) { try { await gsiWait(); } catch (e) { alert(e.message); return; } }
  store.set("signedIn", true); store.set("scope2", true); askLogin(true);
};

async function ensureToken() {
  if (token && Date.now() < store.get("tokenExp", 0)) return;
  // 2026-12-05 画面が消えているとログインの窓が出せず、待ちっぱなしで止まっていた → すぐあきらめて記録に残す
  if (document.visibilityState === "hidden") { log("通行証切れ", "画面オフでドライブに行けない"); throw new Error("通行証切れ"); }
  // ページごと Google へ行く方式では、勝手に飛ぶと再生が止まるので、ボタンを出して待つ
  if (window.REDIRECT_LOGIN) { $("msg").innerHTML = 'ドライブの通行証が切れたよ。<button id="refresh">ドライブを見る</button>'; $("refresh").onclick = () => askLogin(false); throw new Error("通行証切れ"); }
  await gsiWait();
  await new Promise((ok, ng) => {
    const cb = tokenClient.callback;
    tokenClient.callback = r => { cb(r); tokenClient.callback = cb; r.access_token ? ok() : ng(new Error("ログインできなかった（" + (r.error || "?") + "）")); };
    tokenClient.requestAccessToken({ prompt: "" });
  });
}

async function drive(path, params = {}, as = "json") {
  await ensureToken();
  const u = new URL("https://www.googleapis.com/drive/v3/" + path);
  Object.entries(params).forEach(([k, v]) => u.searchParams.set(k, v));
  let r = await fetch(u, { headers: { Authorization: "Bearer " + token } });
  if (r.status === 401) { store.set("tokenExp", 0); token = null; await ensureToken(); r = await fetch(u, { headers: { Authorization: "Bearer " + token } }); }
  if (!r.ok) throw new Error("ドライブ " + r.status);
  return as === "json" ? r.json() : r.blob();
}
const esc = s => s.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
// 2026-12-21 ドライブに同じ名前のフォルダが2つできた（PCの「作品番号の整理前の控え」に、音声作品フォルダの写しが入った）。
// 前は名前で最初に見つかったほうを使っていたので、控えのほうを掴むと、作品フォルダが無くて全章「作り直し中」・ジャケットも出なかった。
// → 同じ名前の候補を全部見て、作品フォルダ（数字で始まる名前）がいちばん多いほうを使う。同じならいちばん古いもの
async function findRoot() {
  const r = await drive("files", { q: `name='${esc(window.ROOT_FOLDER)}' and mimeType='application/vnd.google-apps.folder' and trashed=false`, fields: "files(id,createdTime)", pageSize: 20 });
  const cands = (r.files || []).sort((a, b) => (a.createdTime < b.createdTime ? -1 : 1));
  if (cands.length < 2) return cands[0]?.id;
  let best = cands[0].id, bestN = -1;
  for (const c of cands) {
    const k = await drive("files", { q: `'${c.id}' in parents and mimeType='application/vnd.google-apps.folder' and trashed=false`, fields: "files(name)", pageSize: 1000 });
    const n = (k.files || []).filter(f => /^\d/.test(f.name)).length;
    if (n > bestN) { best = c.id; bestN = n; }
  }
  return best;
}
async function child(parent, name) {
  const q = `name='${esc(name)}' and trashed=false` + (parent ? ` and '${parent}' in parents` : "");
  const r = await drive("files", { q, fields: "files(id,name)", pageSize: 5 });
  return r.files[0]?.id;
}

// ---- 一覧 ----
async function load() {
  $("msg").textContent = "ドライブを見てるよ…";
  try {
    const root = await findRoot();
    if (!root) throw new Error("フォルダが見つからない");
    const libId = await child(root, "ライブラリ.json");
    const lib = await drive("files/" + libId, { alt: "media" });
    const ids = store.get("ids", {});
    let hidden = store.get("hidden", []);
    // 2026-12-10 作品フォルダは毎回さがし直す（前は一度覚えた場所を使い回していた）。
    // 古い版を片づけて同じ名前で作り直した作品（12/8 の龍神セイハ 02・03）が、古いフォルダを見に行ったり、
    // 古い版をしまった印のせいで新しい版まで「しまった作品」に隠れたりしていたため。場所が変わっていたら覚えを捨てて、棚に出す
    await Promise.all(lib.works.map(async w => {
      const wid = await child(root, w.folder);
      if (!wid) { w.tracks.forEach(t => t.id = undefined); return; }   // まだドライブに無い（同期の途中など）
      if (ids[w.folder] && ids[w.folder] !== wid) {
        delete ids[w.folder + "/mp3"]; delete ids[w.folder + "/ogg"]; delete ids[w.folder + "/jsmall"]; if (w.jacket) delete ids[w.jacket];
        hidden = hidden.filter(f => f !== w.folder);
      }
      ids[w.folder] = wid;
      const mp3dir = ids[w.folder + "/mp3"] ||= await child(wid, "mp3");
      const r = mp3dir ? await drive("files", { q: `'${mp3dir}' in parents and trashed=false`, fields: "files(id,name)", pageSize: 200 }) : { files: [] };
      const byName = Object.fromEntries(r.files.map(f => [f.name, f.id]));
      w.tracks.forEach(t => t.id = byName[t.file.split("/").pop()]);
      // 2026-12-13 軽い版（ogg＝Opus 48kbps、mp3 の半分以下）があれば、そちらを落とす。続きの位置や保存の鍵は今までどおり mp3 の id
      const oggdir = ids[w.folder + "/ogg"] ||= await child(wid, "ogg");
      if (oggdir) {
        const o = await drive("files", { q: `'${oggdir}' in parents and trashed=false`, fields: "files(id,name)", pageSize: 200 });
        const byStem = Object.fromEntries(o.files.map(f => [f.name.replace(/\.ogg$/, ""), f.id]));
        w.tracks.forEach(t => t.lid = byStem[t.file.split("/").pop().replace(/\.mp3$/, "")]);
      }
      // 2026-12-30 ジャケットの小は毎回さがし直す（絵を差しかえても、前のファイルを覚えたままにならないように）
      const small = ids[w.folder + "/jsmall"] = await child(wid, "ジャケット_小.jpg");
      if (w.jacket) w.jacketId = small || (ids[w.jacket] ||= await child(wid, w.jacket.split("/").pop()));
    }));
    store.set("ids", ids); store.set("hidden", hidden);
    const pos = store.get("pos", {}); if ("undefined" in pos) { delete pos["undefined"]; store.set("pos", pos); }  // 無い章の位置が混ざっていたのを掃除
    // シリーズの目録（2026-12-03〜。無くても動く）
    try { const sid = await child(root, "シリーズ.json"); if (sid) store.set("series", (await drive("files/" + sid, { alt: "media" })).series || []); } catch {}
    works = lib.works; store.set("lib", works);
    $("msg").textContent = "";
  } catch (e) {
    works = store.get("lib", []);
    $("msg").textContent = navigator.onLine === false ? "オフラインだよ。スマホに保存した作品（✓）は聞けるよ" : "ドライブに届かなかったので、前の一覧を出してるよ（" + e.message + "）";
  }
  render();
}

async function jacketUrl(w) {
  if (!w.jacketId) return "";
  let b = await idb("readonly", s => s.get("j:" + w.jacketId));
  if (!b) { b = await drive("files/" + w.jacketId, { alt: "media" }, "blob"); await idb("readwrite", s => s.put(b, "j:" + w.jacketId)); }
  return URL.createObjectURL(b);
}

async function cachedSize(w) {
  let n = 0, bytes = 0;
  for (const t of w.tracks) {
    if (!t.id) continue;
    const b = await idb("readonly", s => s.get(t.id));
    if (b) { n++; bytes += b.size; }
  }
  return { n, bytes };
}

function hm(s) { const m = Math.round(s / 60); return m >= 60 ? Math.floor(m / 60) + "時間" + (m % 60 ? m % 60 + "分" : "") : m + "分"; }
function hms(s) { s = Math.round(s); const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), ss = String(s % 60).padStart(2, "0"); return h ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`; }
function fmt(s) { s = Math.floor(s || 0); return Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0"); }

// ---- 画面：作品の棚（一覧）と、作品の中（章の一覧）の2枚 ----
const totalSec = w => w.tracks.reduce((a, t) => a + (t.sec || 0), 0);
function progress(w, pos) {
  let heard = 0;
  for (const t of w.tracks) { const p = pos[t.id]; heard += p?.done ? (t.sec || 0) : (p?.t || 0); }
  const tot = totalSec(w); return tot ? Math.min(1, heard / tot) : 0;
}
function nextIndex(w, pos) {           // 続きから：聴きかけの章 → まだの章 → 最初
  const i = w.tracks.findIndex(t => t.id && pos[t.id]?.t && !pos[t.id]?.done); if (i >= 0) return i;
  const j = w.tracks.findIndex(t => t.id && !pos[t.id]?.done); if (j >= 0) return j;
  const k = w.tracks.findIndex(t => t.id); return k >= 0 ? k : 0;
}
// 2026-12-04 ナソ「台本と同じ通し番号をタイトルの頭に」→ フォルダ名の頭の数字を見せる（表示だけ。中の名前は変えない）
const numTitle = w => { const n = (w.folder || "").match(/^\d+/); return n ? n[0] + " " + w.title : w.title; };
function cover(w, cls) {
  const d = document.createElement("div"); d.className = cls;
  d.textContent = w.title.slice(0, 1);
  jacketUrl(w).then(u => { if (u) { d.textContent = ""; d.style.backgroundImage = `url(${u})`; } }).catch(() => {});
  return d;
}
function playWork(w, i) {
  const t = w.tracks[i];
  // 2026-12-13 節約モード：保存していない章を鳴らすときは、通信を使うことを先に聞く
  if (saver() && t?.id && !saved.has(t.id) && !confirm(`この章はまだスマホに保存してないよ。いまの回線で落として聞く？（約${mb(trackBytes(t))}MB）\n作品の「⬇ スマホに保存」で先にまとめて落としておくと、途切れずに聞けるよ（モバイルデータでもOK）。`)) return;
  queue = w.tracks.map(x => ({ ...x, album: w.title, jacketId: w.jacketId, folder: w.folder }));
  playAt(i).then(() => { if (!saver()) fetchRest(i); });
}
// ---- スマホに保存・節約モード（2026-12-13 ナソ「作品をDLする形にして、オフラインでも聞けるように」。スマホの通信量を30GB以内に）----
const saver = () => store.get("saver", true);   // 節約モード（はじめは ON）：保存していない章を勝手に先取りしない
const mb = b => Math.max(1, Math.round(b / 1048576));
const trackBytes = t => t.lid && t.sec ? t.sec * 6200 : (t.bytes || (t.sec || 0) * 12000);   // ogg は 48kbps ≒ 1秒6KB
function savedCount(w) { const ts = w.tracks.filter(t => t.id); const n = ts.filter(t => saved.has(t.id)).length; return { n, all: ts.length > 0 && n === ts.length }; }
// 2026-12-13 ナソ「ダウンロードし終わった作品は、ジャケットの隅に印を」：ぜんぶ保存＝右下に緑の丸（↓✓）、とちゅう＝「3/7」の小さな札
function savedMark(el, done, of) {
  const wrap = document.createElement("div"); wrap.className = "cover-wrap"; wrap.appendChild(el);
  if (of > 0 && done >= of) wrap.insertAdjacentHTML("beforeend", `<div class="saved-mark" title="スマホに保存ずみ"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4v9m-4-4 4 4 4-4M6 19h12" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/></svg></div>`);
  else if (done > 0) { const p = document.createElement("div"); p.className = "saved-part"; p.textContent = `${done}/${of}`; wrap.appendChild(p); }
  return wrap;
}
let saving = null;   // いま保存している作品のフォルダ
async function saveWork(w, btn) {
  if (saving) return;
  saving = w.folder;
  // 2026-12-16 通行証が切れていたら、押した直後にログインの窓を出す（あとからだとスマホが窓をふさぐことがある）
  try { if (w.tracks.some(t => t.id && !saved.has(t.id))) await ensureToken(); }
  catch (e) { saving = null; alert("保存を始められなかった：" + e.message); return; }
  try { await navigator.storage?.persist?.(); } catch {}
  const ts = w.tracks.filter(t => t.id && !saved.has(t.id));
  let k = 0;
  try {
    for (const t of ts) { btn.textContent = `保存しているよ… ${++k}/${ts.length}`; await blobFor(t, true); }
    try { await jacketUrl(w); } catch {}
    btn.textContent = "✓ 保存できた";
  } catch (e) { alert("保存がとちゅうで止まった：" + e.message + "\nもう一度押すと、続きから保存するよ。"); }
  finally { saving = null; setTimeout(() => { render(); if (sheetWork === w) fillSheet(w); }, 800); }
}
// 2026-12-05 ログフォンで章の切れ目で止まる対策：画面がついていて通行証があるうちに、その作品の残りの章をぜんぶ取っておく
// （1時間たつと通行証が切れて、画面オフのまま次の章を取りに行けなくなるため）
let fetching = false;
async function fetchRest(i) {
  if (fetching) return; fetching = true;
  try { for (let k = i + 1; k < queue.length; k++) if (queue[k].id) await blobFor(queue[k], true); } catch {} finally { fetching = false; }
}

// シリーズ（2026-12-03〜）：シリーズ.json の match の言葉が作品フォルダ名に入っていたら、ひとまとめにする
function groups(ws) {
  const defs = store.get("series", []), out = [], by = {};
  ws.forEach(w => {
    const d = defs.find(s => (s.match || [s.name]).some(m => w.folder.includes(m)));
    const key = d ? "s:" + d.name : "w:" + w.folder;
    if (!by[key]) { by[key] = { name: d ? d.name : w.title, works: [] }; out.push(by[key]); }
    by[key].works.push(w);
  });
  return out;
}

function render() {
  const h = decodeURIComponent(location.hash.slice(1));
  if (h.startsWith("w=")) { const w = works.find(x => x.folder === h.slice(2)); if (w) { renderWork(w); mark(); return; } }
  if (h.startsWith("s=")) { const g = groups(works).find(x => x.name === h.slice(2) && x.works.length > 1); if (g) { renderSeries(g); mark(); return; } }
  renderShelf();
  mark();
}
window.addEventListener("hashchange", render);

function renderShelf() {
  const pos = store.get("pos", {});
  const list = $("list"); list.innerHTML = "";
  // 続きを聴く（最後に聴いた作品）
  const last = store.get("last", null);
  const lw = last && works.find(w => w.tracks.some(t => t.id === last.id));
  if (lw) {
    const i = nextIndex(lw, pos), t = lw.tracks[i];
    const c = document.createElement("div"); c.className = "resume";
    c.appendChild(cover(lw, "resume-cover"));
    const tx = document.createElement("div"); tx.className = "resume-text";
    tx.innerHTML = `<small>続きを聴く</small><b></b><span></span>`;
    tx.querySelector("b").textContent = numTitle(lw);
    tx.querySelector("span").textContent = t.title.replace("_", " ") + (pos[t.id]?.t ? "　" + fmt(pos[t.id].t) + "〜" : "");
    c.appendChild(tx);
    const pb = document.createElement("button"); pb.className = "btn-main resume-play"; pb.textContent = "▶";
    pb.onclick = e => { e.stopPropagation(); playWork(lw, i); };
    c.appendChild(pb);
    c.onclick = () => openSheet(lw);
    list.appendChild(c);
  }
  // 2026-12-13 新作のカルーセル（ナソ「新作のトップ6〜8作品を上部に」）：番号の大きい順に8作。しまった作品は出さない
  const fresh = works.filter(w => !w.room && !store.get("hidden", []).includes(w.folder) && w.tracks.length)
    .sort((a, b) => (parseInt(b.folder, 10) || 0) - (parseInt(a.folder, 10) || 0)).slice(0, 8);
  if (fresh.length) {
    const ch = document.createElement("h2"); ch.textContent = "新作"; list.appendChild(ch);
    const car = shelfGrid(fresh, pos); car.className = "carousel";
    car.querySelectorAll(".cover-wrap").forEach((cw, k) => { if (k < 3) cw.insertAdjacentHTML("beforeend", `<div class="new-tag">NEW</div>`); });
    list.appendChild(car);
  }
  // しまった作品（2026-11-30〜）：棚から隠して、いちばん下の「しまった作品」にまとめる。消えはしない
  const hidden = store.get("hidden", []);
  // 2026-12-06 ワサビの部屋（🎙で作った章が入る）は、しまえない・シリーズにも入れない・いつも先頭
  const room = works.filter(w => w.room);
  if (room.length) { const rh = document.createElement("h2"); rh.textContent = "ワサビの部屋"; list.appendChild(rh); list.appendChild(shelfGrid(room, pos)); }
  const shown = works.filter(w => !w.room && !hidden.includes(w.folder)), stowed = works.filter(w => !w.room && hidden.includes(w.folder));
  const gs = sortShelf(groups(shown));
  const h = document.createElement("h2"); h.textContent = `作品（${gs.length}シリーズ・${shown.length}作）`; list.appendChild(h);
  const sg = shelfGrid(gs, pos); enableSort(sg); list.appendChild(sg);
  const hint = document.createElement("small"); hint.className = "sort-hint";
  hint.textContent = "長押しでカードが浮いたら、好きな場所へ動かせるよ。";
  if (store.get("order", []).length) {
    const rb = document.createElement("button"); rb.className = "del"; rb.textContent = "並びを新しい順に戻す";
    rb.onclick = () => { if (confirm("自分で決めた並びを消して、新しい作品が上の順に戻す？")) { store.set("order", []); render(); } };
    hint.appendChild(rb);
  }
  list.appendChild(hint);
  list.appendChild(downloadedList());
  if (stowed.length) {
    const d = document.createElement("details"); d.className = "stowed";
    d.innerHTML = `<summary>しまった作品（${stowed.length}）</summary>`;
    d.appendChild(shelfGrid(stowed, pos));
    list.appendChild(d);
  }
  const sw = document.createElement("label"); sw.className = "saver";
  sw.innerHTML = `<input type="checkbox"> 節約モード（保存していない章は、聞く前に確かめる・先取りしない）`;
  const cb = sw.querySelector("input"); cb.checked = saver(); cb.onchange = () => store.set("saver", cb.checked);
  list.appendChild(sw);
  list.appendChild(logView());
}
// シリーズの中：作品をならべる
function renderSeries(g) {
  const pos = store.get("pos", {});
  const list = $("list"); list.innerHTML = "";
  const back = document.createElement("button"); back.className = "back"; back.textContent = "← 作品の棚";
  back.onclick = () => history.length > 1 ? history.back() : (location.hash = "");
  list.appendChild(back);
  const h = document.createElement("h2"); h.className = "series-name"; h.textContent = `${g.name}（${g.works.length}作）`;
  list.appendChild(h);
  list.appendChild(shelfGrid(g.works, pos));
}
function seriesCard(g, pos) {
  const card = document.createElement("div"); card.className = "card series";
  const latest = g.works[g.works.length - 1];
  card.appendChild(savedMark(cover(latest, "card-cover"), g.works.filter(w => savedCount(w).all).length, g.works.length));
  const tot = g.works.reduce((a, w) => a + totalSec(w), 0);
  const pr = tot ? g.works.reduce((a, w) => a + progress(w, pos) * totalSec(w), 0) / tot : 0;
  card.insertAdjacentHTML("beforeend", `<div class="badge">${g.works.length}作</div><div class="bar-bg"><div class="bar-fg" style="width:${(pr * 100).toFixed(0)}%"></div></div><div class="card-title"></div><small></small>`);
  card.querySelector(".card-title").textContent = g.name;
  card.querySelector("small").textContent = `シリーズ・${hm(tot)}`;
  card.onclick = () => { if (Date.now() - justSorted > 500) location.hash = "s=" + encodeURIComponent(g.name); };
  card.dataset.key = keyOf(g);
  return card;
}
// ---- 棚の並べかえ（2026-12-08 ナソ「ホールドするとカードが浮かんで自由な順番に」「最新の作品は上に」）----
// 並びはスマホの中（localStorage の order）に、カードの鍵（s:シリーズ名／w:作品フォルダ）の順で覚える。
// 覚えていないカード（新しい作品・新しくシリーズになったもの）は、いちばん上に新しい順で出す。
const keyOf = it => it.works ? (it.works.length > 1 ? "s:" + it.name : "w:" + it.works[0].folder) : "w:" + it.folder;
const numOf = it => Math.max(...(it.works || [it]).map(w => parseInt(w.folder, 10) || 0));
function sortShelf(items) {
  const order = store.get("order", []);
  const known = items.filter(it => order.includes(keyOf(it))).sort((a, b) => order.indexOf(keyOf(a)) - order.indexOf(keyOf(b)));
  const fresh = items.filter(it => !order.includes(keyOf(it))).sort((a, b) => numOf(b) - numOf(a));
  return [...fresh, ...known];
}
let justSorted = 0;   // 並べかえた直後の「タップ」で作品が開かないように
function enableSort(grid) {
  let timer = null, drag = null, sx = 0, sy = 0;
  const place = t => { drag.style.transform = `translate(${t.pageX - sx}px, ${t.pageY - sy}px) scale(1.06)`; };
  grid.addEventListener("touchstart", e => {
    const card = e.target.closest(".card"); if (!card || e.touches.length > 1) return;
    const t = e.touches[0]; sx = t.pageX; sy = t.pageY;
    clearTimeout(timer);
    timer = setTimeout(() => { drag = card; card.classList.add("lift"); grid.classList.add("sorting"); try { navigator.vibrate(30); } catch {} }, 450);
  }, { passive: true });
  grid.addEventListener("touchmove", e => {
    const t = e.touches[0];
    if (!drag) { if (Math.hypot(t.pageX - sx, t.pageY - sy) > 10) clearTimeout(timer); return; }
    e.preventDefault();
    const over = document.elementFromPoint(t.clientX, t.clientY)?.closest(".card");
    if (over && over !== drag && over.parentNode === grid) {
      const kids = [...grid.children], b = drag.getBoundingClientRect();
      kids.indexOf(drag) < kids.indexOf(over) ? over.after(drag) : over.before(drag);
      const a = drag.getBoundingClientRect(); sx += a.left - b.left; sy += a.top - b.top;
    }
    place(t);
    if (t.clientY < 70) scrollBy(0, -14); else if (t.clientY > innerHeight - 170) scrollBy(0, 14);   // 端に寄せたら棚ごと動かす
  }, { passive: false });
  const end = () => {
    clearTimeout(timer); if (!drag) return;
    drag.classList.remove("lift"); drag.style.transform = ""; grid.classList.remove("sorting"); drag = null;
    const keys = [...grid.children].map(c => c.dataset.key);
    store.set("order", [...keys, ...store.get("order", []).filter(k => !keys.includes(k))]);   // しまった作品の鍵も残しておく
    justSorted = Date.now();
  };
  grid.addEventListener("touchend", end); grid.addEventListener("touchcancel", end);
  grid.addEventListener("contextmenu", e => e.preventDefault());
}
// items：作品の配列、またはシリーズ（groups の結果）の配列
function shelfGrid(items, pos) {
  const grid = document.createElement("div"); grid.className = "shelf";
  items.forEach(it => {
    if (it.works) { if (it.works.length > 1) { grid.appendChild(seriesCard(it, pos)); return; } it = it.works[0]; }
    const w = it;
    const card = document.createElement("div"); card.className = "card";
    const sv = savedCount(w);
    card.appendChild(savedMark(cover(w, "card-cover"), sv.n, w.tracks.filter(t => t.id).length));
    const pr = progress(w, pos);
    card.insertAdjacentHTML("beforeend", `<div class="bar-bg"><div class="bar-fg" style="width:${(pr * 100).toFixed(0)}%"></div></div><div class="card-title"></div><small></small>`);
    card.querySelector(".card-title").textContent = numTitle(w);
    card.querySelector("small").textContent = w.room && !w.tracks.length ? "まだ空っぽ" : `全${w.tracks.length}章・${hm(totalSec(w))}` + (pr >= 0.99 ? "・聴いた" : "") + (sv.all ? "・✓保存" : sv.n ? `・${sv.n}章保存` : "");
    card.onclick = () => { if (Date.now() - justSorted > 500) openSheet(w); };   // 2026-12-13 作品の中へ行かずに、ボトムシートで章を選ぶ
    card.dataset.key = keyOf(w);
    grid.appendChild(card);
  });
  return grid;
}
function setHidden(folder, on) {
  const h = store.get("hidden", []).filter(f => f !== folder);
  if (on) h.push(folder);
  store.set("hidden", h);
}

// ---- ワサビの部屋の章を、PC に頼む（2026-12-06〜）----
// 中身：{ do: "insert"（本編に入れる）か "botsu"（ボツ）, ch: 部屋の章番号 }。PC の _しくみ\shosai_watch.py が見て実行する
const ASK_DIR = "書斎の頼み";
async function askFolder() {
  let id = store.get("askDir", null);
  if (id) return id;
  const q = `name='${ASK_DIR}' and mimeType='application/vnd.google-apps.folder' and 'root' in parents and trashed=false`;
  id = (await drive("files", { q, fields: "files(id)", pageSize: 1 })).files[0]?.id;
  if (!id) {
    const r = await fetch("https://www.googleapis.com/drive/v3/files?fields=id", { method: "POST", headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: JSON.stringify({ name: ASK_DIR, mimeType: "application/vnd.google-apps.folder" }) });
    if (!r.ok) throw new Error("フォルダを作れない " + r.status);
    id = (await r.json()).id;
  }
  store.set("askDir", id); return id;
}
async function askPC(job) {
  await ensureToken();
  const dir = await askFolder();
  const name = `頼み_${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
  const b = "shosai" + Math.random().toString(36).slice(2);
  const body = `--${b}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify({ name, parents: [dir] })}\r\n` +
               `--${b}\r\nContent-Type: application/json\r\n\r\n${JSON.stringify(job)}\r\n--${b}--`;
  const r = await fetch("https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id", { method: "POST",
    headers: { Authorization: "Bearer " + token, "Content-Type": "multipart/related; boundary=" + b }, body });
  if (r.status === 404) store.set("askDir", null);   // フォルダが消されていたら、次は作り直す
  if (r.status === 401 || r.status === 403) { store.set("tokenExp", 0); token = null; store.set("scope2", false); throw new Error("ログインし直してね（" + r.status + "）"); }
  if (!r.ok) throw new Error("ドライブ " + r.status);
}
function roomButtons(t) {
  const asked = store.get("asked", {}), key = String(t.ch);
  const row = document.createElement("div"); row.className = "room-row";
  if (asked[key]) { row.innerHTML = `<small></small>`; row.querySelector("small").textContent = asked[key] === "insert" ? "📌 PC に「本編に入れて」と頼んだよ（入ったら部屋から消える）" : "🗑 PC に「ボツ」と頼んだよ"; return row; }
  const btn = (label, what, ask) => {
    const b = document.createElement("button"); b.className = "room-btn"; b.textContent = label;
    b.onclick = async e => {
      e.stopPropagation();
      if (!confirm(ask)) return;
      b.disabled = true; b.textContent = "頼んでいるところ…";
      try { await askPC({ do: what, ch: t.ch }); const a = store.get("asked", {}); a[key] = what; store.set("asked", a); render(); }
      catch (err) { b.disabled = false; b.textContent = label; alert("頼めなかった：" + err.message); }
    };
    row.appendChild(b);
  };
  if (t.target) btn("📌 本編に入れる", "insert", `聞いて OK だった？\n「${t.target}」のワサビを、この章の音声に入れかえるよう PC に頼むよ。`);
  btn("🗑 ボツ", "botsu", "この章をボツにする？（PC がゴミ箱行きフォルダへ移すよ）");
  return row;
}

function renderWork(w) {
  const pos = store.get("pos", {});
  const list = $("list"); list.innerHTML = "";
  const back = document.createElement("button"); back.className = "back"; back.textContent = "← 作品の棚";
  back.onclick = () => history.length > 1 ? history.back() : (location.hash = "");
  list.appendChild(back);
  const el = document.createElement("div"); el.className = "work";
  const head = document.createElement("div"); head.className = "work-head";
  head.appendChild(cover(w, "detail-cover"));
  const info = document.createElement("div");
  info.innerHTML = `<div class="work-title"></div><small></small><div class="bar-bg"><div class="bar-fg"></div></div>`;
  info.querySelector(".work-title").textContent = numTitle(w);
  info.querySelector("small").textContent = `全${w.tracks.length}章・${hm(totalSec(w))}`;
  info.querySelector(".bar-fg").style.width = (progress(w, pos) * 100).toFixed(0) + "%";
  const i0 = nextIndex(w, pos);
  const pb = document.createElement("button"); pb.className = "btn-main play-work";
  pb.textContent = Object.keys(pos).some(id => w.tracks.some(t => t.id === id)) ? `▶ 続きから（${w.tracks[i0]?.title.split("_")[0]}）` : "▶ 最初から聴く";
  pb.onclick = () => playWork(w, i0);
  if (w.tracks.length) info.appendChild(pb);
  if (w.room) {
    const hint = document.createElement("small"); hint.className = "room-hint";
    hint.textContent = "聞いて OK なら「📌 本編に入れる」、いらないなら「🗑 ボツ」。PC が入れたら（数分）、この章は部屋から消えるよ。";
    info.appendChild(hint);
  }
  // しまう／棚に戻す
  const isHidden = store.get("hidden", []).includes(w.folder);
  const hb = document.createElement("button"); hb.className = "del";
  hb.textContent = isHidden ? "棚に戻す" : "しまう（棚から隠す）";
  hb.onclick = () => { setHidden(w.folder, !isHidden); isHidden ? render() : (location.hash = ""); };
  if (!w.room) info.appendChild(hb);
  head.appendChild(info); el.appendChild(head);
  // 2026-12-13 作品ごと「スマホに保存」→ 通信なしで聞ける
  if (w.tracks.some(t => t.id)) {
    const sv = savedCount(w), rest = w.tracks.filter(t => t.id && !saved.has(t.id));
    const sb = document.createElement("button"); sb.className = sv.all ? "del" : "save-btn";
    sb.textContent = saving === w.folder ? "保存しているよ…" : sv.all ? "✓ スマホに保存ずみ（通信なしで聞けるよ）" : `⬇ スマホに保存（${sv.n ? "残り" : "全"}${rest.length}章・約${mb(rest.reduce((a, t) => a + trackBytes(t), 0))}MB）`;
    if (!sv.all) sb.onclick = () => saveWork(w, sb);
    info.appendChild(sb);
    if (!sv.all) { const sh = document.createElement("small"); sh.className = "room-hint"; sh.textContent = "モバイルデータでもまとめて保存できるよ。"; info.appendChild(sh); }
  }
  // 作品ごとに「スマホから消す」（元はドライブに残る）
  cachedSize(w).then(({ n, bytes }) => {
    if (!n) return;
    const b = document.createElement("button");
    b.className = "del"; b.textContent = `スマホから消す（${n}章・${(bytes / 1048576).toFixed(0)}MB）`;
    b.onclick = async () => {
      if (!confirm(`「${w.title}」をスマホから消す？\n棚には残るよ。ドライブの元のファイルも消えない。`)) return;
      if (queue[cur] && w.tracks.some(t => t.id === queue[cur].id)) { audio.pause(); audio.removeAttribute("src"); }
      for (const t of w.tracks) if (t.id) { await idb("readwrite", s => s.delete(t.id)); saved.delete(t.id); }
      render();   // 2026-12-20 前は棚からもしまっていた（「作品が消えた」と見えるので、やめた）
    };
    info.appendChild(b);
  }).catch(() => {});
  {
    w.tracks.forEach((t, i) => {
      const tr = document.createElement("div"); tr.className = "track"; tr.dataset.id = t.id;
      const p = pos[t.id];
      tr.innerHTML = `<span></span><small></small>`;
      tr.querySelector("span").textContent = t.title.replace("_", " ");
      const len = t.sec ? fmt(t.sec) : "";
      tr.querySelector("small").textContent = (!t.id ? "作り直し中" : p?.done ? "聴いた・" + len : p?.t ? "続き " + fmt(p.t) + " / " + len : len) + (t.id && saved.has(t.id) ? " ✓" : "");
      if (!t.id) tr.style.opacity = "0.45";   // ドライブにまだ無い章（作っている途中など）は押せない
      else tr.onclick = () => playWork(w, i);
      el.appendChild(tr);
      if (w.room && t.ch) el.appendChild(roomButtons(t));
    });
    list.appendChild(el);
  }
}
// ---- ボトムシート（2026-12-13 ナソ「選んだ作品をタップするとボトムシートでトラックを選べるように」）----
// 開くと履歴を1つ積むので、スマホの「戻る」で閉じる。下に引っぱっても、外をタップしても閉じる
let sheetWork = null;
function openSheet(w) {
  const first = !sheetWork;
  sheetWork = w; fillSheet(w);
  const bg = $("sheetBg"), sh = $("sheet");
  bg.hidden = sh.hidden = false; sh.scrollTop = 0;
  requestAnimationFrame(() => requestAnimationFrame(() => { bg.classList.add("open"); sh.classList.add("open"); }));
  if (first) history.pushState({ sheet: 1 }, "");
}
function hideSheet() {
  if (!sheetWork) return;
  sheetWork = null;
  const bg = $("sheetBg"), sh = $("sheet");
  bg.classList.remove("open"); sh.classList.remove("open"); sh.style.transform = "";
  setTimeout(() => { if (!sheetWork) { bg.hidden = sh.hidden = true; } }, 260);
}
function closeSheet() { if (!sheetWork) return; if (history.state?.sheet) history.back(); else hideSheet(); }
window.addEventListener("popstate", () => { if (sheetWork && !history.state?.sheet) hideSheet(); });
$("sheetBg").onclick = closeSheet;
function fillSheet(w) {
  const pos = store.get("pos", {});
  const sh = $("sheet"); sh.innerHTML = "";
  const grab = document.createElement("div"); grab.className = "sheet-grab";
  const head = document.createElement("div"); head.className = "sheet-head";
  const sv = savedCount(w);
  head.appendChild(savedMark(cover(w, "detail-cover"), sv.n, w.tracks.filter(t => t.id).length));
  const info = document.createElement("div");
  info.innerHTML = `<div class="work-title"></div><small></small><div class="bar-bg"><div class="bar-fg"></div></div>`;
  info.querySelector(".work-title").textContent = numTitle(w);
  info.querySelector("small").textContent = `全${w.tracks.length}章・${hm(totalSec(w))}` + (sv.all ? "・✓保存ずみ" : sv.n ? `・${sv.n}章保存` : "");
  info.querySelector(".bar-fg").style.width = (progress(w, pos) * 100).toFixed(0) + "%";
  head.appendChild(info); grab.appendChild(head);
  const i0 = nextIndex(w, pos);
  if (w.tracks.some(t => t.id)) {
    const pb = document.createElement("button"); pb.className = "btn-main play-work";
    pb.textContent = Object.keys(pos).some(id => w.tracks.some(t => t.id === id)) ? `▶ 続きから（${w.tracks[i0]?.title.split("_")[0]}）` : "▶ 最初から聴く";
    pb.onclick = () => { closeSheet(); playWork(w, i0); };
    grab.appendChild(pb);
    if (!sv.all) {
      const rest = w.tracks.filter(t => t.id && !saved.has(t.id));
      const sb = document.createElement("button"); sb.className = "save-btn";
      sb.textContent = saving === w.folder ? "保存しているよ…" : `⬇ スマホに保存（${sv.n ? "残り" : "全"}${rest.length}章・約${mb(rest.reduce((a, t) => a + trackBytes(t), 0))}MB）`;
      sb.onclick = () => saveWork(w, sb);
      grab.appendChild(sb);
    }
  }
  sh.appendChild(grab);
  // 下に引っぱって閉じる
  let sy = null, dy = 0;
  grab.addEventListener("pointerdown", e => { if (e.target.closest("button")) return; sy = e.clientY; dy = 0; sh.style.transition = "none"; grab.setPointerCapture(e.pointerId); });
  grab.addEventListener("pointermove", e => { if (sy === null) return; dy = Math.max(0, e.clientY - sy); sh.style.transform = `translateY(${dy}px)`; });
  const up = () => { if (sy === null) return; sy = null; sh.style.transition = ""; if (dy > 90) closeSheet(); else sh.style.transform = ""; };
  grab.addEventListener("pointerup", up); grab.addEventListener("pointercancel", up);
  // 章の一覧
  const body = document.createElement("div"); body.className = "sheet-body";
  w.tracks.forEach((t, i) => {
    const tr = document.createElement("div"); tr.className = "track"; tr.dataset.id = t.id;
    const p = pos[t.id], len = t.sec ? fmt(t.sec) : "";
    tr.innerHTML = `<span></span><small></small>`;
    tr.querySelector("span").textContent = t.title.replace("_", " ");
    tr.querySelector("small").textContent = (!t.id ? "作り直し中" : p?.done ? "聴いた・" + len : p?.t ? "続き " + fmt(p.t) + " / " + len : len) + (t.id && saved.has(t.id) ? " ✓" : "");
    if (!t.id) tr.style.opacity = "0.45";
    else tr.onclick = () => { closeSheet(); playWork(w, i); };
    body.appendChild(tr);
  });
  const more = document.createElement("button"); more.className = "del sheet-more"; more.textContent = "作品のページを開く（しまう・スマホから消す）";
  more.onclick = () => { hideSheet(); history.replaceState(null, "", "#w=" + encodeURIComponent(w.folder)); render(); };
  body.appendChild(more);
  sh.appendChild(body);
  mark();
}

// ---- スマホに保存した作品：左へスワイプで端末から消す（2026-12-13）----
// 誤操作よけ：すぐには消さず、7秒「取り消す」を出してから消す。ドライブの元は消えない
const pendingDel = new Map();   // folder → { w, timer }
function downloadedList() {
  const wrap = document.createElement("div");
  const ws = works.filter(w => savedCount(w).n > 0 && !pendingDel.has(w.folder));
  if (!ws.length) return wrap;
  const h = document.createElement("h2"); h.textContent = `スマホに保存した作品（${ws.length}作）`; wrap.appendChild(h);
  const box = document.createElement("div"); box.className = "dl-list";
  ws.forEach(w => {
    const sv = savedCount(w), all = w.tracks.filter(t => t.id).length;
    const row = document.createElement("div"); row.className = "dl-row";
    const inner = document.createElement("div"); inner.className = "dl-inner";
    inner.appendChild(cover(w, "card-cover"));
    const tx = document.createElement("div"); tx.innerHTML = `<b></b><small></small>`;
    tx.querySelector("b").textContent = numTitle(w);
    const sm = tx.querySelector("small"); sm.textContent = sv.all ? `全${all}章 保存ずみ` : `${sv.n}/${all}章 保存`;
    cachedSize(w).then(({ bytes }) => sm.textContent += `・${(bytes / 1048576).toFixed(0)}MB`).catch(() => {});
    inner.appendChild(tx); row.appendChild(inner); box.appendChild(row);
    swipeToDelete(row, inner, () => askDelete(w), () => openSheet(w));
  });
  wrap.appendChild(box);
  const hint = document.createElement("small"); hint.className = "sort-hint"; hint.textContent = "左へスワイプすると、スマホから消せるよ（7秒以内なら取り消せる。ドライブの元は消えない）。";
  wrap.appendChild(hint);
  return wrap;
}
function swipeToDelete(row, inner, onDelete, onTap) {
  let id = null, sx = 0, sy = 0, dx = 0, mode = null;
  const limit = () => row.offsetWidth * 0.4;
  inner.addEventListener("pointerdown", e => { if (e.button > 0) return; id = e.pointerId; sx = e.clientX; sy = e.clientY; dx = 0; mode = null; inner.style.transition = "none"; });
  inner.addEventListener("pointermove", e => {
    if (e.pointerId !== id) return;
    const x = e.clientX - sx, y = e.clientY - sy;
    if (!mode) {
      if (Math.abs(x) > 10 && Math.abs(x) > Math.abs(y) * 1.3) { mode = "h"; try { inner.setPointerCapture(id); } catch {} }
      else if (Math.abs(y) > 10) { mode = "v"; return; } else return;
    }
    if (mode !== "h") return;
    dx = Math.min(0, x); inner.style.transform = `translateX(${dx}px)`;
    row.classList.toggle("armed", -dx > limit());
  });
  const end = e => {
    if (e.pointerId !== id) return; id = null; inner.style.transition = "";
    if (mode === "h" && -dx > limit()) { inner.style.transform = "translateX(-110%)"; try { navigator.vibrate(20); } catch {} setTimeout(onDelete, 180); }
    else { inner.style.transform = ""; row.classList.remove("armed"); if (!mode && e.type === "pointerup") onTap(); }
    mode = null;
  };
  inner.addEventListener("pointerup", end); inner.addEventListener("pointercancel", end);
}
function askDelete(w) {
  [...pendingDel.keys()].forEach(commitDelete);   // 前の取り消し待ちは、ここで消してしまう
  pendingDel.set(w.folder, { w, timer: setTimeout(() => commitDelete(w.folder), 7000) });
  render();
  const t = $("toast"); t.querySelector("span").textContent = `「${w.title}」をスマホから消すよ`; t.hidden = false;
  t.querySelector("button").onclick = () => { const p = pendingDel.get(w.folder); if (p) { clearTimeout(p.timer); pendingDel.delete(w.folder); } t.hidden = true; render(); };
}
async function commitDelete(folder) {
  const p = pendingDel.get(folder); if (!p) return;
  clearTimeout(p.timer); pendingDel.delete(folder);
  if (!pendingDel.size) $("toast").hidden = true;
  const w = p.w;
  if (queue[cur] && w.tracks.some(t => t.id === queue[cur].id)) { userPaused = true; audio.pause(); audio.removeAttribute("src"); }
  if (ready && w.tracks.some(t => t.id === ready.id)) { URL.revokeObjectURL(ready.url); ready = null; }
  for (const t of w.tracks) if (t.id && saved.has(t.id)) { try { await idb("readwrite", s => s.delete(t.id)); } catch {} saved.delete(t.id); }
  render(); if (sheetWork === w) fillSheet(w);
}
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") [...pendingDel.keys()].forEach(commitDelete); });

function mark() { document.querySelectorAll(".track").forEach(e => e.classList.toggle("now", queue[cur]?.id === e.dataset.id)); }

// ---- 再生 ----
async function blobFor(t, quiet) {
  let b = await idb("readonly", s => s.get(t.id));
  if (!b) {
    if (!quiet) $("msg").textContent = "取ってきてるよ…";
    b = await drive("files/" + (t.lid || t.id), { alt: "media" }, "blob");
    if (t.lid && !/ogg|opus/.test(b.type)) b = new Blob([b], { type: "audio/ogg" });
    await idb("readwrite", s => s.put(b, t.id)); saved.add(t.id);
    if (!quiet) $("msg").textContent = "";
  }
  return b;
}
// 2026-12-05 次の章を「すぐ鳴らせる形」で用意しておく。章が終わった瞬間に待ち時間なしで次を鳴らす
// （待っている間に音が途切れると、スマホがページを眠らせて次が始まらないため）
let ready = null;   // { id, url }
async function prepareNext() {
  const n = queue[cur + 1];
  if (!n || !n.id || ready?.id === n.id) return;
  try { const b = await blobFor(n, true); if (queue[cur + 1]?.id === n.id) { if (ready) URL.revokeObjectURL(ready.url); ready = { id: n.id, url: URL.createObjectURL(b) }; } } catch {}
}
// fresh：頭から再生（自動で次へ・次へ・前へのとき。2026-12-03〜 確認で聴き直したあと、次の章が前の途中から始まらないように）
async function playAt(i, fresh) {
  if (i < 0 || i >= queue.length) return;
  cur = i; const t = queue[i];
  if (fresh && t.id) { const pos = store.get("pos", {}); if (pos[t.id] && !pos[t.id].done) { delete pos[t.id]; store.set("pos", pos); } }
  if (!t.id) { $("msg").textContent = "この章はまだドライブに無いよ（作っている途中かも）"; return; }
  $("bar").hidden = false; $("nowTitle").textContent = t.album + "　" + t.title.replace("_", " ");
  try {
    const b = await blobFor(t);
    switching = true; userPaused = true;   // 章を入れかえるときの pause・emptied は「勝手に止まった」にしない
    if (objUrl) URL.revokeObjectURL(objUrl);
    if (ready?.id === t.id) { objUrl = ready.url; ready = null; } else objUrl = URL.createObjectURL(b);
    audio.src = objUrl;
    setTimeout(() => switching = false, 1000);
    const p = store.get("pos", {})[t.id];
    audio.currentTime = !fresh && p && !p.done ? Math.max(0, p.t - 3) : 0;
    userPaused = false;
    await audio.play();
    store.set("last", { id: t.id });
    setMedia(t);
    prepareNext();   // 次の章を先に取って、すぐ鳴らせる形にしておく
  } catch (e) { $("msg").textContent = "再生できなかった（" + e.message + "）"; }
  mark();
}
async function setMedia(t) {
  if (!("mediaSession" in navigator)) return;
  let art = [];
  try { const u = await jacketUrl({ jacketId: t.jacketId }); if (u) art = [{ src: u, sizes: "512x512", type: "image/png" }]; } catch {}
  navigator.mediaSession.metadata = new MediaMetadata({ title: t.title.replace("_", " "), album: t.album, artist: "ナソの書斎", artwork: art });
}
if ("mediaSession" in navigator) {
  const ms = navigator.mediaSession;
  ms.setActionHandler("play", () => { userPaused = false; audio.play(); });
  ms.setActionHandler("pause", () => { userPaused = true; audio.pause(); });
  ms.setActionHandler("seekbackward", () => audio.currentTime -= 15);
  ms.setActionHandler("seekforward", () => audio.currentTime += 30);
  ms.setActionHandler("previoustrack", () => audio.currentTime > 5 ? audio.currentTime = 0 : playAt(cur - 1, true));
  ms.setActionHandler("nexttrack", () => playAt(cur + 1, true));
  try { ms.setActionHandler("seekto", d => audio.currentTime = d.seekTime); } catch {}
}

// ---- 止まった記録（2026-12-03〜）：画面を消したあと勝手に止まる原因をつかむため ----
// userPaused：ナソが自分で止めたとき true。false のまま pause が来たら「勝手に止まった」
let userPaused = false, switching = false;
const LOGMAX = 150;
function log(ev, extra) {
  const l = store.get("log", []);
  const t = queue[cur];
  l.push({ at: Date.now(), ev, tr: t ? t.album + " " + t.title.split("_")[0] : "", pos: Math.round(audio.currentTime || 0), vis: document.visibilityState[0], x: extra || "" });
  store.set("log", l.slice(-LOGMAX));
}
["pause", "stalled", "waiting", "emptied", "abort"].forEach(e => audio.addEventListener(e, () => {
  if (e === "pause" && audio.ended) return;                    // 章の終わりの pause は数えない
  if ((e === "emptied" || e === "abort") && switching) return; // 章の切りかえのときの合図も数えない
  log(e === "pause" ? (userPaused ? "止めた" : "勝手に止まった") : e);
}));
audio.addEventListener("play", () => log("再生"));
audio.addEventListener("error", () => {
  const c = audio.error?.code; log("エラー", "code " + c);
  // 読みこみの失敗なら、同じ章を今の場所から読みなおす（1回だけ）
  if (queue[cur] && !audio.dataset.retried) { audio.dataset.retried = "1"; const at = audio.currentTime; playAt(cur).then(() => { audio.currentTime = at; }); }
});
document.addEventListener("visibilitychange", () => {
  log(document.visibilityState === "hidden" ? "画面を消した" : "画面をつけた");
  if (document.visibilityState === "visible" && queue[cur] && audio.paused && !userPaused && !audio.ended) $("msg").textContent = `画面が消えている間に ${fmt(audio.currentTime)} で止まってた。▶ で続きから聴けるよ`;
});
document.addEventListener("freeze", () => log("凍結"));
document.addEventListener("resume", () => log("凍結とけた"));
window.addEventListener("pagehide", () => log("ページを閉じた"));
// 起動したとき：前回、再生中のまま記録が途切れていたら、スマホにアプリごと止められた
{
  const l = store.get("log", []), last = l[l.length - 1], beat = store.get("beat", null);
  if (beat && last && !["止めた", "勝手に止まった", "ページを閉じた", "エラー"].includes(last.ev)) {
    l.push({ at: Date.now(), ev: "前回は再生中のまま途切れた", tr: beat.tr, pos: beat.pos, vis: "", x: "最後の合図 " + new Date(beat.at).toLocaleTimeString("ja-JP") });
  }
  l.push({ at: Date.now(), ev: "アプリを開いた", tr: "", pos: 0, vis: document.visibilityState[0], x: "" });
  store.set("log", l.slice(-LOGMAX)); store.set("beat", null);
}
function logView() {
  const d = document.createElement("details"); d.className = "stowed";
  const l = store.get("log", []);
  d.innerHTML = `<summary>止まった記録（${l.filter(x => /勝手|途切れ|エラー|stalled|凍結/.test(x.ev)).length}件のあやしい動き）</summary><div class="log"></div><button class="del" id="logclear">記録を消す</button>`;
  d.querySelector(".log").textContent = l.slice().reverse().map(x =>
    `${new Date(x.at).toLocaleString("ja-JP", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit" })} ${x.ev}${x.tr ? " ｜" + x.tr + " " + fmt(x.pos) : ""}${x.vis === "h" ? " （画面オフ）" : ""}${x.x ? " ｜" + x.x : ""}`).join("\n");
  d.querySelector("#logclear").onclick = () => { store.set("log", []); render(); };
  return d;
}

$("play").onclick = () => { if (audio.paused) { userPaused = false; audio.play(); } else { userPaused = true; audio.pause(); } };
$("back").onclick = () => audio.currentTime -= 15;
$("fwd").onclick = () => audio.currentTime += 30;
$("next").onclick = () => playAt(cur + 1, true);
$("seek").oninput = e => audio.duration && (audio.currentTime = audio.duration * e.target.value / 1000);
audio.onplay = audio.onpause = () => $("play").textContent = audio.paused ? "▶" : "❚❚";
let lastSave = 0;
audio.ontimeupdate = () => {
  $("time").textContent = fmt(audio.currentTime) + " / " + fmt(audio.duration);
  if (audio.duration) $("seek").value = audio.currentTime / audio.duration * 1000;
  if (Date.now() - lastSave > 5000 && queue[cur]) {
    lastSave = Date.now(); const pos = store.get("pos", {}); pos[queue[cur].id] = { t: audio.currentTime }; store.set("pos", pos);
    if (!audio.paused) store.set("beat", { at: Date.now(), tr: queue[cur].album + " " + queue[cur].title.split("_")[0], pos: Math.round(audio.currentTime) });
    delete audio.dataset.retried;
    try { navigator.mediaSession.setPositionState({ duration: audio.duration, position: audio.currentTime, playbackRate: 1 }); } catch {}
  }
};
audio.onended = () => {
  log("章の終わり");
  const pos = store.get("pos", {}); pos[queue[cur].id] = { t: 0, done: true };
  const n = queue[cur + 1];
  // 2026-12-05 用意ができていれば、待たずにその場で次を鳴らす（記録・画面の書きかえは鳴らしたあと）
  if (n && ready?.id === n.id) {
    switching = true; userPaused = false;
    if (objUrl) URL.revokeObjectURL(objUrl);
    objUrl = ready.url; ready = null; cur += 1;
    delete pos[n.id];
    audio.src = objUrl; audio.currentTime = 0;
    audio.play().then(() => { store.set("last", { id: n.id }); setMedia(n); prepareNext(); }).catch(e => log("次の章を鳴らせなかった", e.name));
    setTimeout(() => switching = false, 1000);
    store.set("pos", pos);
    $("nowTitle").textContent = n.album + "　" + n.title.replace("_", " ");
    render();
    return;
  }
  store.set("pos", pos); render(); playAt(cur + 1, true);
};

if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});
works = store.get("lib", []); savedReady.then(render);
if (window.google?.accounts?.oauth2 && !tokenClient) window.gsiReady();
else if (window.REDIRECT_LOGIN) setTimeout(startUp, 0);
if (navigator.onLine === false) $("msg").textContent = "オフラインだよ。スマホに保存した作品（✓）は聞けるよ";
