// YouTube版 試聴室（2026-12-15 ナソ「YouTube用のプレイヤーページほしい。わたし用と違いがわかるように」）
// - ドライブの「音声作品(個人で楽しむ用)\YouTube版\<番号作品名>\mp3\」をそのまま並べる（PC 側に目録は作らない）
// - 台本\ の数＝全部の章の数。mp3 がそろっていれば「完成」、足りなければ「作っている途中 n/m」
// - 書斎（../）とは保存の場所を分けている：localStorage は "yt:" つき、IndexedDB は "shosai-yt"
// - ドライブは読むだけ（drive.readonly）
const $ = id => document.getElementById(id);
const audio = $("audio");
const YT_DIR = "YouTube版";
let token = null, tokenClient = null, works = [], queue = [], cur = -1, objUrl = null;

const store = {
  get(k, d) { try { return JSON.parse(localStorage.getItem("yt:" + k)) ?? d } catch { return d } },
  set(k, v) { try { localStorage.setItem("yt:" + k, JSON.stringify(v)) } catch {} },
};

// ---- IndexedDB（スマホに保存した音声・ジャケット） ----
const db = new Promise((ok, ng) => {
  const r = indexedDB.open("shosai-yt", 1);
  r.onupgradeneeded = () => r.result.createObjectStore("audio");
  r.onsuccess = () => ok(r.result); r.onerror = () => ng(r.error);
});
let saved = new Set();
const savedReady = db.then(d => new Promise(ok => { const q = d.transaction("audio").objectStore("audio").getAllKeys(); q.onsuccess = () => { saved = new Set(q.result); ok(); }; q.onerror = () => ok(); })).catch(() => {});
try { navigator.storage?.persist?.(); } catch {}
async function idb(mode, fn) {
  const d = await db;
  return new Promise((ok, ng) => { const t = d.transaction("audio", mode); const q = fn(t.objectStore("audio")); q.onsuccess = () => ok(q.result); q.onerror = () => ng(q.error); });
}

// ---- ログイン ----
window.gsiReady = () => {
  tokenClient = google.accounts.oauth2.initTokenClient({
    client_id: window.CLIENT_ID,
    scope: "https://www.googleapis.com/auth/drive.readonly",
    callback: r => { if (r.access_token) { token = r.access_token; store.set("token", token); store.set("tokenExp", Date.now() + (r.expires_in - 60) * 1000); $("login").hidden = true; if (!window.loaded) { window.loaded = true; load(); } } },
  });
  const t = store.get("token", null);
  if (t && Date.now() < store.get("tokenExp", 0)) { token = t; window.loaded = true; load(); }
  else if (!store.get("signedIn", false) || !works.length) $("login").hidden = false;
  else { $("msg").innerHTML = '新しい章を見るときは <button id="refresh">ドライブを見る</button>'; $("refresh").onclick = () => { window.loaded = false; tokenClient.requestAccessToken({ prompt: "" }); }; }
};
// ログインの部品が app.js より先に読み終わっていたとき（書斎で読んだ控えがあると起きる）は、ここで呼ぶ
let gsiDone = false;
{ const f = window.gsiReady; window.gsiReady = () => { if (gsiDone || !window.google?.accounts?.oauth2) return; gsiDone = true; f(); }; }
if (window.google?.accounts?.oauth2) window.gsiReady();
else { const w = setInterval(() => { if (window.google?.accounts?.oauth2) { clearInterval(w); window.gsiReady(); } }, 300); setTimeout(() => { clearInterval(w); if (!gsiDone) { $("login").hidden = false; } }, 8000); }
$("signin").onclick = () => { if (!tokenClient) { if (window.google?.accounts?.oauth2) window.gsiReady(); else { alert("ログインの部品がまだ読めていないよ。少し待ってもう一度押してね"); return; } } store.set("signedIn", true); window.loaded = false; tokenClient.requestAccessToken({ prompt: "consent" }); };

async function ensureToken() {
  if (token && Date.now() < store.get("tokenExp", 0)) return;
  if (document.visibilityState === "hidden") throw new Error("通行証切れ");
  await new Promise(ok => { const cb = tokenClient.callback; tokenClient.callback = r => { cb(r); tokenClient.callback = cb; ok(); }; tokenClient.requestAccessToken({ prompt: "" }); });
}
async function drive(path, params = {}, as = "json") {
  await ensureToken();
  const u = new URL("https://www.googleapis.com/drive/v3/" + path);
  Object.entries(params).forEach(([k, v]) => u.searchParams.set(k, v));
  const r = await fetch(u, { headers: { Authorization: "Bearer " + token } });
  if (r.status === 401) { store.set("tokenExp", 0); token = null; }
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
  return (await drive("files", { q, fields: "files(id,name)", pageSize: 5 })).files[0]?.id;
}
const kids = async (parent, extra = "") => (await drive("files", { q: `'${parent}' in parents and trashed=false` + extra, fields: "files(id,name,size,mimeType)", pageSize: 500 })).files;

// 漢数字（一〜九十九）→ 数
function kan(s) {
  const d = { 〇: 0, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
  if (/^\d+$/.test(s)) return +s;
  if (!s.includes("十")) return d[s] ?? 0;
  const [a, b] = s.split("十"); return (a ? d[a] : 1) * 10 + (b ? d[b] : 0);
}
const toKan = n => { const d = "〇一二三四五六七八九"; return n < 10 ? d[n] : (n >= 20 ? d[Math.floor(n / 10)] : "") + "十" + (n % 10 ? d[n % 10] : ""); };
const chapNo = name => { const m = name.match(/第(.+?)章/); return m ? kan(m[1]) : 999; };

// ---- 一覧（ドライブの YouTube版 を直接読む） ----
async function load() {
  $("msg").textContent = "ドライブの YouTube版を見てるよ…";
  try {
    const root = await findRoot();
    if (!root) throw new Error("フォルダが見つからない");
    const yt = await child(root, YT_DIR);
    if (!yt) throw new Error("YouTube版のフォルダが見つからない");
    const dirs = (await kids(yt, " and mimeType='application/vnd.google-apps.folder'")).filter(f => /^\d/.test(f.name));
    const ids = store.get("ids", {});
    const out = await Promise.all(dirs.map(async f => {
      const inside = await kids(f.id, " and mimeType='application/vnd.google-apps.folder'");
      const mp3dir = inside.find(x => x.name === "mp3"), scdir = inside.find(x => x.name === "台本");
      const mp3s = mp3dir ? (await kids(mp3dir.id)).filter(x => /\.mp3$/i.test(x.name)) : [];
      const scripts = scdir ? (await kids(scdir.id)).filter(x => /第.+章.*\.txt$/.test(x.name)) : [];
      const total = new Set(scripts.map(x => chapNo(x.name))).size;
      const tracks = mp3s.map(x => ({ id: x.id, title: x.name.replace(/\.mp3$/i, ""), bytes: +x.size || 0 }))
        .sort((a, b) => chapNo(a.title) - chapNo(b.title));
      // ジャケットは本編（ナソ用）の同じ名前のフォルダから借りる
      let jacketId = ids["j:" + f.name];
      if (jacketId === undefined) {
        const wid = await child(root, f.name);
        jacketId = wid ? (await child(wid, "ジャケット_小.jpg")) || (await child(wid, "ジャケット.png")) || null : null;
        ids["j:" + f.name] = jacketId;
      }
      const n = f.name.match(/^\d+/)[0];
      return { folder: f.name, num: +n, title: f.name.slice(n.length).trim(), tracks, total: Math.max(total, tracks.length), jacketId };
    }));
    store.set("ids", ids);
    works = out.sort((a, b) => b.num - a.num);
    store.set("lib", works);
    try { const sid = await child(root, "シリーズ.json"); if (sid) store.set("series", (await drive("files/" + sid, { alt: "media" })).series || []); } catch {}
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

// ---- 長さ：まずはファイルの大きさから見積もり（96kbps ≒ 1秒12000バイト）、聞いたら本当の長さを覚える ----
const secOf = t => store.get("dur", {})[t.id] || (t.bytes ? t.bytes / 12000 : 0);
const totalSec = w => w.tracks.reduce((a, t) => a + secOf(t), 0);
function hm(s) { const m = Math.round(s / 60); return m >= 60 ? Math.floor(m / 60) + "時間" + (m % 60 ? m % 60 + "分" : "") : m + "分"; }
function fmt(s) { s = Math.floor(s || 0); return Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0"); }
const mb = b => Math.max(1, Math.round(b / 1048576));
const done = w => w.total > 0 && w.tracks.length >= w.total;
const numTitle = w => w.num + " " + w.title;

function progress(w, pos) {
  let heard = 0;
  for (const t of w.tracks) { const p = pos[t.id]; heard += p?.done ? secOf(t) : (p?.t || 0); }
  const tot = totalSec(w); return tot ? Math.min(1, heard / tot) : 0;
}
function nextIndex(w, pos) {
  const i = w.tracks.findIndex(t => pos[t.id]?.t && !pos[t.id]?.done); if (i >= 0) return i;
  const j = w.tracks.findIndex(t => !pos[t.id]?.done); return j >= 0 ? j : 0;
}
function savedCount(w) { const n = w.tracks.filter(t => saved.has(t.id)).length; return { n, all: w.tracks.length > 0 && n === w.tracks.length }; }

function cover(w, cls) {
  const d = document.createElement("div"); d.className = cls;
  d.textContent = w.title.slice(0, 1);
  jacketUrl(w).then(u => { if (u) { d.textContent = ""; d.style.backgroundImage = `url(${u})`; } }).catch(() => {});
  return d;
}
function coverWrap(w, cls) {
  const wrap = document.createElement("div"); wrap.className = "cover-wrap"; wrap.appendChild(cover(w, cls));
  wrap.insertAdjacentHTML("beforeend", `<div class="yt-tag">YouTube</div>`);
  if (!done(w)) { const p = document.createElement("div"); p.className = "wip-tag"; p.textContent = `作成中 ${w.tracks.length}/${w.total}`; wrap.appendChild(p); }
  const sv = savedCount(w);
  if (sv.all) wrap.insertAdjacentHTML("beforeend", `<div class="saved-mark" title="スマホに保存ずみ"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4v9m-4-4 4 4 4-4M6 19h12" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/></svg></div>`);
  else if (sv.n) { const p = document.createElement("div"); p.className = "saved-part"; p.textContent = `${sv.n}/${w.tracks.length}`; wrap.appendChild(p); }
  return wrap;
}

// シリーズ（書斎と同じ シリーズ.json）。いまは見出しでまとめるだけ
function groups(ws) {
  const defs = store.get("series", []), out = [], by = {};
  ws.forEach(w => {
    const d = defs.find(s => (s.match || [s.name]).some(m => w.folder.includes(m)));
    const key = d ? d.name : "";
    if (!by[key]) { by[key] = { name: key, works: [] }; out.push(by[key]); }
    by[key].works.push(w);
  });
  return out;
}

function render() {
  const pos = store.get("pos", {});
  const list = $("list"); list.innerHTML = "";
  if (!works.length) { if (!$("msg").textContent) $("msg").textContent = "まだ一覧がないよ。ログインするとドライブから読むね。"; return; }
  // 続きを聴く
  const last = store.get("last", null);
  const lw = last && works.find(w => w.tracks.some(t => t.id === last.id));
  if (lw) {
    const i = nextIndex(lw, pos), t = lw.tracks[i];
    const c = document.createElement("div"); c.className = "resume";
    c.appendChild(cover(lw, "resume-cover"));
    const tx = document.createElement("div"); tx.className = "resume-text";
    tx.innerHTML = `<small>続きを聴く</small><b></b><span></span>`;
    tx.querySelector("b").textContent = numTitle(lw);
    tx.querySelector("span").textContent = t.title + (pos[t.id]?.t ? "　" + fmt(pos[t.id].t) + "〜" : "");
    c.appendChild(tx);
    const pb = document.createElement("button"); pb.className = "btn-main resume-play"; pb.textContent = "▶";
    pb.onclick = e => { e.stopPropagation(); playWork(lw, i); };
    c.appendChild(pb);
    c.onclick = () => openSheet(lw);
    list.appendChild(c);
  }
  const fin = works.filter(done), wip = works.filter(w => !done(w));
  const h = document.createElement("h2"); h.textContent = `できあがった YouTube版（${fin.length}作）`; list.appendChild(h);
  groups(fin).forEach(g => {
    if (g.name && g.works.length > 1) { const sh = document.createElement("div"); sh.className = "series-head"; sh.textContent = g.name; list.appendChild(sh); }
    list.appendChild(shelf(g.works, pos));
  });
  if (wip.length) {
    const h2 = document.createElement("h2"); h2.textContent = `作っている途中（${wip.length}作）`; list.appendChild(h2);
    list.appendChild(shelf(wip, pos));
  }
  const sw = document.createElement("label"); sw.className = "saver";
  sw.innerHTML = `<input type="checkbox"> 節約モード（保存していない章は、聞く前に確かめる・先取りしない）`;
  const cb = sw.querySelector("input"); cb.checked = saver(); cb.onchange = () => store.set("saver", cb.checked);
  list.appendChild(sw);
  mark();
}
function shelf(ws, pos) {
  const grid = document.createElement("div"); grid.className = "shelf";
  ws.forEach(w => {
    const card = document.createElement("div"); card.className = "card" + (done(w) ? "" : " wip");
    card.appendChild(coverWrap(w, "card-cover"));
    const pr = progress(w, pos);
    card.insertAdjacentHTML("beforeend", `<div class="bar-bg"><div class="bar-fg" style="width:${(pr * 100).toFixed(0)}%"></div></div><div class="card-title"></div><small></small>`);
    card.querySelector(".card-title").textContent = numTitle(w);
    card.querySelector("small").textContent = `全${w.total}章・${hm(totalSec(w))}` + (pr >= 0.99 ? "・聴いた" : "");
    card.onclick = () => openSheet(w);
    grid.appendChild(card);
  });
  return grid;
}

// ---- ボトムシート ----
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
  setTimeout(() => { if (!sheetWork) bg.hidden = sh.hidden = true; }, 260);
}
function closeSheet() { if (!sheetWork) return; if (history.state?.sheet) history.back(); else hideSheet(); }
window.addEventListener("popstate", () => { if (sheetWork && !history.state?.sheet) hideSheet(); });
$("sheetBg").onclick = closeSheet;
function fillSheet(w) {
  const pos = store.get("pos", {});
  const sh = $("sheet"); sh.innerHTML = "";
  const grab = document.createElement("div"); grab.className = "sheet-grab";
  const head = document.createElement("div"); head.className = "sheet-head";
  head.appendChild(coverWrap(w, "detail-cover"));
  const info = document.createElement("div");
  info.innerHTML = `<div class="work-title"></div><small></small><div class="bar-bg"><div class="bar-fg"></div></div>`;
  info.querySelector(".work-title").textContent = numTitle(w);
  const sv = savedCount(w);
  info.querySelector("small").textContent = (done(w) ? `全${w.total}章・${hm(totalSec(w))}` : `作っている途中（${w.tracks.length}/${w.total}章）`) + (sv.all ? "・✓保存ずみ" : sv.n ? `・${sv.n}章保存` : "");
  info.querySelector(".bar-fg").style.width = (progress(w, pos) * 100).toFixed(0) + "%";
  head.appendChild(info); grab.appendChild(head);
  if (w.tracks.length) {
    const i0 = nextIndex(w, pos);
    const pb = document.createElement("button"); pb.className = "btn-main play-work";
    pb.textContent = w.tracks.some(t => pos[t.id]) ? `▶ 続きから（${w.tracks[i0].title}）` : "▶ 最初から聴く";
    pb.onclick = () => { closeSheet(); playWork(w, i0); };
    grab.appendChild(pb);
    if (!sv.all) {
      const rest = w.tracks.filter(t => !saved.has(t.id));
      const sb = document.createElement("button"); sb.className = "save-btn";
      sb.textContent = saving === w.folder ? "保存しているよ…" : `⬇ スマホに保存（${sv.n ? "残り" : "全"}${rest.length}章・約${mb(rest.reduce((a, t) => a + t.bytes, 0))}MB）Wi-Fi のときに`;
      sb.onclick = () => saveWork(w, sb);
      grab.appendChild(sb);
    } else {
      const db_ = document.createElement("button"); db_.className = "del"; db_.textContent = "スマホから消す（ドライブの元は残るよ）";
      db_.onclick = async () => {
        if (!confirm(`「${w.title}」の YouTube版をスマホから消す？ドライブの元は消えないよ。`)) return;
        if (queue[cur] && w.tracks.some(t => t.id === queue[cur].id)) { audio.pause(); audio.removeAttribute("src"); }
        for (const t of w.tracks) { try { await idb("readwrite", s => s.delete(t.id)); } catch {} saved.delete(t.id); }
        render(); fillSheet(w);
      };
      grab.appendChild(db_);
    }
  }
  sh.appendChild(grab);
  let sy = null, dy = 0;
  grab.addEventListener("pointerdown", e => { if (e.target.closest("button")) return; sy = e.clientY; dy = 0; sh.style.transition = "none"; grab.setPointerCapture(e.pointerId); });
  grab.addEventListener("pointermove", e => { if (sy === null) return; dy = Math.max(0, e.clientY - sy); sh.style.transform = `translateY(${dy}px)`; });
  const up = () => { if (sy === null) return; sy = null; sh.style.transition = ""; if (dy > 90) closeSheet(); else sh.style.transform = ""; };
  grab.addEventListener("pointerup", up); grab.addEventListener("pointercancel", up);
  const body = document.createElement("div");
  w.tracks.forEach((t, i) => {
    const tr = document.createElement("div"); tr.className = "track"; tr.dataset.id = t.id;
    const p = pos[t.id], len = fmt(secOf(t));
    tr.innerHTML = `<span></span><small></small>`;
    tr.querySelector("span").textContent = t.title;
    tr.querySelector("small").textContent = (p?.done ? "聴いた・" + len : p?.t ? "続き " + fmt(p.t) + " / " + len : len) + (saved.has(t.id) ? " ✓" : "");
    tr.onclick = () => { closeSheet(); playWork(w, i); };
    body.appendChild(tr);
  });
  // まだ mp3 のない章（作っている途中）
  const have = new Set(w.tracks.map(t => chapNo(t.title)));
  for (let k = 1; k <= w.total; k++) if (!have.has(k)) {
    const tr = document.createElement("div"); tr.className = "track off";
    tr.innerHTML = `<span></span><small>まだ作っている途中</small>`;
    tr.querySelector("span").textContent = `第${toKan(k)}章`;
    body.appendChild(tr);
  }
  sh.appendChild(body);
  mark();
}
function mark() { document.querySelectorAll(".track").forEach(e => e.classList.toggle("now", !!queue[cur] && queue[cur].id === e.dataset.id)); }

// ---- 保存・節約モード ----
const saver = () => store.get("saver", true);
let saving = null;
async function saveWork(w, btn) {
  if (saving) return;
  saving = w.folder;
  const ts = w.tracks.filter(t => !saved.has(t.id));
  let k = 0;
  try {
    for (const t of ts) { btn.textContent = `保存しているよ… ${++k}/${ts.length}`; await blobFor(t, true); }
    try { await jacketUrl(w); } catch {}
    btn.textContent = "✓ 保存できた";
  } catch (e) { alert("保存がとちゅうで止まった：" + e.message + "\nもう一度押すと、続きから保存するよ。"); }
  finally { saving = null; setTimeout(() => { render(); if (sheetWork === w) fillSheet(w); }, 800); }
}
function playWork(w, i) {
  const t = w.tracks[i]; if (!t) return;
  if (saver() && !saved.has(t.id) && !confirm(`この章はまだスマホに保存してないよ。いまの回線で落として聞く？（約${mb(t.bytes)}MB）`)) return;
  queue = w.tracks.map(x => ({ ...x, album: numTitle(w), jacketId: w.jacketId }));
  playAt(i);
}

// ---- 再生 ----
async function blobFor(t, quiet) {
  let b = await idb("readonly", s => s.get(t.id));
  if (!b) {
    if (!quiet) $("msg").textContent = "取ってきてるよ…";
    b = await drive("files/" + t.id, { alt: "media" }, "blob");
    await idb("readwrite", s => s.put(b, t.id)); saved.add(t.id);
    if (!quiet) $("msg").textContent = "";
  }
  return b;
}
let ready = null;   // 次の章を、すぐ鳴らせる形で用意しておく
async function prepareNext() {
  const n = queue[cur + 1];
  if (!n || ready?.id === n.id) return;
  if (saver() && !saved.has(n.id)) return;   // 節約モードなら、保存していない章は先取りしない
  try { const b = await blobFor(n, true); if (queue[cur + 1]?.id === n.id) { if (ready) URL.revokeObjectURL(ready.url); ready = { id: n.id, url: URL.createObjectURL(b) }; } } catch {}
}
async function playAt(i, fresh) {
  if (i < 0 || i >= queue.length) return;
  cur = i; const t = queue[i];
  if (fresh) { const pos = store.get("pos", {}); if (pos[t.id] && !pos[t.id].done) { delete pos[t.id]; store.set("pos", pos); } }
  $("bar").hidden = false; $("nowTitle").textContent = t.album + "　" + t.title;
  try {
    const b = await blobFor(t);
    if (objUrl) URL.revokeObjectURL(objUrl);
    if (ready?.id === t.id) { objUrl = ready.url; ready = null; } else objUrl = URL.createObjectURL(b);
    audio.src = objUrl;
    const p = store.get("pos", {})[t.id];
    audio.currentTime = !fresh && p && !p.done ? Math.max(0, p.t - 3) : 0;
    await audio.play();
    store.set("last", { id: t.id });
    setMedia(t);
    prepareNext();
  } catch (e) { $("msg").textContent = "再生できなかった（" + e.message + "）"; }
  mark();
}
async function setMedia(t) {
  if (!("mediaSession" in navigator)) return;
  let art = [];
  try { const u = await jacketUrl({ jacketId: t.jacketId }); if (u) art = [{ src: u, sizes: "512x512", type: "image/jpeg" }]; } catch {}
  navigator.mediaSession.metadata = new MediaMetadata({ title: t.title, album: t.album, artist: "YouTube版 試聴室", artwork: art });
}
if ("mediaSession" in navigator) {
  const ms = navigator.mediaSession;
  ms.setActionHandler("play", () => audio.play());
  ms.setActionHandler("pause", () => audio.pause());
  ms.setActionHandler("seekbackward", () => audio.currentTime -= 15);
  ms.setActionHandler("seekforward", () => audio.currentTime += 30);
  ms.setActionHandler("previoustrack", () => audio.currentTime > 5 ? audio.currentTime = 0 : playAt(cur - 1, true));
  ms.setActionHandler("nexttrack", () => playAt(cur + 1, true));
  try { ms.setActionHandler("seekto", d => audio.currentTime = d.seekTime); } catch {}
}

$("play").onclick = () => audio.paused ? audio.play() : audio.pause();
$("back").onclick = () => audio.currentTime -= 15;
$("fwd").onclick = () => audio.currentTime += 30;
$("next").onclick = () => playAt(cur + 1, true);
$("seek").oninput = e => audio.duration && (audio.currentTime = audio.duration * e.target.value / 1000);
audio.onplay = audio.onpause = () => $("play").textContent = audio.paused ? "▶" : "❚❚";
audio.onloadedmetadata = () => {   // 本当の長さを覚える
  const t = queue[cur]; if (!t || !isFinite(audio.duration)) return;
  const d = store.get("dur", {}); if (Math.abs((d[t.id] || 0) - audio.duration) > 1) { d[t.id] = Math.round(audio.duration); store.set("dur", d); }
};
let lastSave = 0;
audio.ontimeupdate = () => {
  $("time").textContent = fmt(audio.currentTime) + " / " + fmt(audio.duration);
  if (audio.duration) $("seek").value = audio.currentTime / audio.duration * 1000;
  if (Date.now() - lastSave > 5000 && queue[cur]) {
    lastSave = Date.now(); const pos = store.get("pos", {}); pos[queue[cur].id] = { t: audio.currentTime }; store.set("pos", pos);
    try { navigator.mediaSession.setPositionState({ duration: audio.duration, position: audio.currentTime, playbackRate: 1 }); } catch {}
  }
};
audio.onended = () => {
  const pos = store.get("pos", {}); pos[queue[cur].id] = { t: 0, done: true }; store.set("pos", pos);
  const n = queue[cur + 1];
  if (n && ready?.id === n.id) {   // 用意ができていれば、待たずに次を鳴らす
    if (objUrl) URL.revokeObjectURL(objUrl);
    objUrl = ready.url; ready = null; cur += 1;
    audio.src = objUrl; audio.currentTime = 0;
    audio.play().then(() => { store.set("last", { id: n.id }); setMedia(n); prepareNext(); }).catch(() => {});
    $("nowTitle").textContent = n.album + "　" + n.title;
    render(); return;
  }
  render();
  if (n && saver() && !saved.has(n.id)) { $("msg").textContent = "次の章はまだ保存してないよ。▶ 次へ で聞けるよ"; return; }
  playAt(cur + 1, true);
};

if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});
works = store.get("lib", []); savedReady.then(render);
if (navigator.onLine === false) $("msg").textContent = "オフラインだよ。スマホに保存した作品（✓）は聞けるよ";
