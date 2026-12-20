/* Storage + auth adapter.
   PREVIEW mode (no Firebase config): everything in localStorage on this device,
   Google sign-in is simulated.  LIVE mode: Firebase Auth (Google) + Firestore. */
(function(){
const C = window.KN_CONFIG;
const LIVE = !!(C.firebase && C.firebase.apiKey);
const LS = {
  get(k, d){ try{ const v = localStorage.getItem(k); return v==null? d : JSON.parse(v); }catch(e){ return d; } },
  set(k, v){ try{ localStorage.setItem(k, JSON.stringify(v)); }catch(e){ console.warn("storage full?", e); } }
};

const Store = {
  live: LIVE, user: null, news: [], cfg: {hideDemo:false, rssOn:false, rssFeeds:[]},
  _newsCbs: [], _userCbs: [], _db: null, _auth: null,

  async init(){
    this.cfg = Object.assign(this.cfg, LS.get("kn_cfg", {}));
    if(LIVE){
      // 1) show last-seen stories instantly, 2) fetch fresh list over REST while the Firebase SDK loads
      const fresh = n => n && n.ts && Date.now() - Date.parse(n.ts) < 30*864e5;
      const cache = Date.now() - LS.get("kn_cache_t", 0) < 864e5 ? LS.get("kn_cache", []).filter(fresh) : [];
      setTimeout(() => { if(!this._snapDone && !this._restOk) this._fallback(); }, 6000);
      if(cache.length){ this._liveList = cache; this._emitNews(cache); }
      if(!(cache.length && Date.now() - LS.get("kn_cache_t", 0) < 5*60e3)) this._restFirst();   // fresh cache → skip the extra REST read
      try { await this._initFirebase(); this.countVisit(); return; }
      catch(e){ console.error("Firebase failed, using snapshot", e); this._fallback(); return; }
    }
    this.user = LS.get("kn_user", null);
    this._emitUser();
    this._emitNews(); this._markLoaded();
  },

  loaded: false,
  _saveCache(list){ try{ LS.set("kn_cache", list.slice(0, 120)); LS.set("kn_cache_t", Date.now()); }catch(e){} },
  /* Firebase counts every read: keep only the newest 40 live, load older stories 60 at a time near the end */
  _older: [], _moreBusy: false, _moreDone: false,
  _joined(top){ const seen = new Set(top.map(n=>n.id)); return top.concat(this._older.filter(n=>!seen.has(n.id))); },
  async loadMore(){
    if(!this.live || !this._db || this._moreBusy || this._moreDone) return;
    const all = this._liveList || [], last = all[all.length-1]; if(!last || !last.ts) return;
    this._moreBusy = true;
    try{
      const s = await this._db.collection("knNews").orderBy("ts","desc").startAfter(last.ts).limit(60).get();
      const more = s.docs.map(d=>Object.assign({id:d.id}, d.data()));
      if(more.length < 60) this._moreDone = true;
      this._older = this._older.concat(more); this._liveList = this._joined(this._top || all); this._emitNews(this._liveList);
    }catch(e){ console.warn("more", e); }
    this._moreBusy = false;
  },
  /* backup list (latest.json, written by the bot) when Firestore is slow, over quota or blocked */
  async _fallback(){
    try{
      const j = await fetch((location.hostname==="localhost"?"https://techgaon.in/karmcharinews/latest.json":"./latest.json")+"?t=" + Date.now(), {cache:"no-store"}).then(r => r.ok ? r.json() : null);
      const list = (j && j.news || []).filter(n => Date.now() - Date.parse(n.ts) < 30*864e5);
      if(!list.length || this._snapDone || this._restOk) return;
      this._liveList = list; this._emitNews(list); this._markLoaded();
    }catch(e){}
  },
  _markLoaded(){ if(!this.loaded){ this.loaded = true; document.dispatchEvent(new Event("kn-loaded")); } },
  async _restFirst(){
    try{
      const P = C.firebase.projectId, url = `https://firestore.googleapis.com/v1/projects/${P}/databases/(default)/documents/knNews?pageSize=40&orderBy=ts%20desc&key=${C.firebase.apiKey}`;
      const j = await fetch(url).then(r => r.ok ? r.json() : null); if(!j || this._snapDone) return;
      const val = x => x == null ? null : "stringValue" in x ? x.stringValue : "integerValue" in x ? +x.integerValue : "doubleValue" in x ? x.doubleValue
        : "booleanValue" in x ? x.booleanValue : "timestampValue" in x ? x.timestampValue : "nullValue" in x ? null
        : "mapValue" in x ? Object.fromEntries(Object.entries(x.mapValue.fields || {}).map(([k, v]) => [k, val(v)]))
        : "arrayValue" in x ? (x.arrayValue.values || []).map(val) : null;
      const list = (j.documents || []).map(d => Object.assign({id: d.name.split("/").pop()}, val({mapValue: d})));
      if(this._snapDone) return;
      if(!list.length) return;
      this._restOk = true; this._liveList = list; this._saveCache(list); this._emitNews(list); this._markLoaded();
    }catch(e){}
  },

  /* ---------- news ---------- */
  _localNews(){ return LS.get("kn_news", []); },
  _merge(list){
    // demo cards: hidden by admin switch, or automatically once the live feed has real stories
    const seed = (this.cfg.hideDemo || LIVE) ? [] : (window.KN_SEED||[]);
    const over = LS.get("kn_seed_over", {});          // admin edits/deletes of demo cards (preview)
    const seeds = seed.filter(s=>!(over[s.id]&&over[s.id].deleted)).map(s=> over[s.id]? Object.assign({}, s, over[s.id]) : s);
    const all = list.concat(seeds.filter(s=>!list.find(n=>n.id===s.id)));
    all.sort((a,b)=> (b.pinned?1:0)-(a.pinned?1:0) || KN_time(b)-KN_time(a));
    return all;
  },
  onNews(cb){ this._newsCbs.push(cb); if(this.news.length) cb(this.news); },
  _emitNews(list){
    this.allNews = this._merge(list || (this.live ? this._liveList||[] : this._localNews()));
    this.news = this.allNews.filter(n => !n.hidden);          // admin switched OFF → not shown to readers
    this._newsCbs.forEach(cb=>cb(this.news));
  },
  async saveNews(n){
    n.ts = n.ts || new Date().toISOString();
    if(n.pinned) this.news.filter(x=>x.pinned && x.id!==n.id).forEach(x=>this._setPin(x,false));
    if(n.isDemo && String(n.id).startsWith("d")){ const o = LS.get("kn_seed_over",{}); o[n.id] = n; LS.set("kn_seed_over", o); }
    else if(this.live){ await this._db.collection("knNews").doc(n.id).set(JSON.parse(JSON.stringify(n))); }
    else { const l = this._localNews().filter(x=>x.id!==n.id); l.unshift(n); LS.set("kn_news", l); }
    if(!this.live || n.isDemo) this._emitNews();
  },
  async _setPin(n, v){ const c = Object.assign({}, n, {pinned:v}); await this.saveNews(c); },
  async deleteNews(id){
    const n = this.news.find(x=>x.id===id);
    if(n && n.isDemo){ const o = LS.get("kn_seed_over",{}); o[id] = {deleted:true}; LS.set("kn_seed_over", o); }
    else if(this.live){ await this._db.collection("knNews").doc(id).delete(); }
    else LS.set("kn_news", this._localNews().filter(x=>x.id!==id));
    this._emitNews();
  },
  setCfg(p){ Object.assign(this.cfg, p); LS.set("kn_cfg", this.cfg); this._emitNews(); },

  /* ---------- users ---------- */
  onUser(cb){ this._userCbs.push(cb); cb(this.user); },
  _emitUser(){ this._userCbs.forEach(cb=>cb(this.user)); },
  async signInGoogle(simName, simEmail, selectAccount=false){
    if(this.live){
      const prov = new firebase.auth.GoogleAuthProvider();
      if(selectAccount) prov.setCustomParameters({prompt:"select_account"});
      await this._auth.signInWithPopup(prov);
      return;
    }
    const email = (simEmail||"").trim().toLowerCase();
    this.user = { uid: "sim_" + (email || Date.now()), name: simName || "Reader", email, photo: "", simulated: true };
    LS.set("kn_user", this.user); this._emitUser();
  },
  async signOut(){
    if(this.live) await this._auth.signOut();
    this.user = null; LS.set("kn_user", null); this._emitUser();
  },
  prefs(){
    const base = {bookmarks:[], myFeed:null, newsLang:null, uiLang:null};
    if(!this.user) return Object.assign(base, LS.get("kn_guest", {}));
    return Object.assign(base, LS.get("kn_u_"+this.user.uid, {}));
  },
  async setPrefs(p){
    const cur = Object.assign(this.prefs(), p);
    if(!this.user){ LS.set("kn_guest", cur); return; }
    LS.set("kn_u_"+this.user.uid, cur);
    if(this.live){ try{ await this._db.collection("knUsers").doc(this.user.uid).set(cur, {merge:true}); }catch(e){ console.warn(e); } }
  },

  /* ---------- likes ---------- */
  _likes: {}, _likeAdj: {},
  likes(id){ return Math.max(0, (this._likes[id] || 0) + (this._likeAdj[id] || 0)); },
  like(id, d){
    if(!this.live){ this._likes[id] = (this._likes[id] || 0) + d; return; }
    this._likeAdj[id] = (this._likeAdj[id] || 0) + d;   // show instantly, server value arrives via listener
    const ref = this._db.collection("knLikes").doc(id), inc = firebase.firestore.FieldValue.increment;
    ref.update({c: inc(d)}).catch(() => d > 0 ? ref.set({c: 1}).catch(()=>{}) : 0);
  },

  /* ---------- visitor counter (admin-only view) ---------- */
  countVisit(){
    try{
      if(sessionStorage.getItem("kn_vc") || sessionStorage.getItem("kn_vc_pending") || sessionStorage.getItem("kn_admin") || this.isAdminEmail()) return;
      sessionStorage.setItem("kn_vc_pending", "1");
      const day = KN_istDay(), first = localStorage.getItem("kn_vday") !== day;
      const inc = firebase.firestore.FieldValue.increment, data = {v: inc(1), u: inc(first ? 1 : 0)};
      const col = this._db.collection("knStats"), batch = this._db.batch();
      batch.set(col.doc("d" + day), data, {merge:true}); batch.set(col.doc("total"), data, {merge:true});
      batch.commit().then(()=>{
        sessionStorage.setItem("kn_vc", "1"); sessionStorage.removeItem("kn_vc_pending"); localStorage.setItem("kn_vday", day);
      }).catch(e=>{
        sessionStorage.removeItem("kn_vc_pending"); console.warn("visitor counter write", e);
      });
    }catch(e){ sessionStorage.removeItem("kn_vc_pending"); console.warn("visitor counter write", e); }
  },
  async visitStats(days){
    const col = this._db.collection("knStats"), ids = ["total"];
    for(let i = 0; i < days; i++) ids.push("d" + KN_istDay(-i));
    const snaps = await Promise.all(ids.map(id => col.doc(id).get()));
    return snaps.map((s, i) => ({id: ids[i], v: s.exists ? (s.data().v||0) : 0, u: s.exists ? (s.data().u||0) : 0}));
  },

  /* ---------- Firebase (live) ---------- */
  async _initFirebase(){
    const v = "10.12.2", base = "https://www.gstatic.com/firebasejs/"+v+"/";
    for(const f of ["firebase-app-compat.js","firebase-auth-compat.js","firebase-firestore-compat.js"]) await loadScript(base+f);
    firebase.initializeApp(C.firebase);
    this._auth = firebase.auth(); this._db = firebase.firestore();
    this._db.collection("knConfig").doc("app").onSnapshot(d=>{ if(d.exists){ Object.assign(this.cfg, d.data()); this._emitNews(); } }, ()=>{});
    this._db.collection("knLikes").onSnapshot(s=>{
      s.docChanges().forEach(ch => { this._likes[ch.doc.id] = ch.doc.data().c || 0; delete this._likeAdj[ch.doc.id]; });
      document.querySelectorAll(".card[data-id] .like .lc").forEach(el => { const id = el.closest(".card").dataset.id; const c = this.likes(id); el.textContent = c ? (c >= 1000 ? (c/1000).toFixed(1) + "K" : c) : ""; });
    }, ()=>{});
    this._db.collection("knNews").orderBy("ts","desc").limit(40).onSnapshot(s=>{
      this._snapDone = true;
      this._top = s.docs.map(d=>Object.assign({id:d.id}, d.data()));
      this._liveList = this._joined(this._top); this._saveCache(this._liveList); this._emitNews(this._liveList); this._markLoaded();
    }, e=>console.warn("news read", e));
    await new Promise(res=>{
      this._auth.onAuthStateChanged(async u=>{
        if(u){
          this.user = {uid:u.uid, name:u.displayName||"Reader", email:(u.email||"").toLowerCase(), photo:u.photoURL||""};
          try{ const d = await this._db.collection("knUsers").doc(u.uid).get(); if(d.exists) LS.set("kn_u_"+u.uid, Object.assign(LS.get("kn_u_"+u.uid,{}), d.data())); }catch(e){}
        } else this.user = null;
        this._emitUser(); res();
      });
    });
  },
  async saveCfgLive(p){ if(this.live) await this._db.collection("knConfig").doc("app").set(p, {merge:true}); this.setCfg(p); },
  isAdminEmail(){ return !!(this.user && C.adminEmails.map(e=>e.toLowerCase()).includes(this.user.email)); }
};
function loadScript(src){ return new Promise((res, rej)=>{ const s = document.createElement("script"); s.src = src; s.onload = res; s.onerror = rej; document.head.appendChild(s); }); }
window.KN_LS = LS;
window.Store = Store;
})();
