/* ════════════════════════════════════════════════════════
   GOOGLE DRIVE SYNC — synchronisation automatique, sans serveur
   ────────────────────────────────────────────────────────
   - Connexion : Google Identity Services (modèle "token", 100 % navigateur).
     Le jeton d'accès dure 1 h ; sans serveur, Google ne donne pas de jeton
     longue durée → un clic « Reconnecter » est demandé quand il expire.
   - Stockage : UN fichier JSON dans le dossier caché « appDataFolder » du
     Drive de l'utilisateur (scope drive.appdata). Query ne voit rien d'autre
     du Drive, et l'utilisateur ne peut pas supprimer le fichier par erreur.
   - Détection des changements : persist() est enveloppé (comme la
     collaboration en direct) → toute modification planifie une synchro.
   - Fusion à 3 voies PAR FICHE : base (dernier état synchronisé, gardé en
     IndexedDB) / local / Drive. Une suppression d'un côté n'efface la fiche
     que si l'autre côté ne l'a pas modifiée. Si les deux côtés ont modifié
     la même fiche, la plus récente (updatedAt) gagne.
   - Les données ne passent que par Google Drive : aucun serveur Query.
════════════════════════════════════════════════════════ */
(()=>{
  // ⚠️ À remplir : identifiant client OAuth (Google Cloud Console →
  // Identifiants → ID client OAuth « Application Web »). Il est public.
  const CLIENT_ID='735255808377-7gblpfkohbpjat9f5gjuk5vv1pcs8gaj.apps.googleusercontent.com';

  const SCOPE='https://www.googleapis.com/auth/drive.appdata';
  const FILE_NAME='query-sync.json';
  const ST_KEY='query_gdrive';
  const API='https://www.googleapis.com/drive/v3';
  const UPLOAD='https://www.googleapis.com/upload/drive/v3';
  const DEBOUNCE_MS=3000;
  const POLL_MS=60000;
  // Champs propres à cet appareil, jamais envoyés sur le Drive
  const LOCAL_KEYS=['liveRoom','_livePlaceholder'];

  /* ── i18n ── */
  Object.assign(TR.en,{
    gdTab:"Sync",gdSection:"Google Drive sync",
    gdIntro:"Link your Google account to back up all your profiles automatically to your own Google Drive and keep them in sync across your devices. Query only gets access to a hidden folder reserved for it — never to your other files.",
    gdConnect:"Sign in with Google",gdDisconnect:"Disconnect",gdSyncNow:"Sync now",gdReconnect:"Reconnect",
    gdConnectedAs:e=>`Connected${e?` as ${e}`:''}`,
    gdLast:d=>`Last sync: ${d}`,gdNever:"Not synced yet",
    gdNotConfigured:"Google sync isn't configured on this site yet (missing OAuth client ID).",
    gdStSynced:"Synced",gdStSyncing:"Syncing…",gdStAuth:"Reconnect Google",gdStOffline:"Offline",gdStError:"Sync error",gdStPending:"Changes pending",
    gdConnected:"✅ Google Drive linked — sync is on.",gdDisconnected:"Google Drive unlinked. Your data stays on this device.",
    gdScopeDenied:"❌ Drive access wasn't granted — tick the box on Google's screen to allow it.",
    gdAuthFail:"❌ Google sign-in failed.",gdExpired:"Google session expired — click « Reconnect Google » to resume sync.",
    gdErr:"❌ Google Drive sync failed.",gdPulled:"☁️ Changes received from Google Drive.",
    gdDisconnectConfirm:"Stop syncing with Google Drive? Your data stays on this device and the copy on your Drive is kept.",
    gdHint:"Sync runs while Query is open. Google sessions last one hour: after that, one click on « Reconnect » is enough.",gdPrivacy:"Privacy policy",gdCardTitle:"Back up to Google Drive",gdCardText:"Find your notes on all your devices. Saved automatically to your own Drive.",gdCardPrivacy:"Your Drive, not our servers",gdLater:"Hide",gdCompact:"Connect Google Drive",gdChipAuthSub:"Click to resume",gdMenu:"Google Drive options"
  });
  Object.assign(TR.fr,{
    gdTab:"Synchro",gdSection:"Synchronisation Google Drive",
    gdIntro:"Lie ton compte Google pour sauvegarder automatiquement tous tes profils dans ton propre Google Drive et les garder synchronisés entre tes appareils. Query n'accède qu'à un dossier caché qui lui est réservé — jamais à tes autres fichiers.",
    gdConnect:"Se connecter avec Google",gdDisconnect:"Déconnecter",gdSyncNow:"Synchroniser",gdReconnect:"Reconnecter",
    gdConnectedAs:e=>`Connecté${e?` : ${e}`:''}`,
    gdLast:d=>`Dernière synchro : ${d}`,gdNever:"Pas encore synchronisé",
    gdNotConfigured:"La synchro Google n'est pas encore configurée sur ce site (identifiant client OAuth manquant).",
    gdStSynced:"Synchronisé",gdStSyncing:"Synchro…",gdStAuth:"Reconnecter Google",gdStOffline:"Hors ligne",gdStError:"Erreur de synchro",gdStPending:"Modifs en attente",
    gdConnected:"✅ Google Drive lié — la synchro est active.",gdDisconnected:"Google Drive délié. Tes données restent sur cet appareil.",
    gdScopeDenied:"❌ L'accès au Drive n'a pas été accordé — coche la case sur l'écran de Google.",
    gdAuthFail:"❌ Échec de la connexion Google.",gdExpired:"Session Google expirée — clique sur « Reconnecter Google » pour reprendre la synchro.",
    gdErr:"❌ Échec de la synchro Google Drive.",gdPulled:"☁️ Modifications reçues depuis Google Drive.",
    gdDisconnectConfirm:"Arrêter la synchro avec Google Drive ? Tes données restent sur cet appareil et la copie sur ton Drive est conservée.",
    gdHint:"La synchro fonctionne tant que Query est ouvert. Une session Google dure une heure : ensuite, un clic sur « Reconnecter » suffit.",gdPrivacy:"Politique de confidentialité",gdCardTitle:"Sauvegarde Google Drive",gdCardText:"Retrouve tes notes sur tous tes appareils. Sauvegarde automatique dans ton propre Drive.",gdCardPrivacy:"Ton Drive, pas nos serveurs",gdLater:"Masquer",gdCompact:"Connecter Google Drive",gdChipAuthSub:"Clique pour reprendre",gdMenu:"Options Google Drive"
  });

  /* ── État persisté (localStorage) ── */
  let st={enabled:false,email:'',fileId:null,version:null,tok:null,exp:0,lastSync:0};
  try{Object.assign(st,JSON.parse(localStorage.getItem(ST_KEY)||'{}'));}catch(_){}
  const saveSt=()=>{try{localStorage.setItem(ST_KEY,JSON.stringify(st));}catch(_){}};
  const tokenValid=()=>!!st.tok&&st.exp>Date.now()+60000;

  let status='idle';      // idle | syncing | synced | auth | offline | error | pending
  let running=false,again=false,applying=false,timer=null,pollTimer=null,expiredWarned=false;

  /* ── Base (dernier état synchronisé) dans sa propre base IndexedDB ── */
  let _db=null;
  function openDb(){
    if(_db)return Promise.resolve(_db);
    return new Promise(res=>{
      if(typeof indexedDB==='undefined')return res(null);
      let rq;try{rq=indexedDB.open('query_gdrive',1);}catch(_){return res(null);}
      rq.onupgradeneeded=e=>{const db=e.target.result;if(!db.objectStoreNames.contains('kv'))db.createObjectStore('kv');};
      rq.onsuccess=e=>{_db=e.target.result;res(_db);};
      rq.onerror=()=>res(null);rq.onblocked=()=>res(null);
    });
  }
  async function dbOp(mode,fn){
    const db=await openDb();if(!db)return null;
    return new Promise(res=>{
      try{
        const tx=db.transaction('kv',mode),s=tx.objectStore('kv');
        const rq=fn(s);
        tx.oncomplete=()=>res(rq&&'result' in rq?rq.result:true);
        tx.onerror=tx.onabort=()=>res(null);
      }catch(_){res(null);}
    });
  }
  const getBase=()=>dbOp('readonly',s=>s.get('base'));
  const setBase=v=>dbOp('readwrite',s=>s.put(v,'base'));
  const clearBase=()=>dbOp('readwrite',s=>s.delete('base'));

  /* ── Instantané canonique des données synchronisées ── */
  const clone=o=>JSON.parse(JSON.stringify(o));
  // Comparaison indépendante de l'ordre des clés (le Drive et la fusion ne
  // gardent pas forcément le même ordre que les objets locaux).
  const canon=o=>JSON.stringify(o,(k,v)=>v&&typeof v==='object'&&!Array.isArray(v)
    ?Object.keys(v).sort().reduce((a,key)=>{a[key]=v[key];return a;},{}):v);
  const same=(a,b)=>canon(a)===canon(b);

  /* ── Journal de diagnostic : taper __gdLog() dans la console ── */
  const LOG=[];
  const log=(...a)=>{LOG.push(new Date().toTimeString().slice(0,8)+' '+a.join(' '));if(LOG.length>300)LOG.shift();};
  window.__gdLog=()=>{console.log(LOG.join(String.fromCharCode(10)));return LOG.length+' lignes';};
  // Aucune étape ne doit pouvoir bloquer la synchro indéfiniment.
  const withTimeout=(p,ms,what)=>Promise.race([p,new Promise((_,rej)=>setTimeout(()=>rej(new Error('timeout '+what)),ms))]);
  async function tfetch(url,opts,ms){
    const ctl=new AbortController();const tm=setTimeout(()=>ctl.abort(),ms);
    try{return await fetch(url,{...opts,signal:ctl.signal});}
    catch(e){if(e&&e.name==='AbortError')throw new Error('timeout '+String(url).split('?')[0].slice(-40));throw e;}
    finally{clearTimeout(tm);}
  }
  function snapshotLocal(){
    const out={order:[],profiles:{}};
    Object.entries(profiles).forEach(([pid,p])=>{
      if(!p||p._livePlaceholder)return;
      const o={};
      Object.keys(p).forEach(k=>{if(!LOCAL_KEYS.includes(k))o[k]=p[k];});
      if(!Array.isArray(o.entries))o.entries=[];
      out.order.push(pid);out.profiles[pid]=o;
    });
    return clone(out);
  }
  function normalizeRemote(r){
    if(!r||typeof r!=='object'||!r.profiles||typeof r.profiles!=='object')return null;
    const out={order:[],profiles:{}};
    const ids=Array.isArray(r.order)?r.order.filter(id=>r.profiles[id]):[];
    Object.keys(r.profiles).forEach(id=>{if(!ids.includes(id))ids.push(id);});
    ids.forEach(id=>{
      const p=r.profiles[id];if(!p||typeof p!=='object')return;
      const o={};
      Object.keys(p).forEach(k=>{if(!LOCAL_KEYS.includes(k))o[k]=p[k];});
      o.name=typeof o.name==='string'?o.name:t('defaultProfile');
      o.entries=Array.isArray(o.entries)?o.entries.filter(e=>e&&typeof e==='object'&&typeof e.id==='string'):[];
      out.order.push(id);out.profiles[id]=o;
    });
    return out;
  }

  /* ── Fusion à 3 voies ── */
  const ts=e=>(e&&(e.updatedAt||e.createdAt))||0;
  // Fusionne deux collections indexées par id. b peut être null (pas de base connue).
  function mergeMap(b,l,r,mergeItem){
    const out=new Map();
    const ids=new Set([...l.keys(),...r.keys()]);
    ids.forEach(id=>{
      const inL=l.has(id),inR=r.has(id),bi=b?b.get(id):undefined;
      if(inL&&inR){out.set(id,same(l.get(id),r.get(id))?l.get(id):mergeItem(bi,l.get(id),r.get(id)));}
      else if(inL){if(!(bi!==undefined&&same(bi,l.get(id))))out.set(id,l.get(id));}   // absent du Drive : supprimé là-bas sauf si modifié ici
      else{if(!(bi!==undefined&&same(bi,r.get(id))))out.set(id,r.get(id));}            // absent ici : supprimé ici sauf si modifié sur le Drive
    });
    return out;
  }
  function mergeOrder(bo,lo,ro,keep){
    const start=(bo&&same(bo,lo))?ro:lo, other=start===lo?ro:lo;
    const res=start.filter(id=>keep.has(id));
    other.forEach((id,i)=>{
      if(!keep.has(id)||res.includes(id))return;
      let j=i-1;while(j>=0&&!res.includes(other[j]))j--;
      res.splice(j<0?0:res.indexOf(other[j])+1,0,id);
    });
    keep.forEach(id=>{if(!res.includes(id))res.push(id);});
    return res;
  }
  function mergeEntry(b,l,r){
    if(b){if(same(b,l))return r;if(same(b,r))return l;}
    return ts(r)>ts(l)?r:l;
  }
  function mergeProfile(b,l,r){
    const o={};
    const keys=new Set([...Object.keys(l),...Object.keys(r)]);keys.delete('entries');
    keys.forEach(k=>{
      if(b&&same(b[k],l[k]))o[k]=r[k];else o[k]=k in l?l[k]:r[k];
      if(o[k]===undefined)delete o[k];
    });
    const byId=list=>new Map((list||[]).map(e=>[e.id,e]));
    const be=b?byId(b.entries):null,le=byId(l.entries),re=byId(r.entries);
    const m=mergeMap(be,le,re,mergeEntry);
    const order=mergeOrder(b?(b.entries||[]).map(e=>e.id):null,(l.entries||[]).map(e=>e.id),(r.entries||[]).map(e=>e.id),new Set(m.keys()));
    o.entries=order.map(id=>m.get(id));
    o.entries.sort((x,y)=>(y.isPinned?1:0)-(x.isPinned?1:0)); // invariant de l'app : épinglées en tête (tri stable)
    return o;
  }
  function merge3(base,local,remote){
    const toMap=s=>new Map(s.order.map(id=>[id,s.profiles[id]]));
    const m=mergeMap(base?toMap(base):null,toMap(local),toMap(remote),(b,l,r)=>mergeProfile(b,l,r));
    const order=mergeOrder(base?base.order:null,local.order,remote.order,new Set(m.keys()));
    const out={order,profiles:{}};
    order.forEach(id=>{out.profiles[id]=m.get(id);});
    return out;
  }

  /* ── Application de l'état fusionné à l'app ── */
  function uiBusy(){
    // Une fenêtre d'édition ouverte tient un index de fiche (editIdx) : ne pas
    // réordonner la liste sous ses pieds — on réessaie un peu plus tard.
    return !!document.querySelector('.modal:not(.off):not(.modal-ghost):not(#settingsModal)');
  }
  function applyLocal(snap){
    const next={};
    snap.order.forEach(pid=>{
      const np=clone(snap.profiles[pid]),cur=profiles[pid];
      if(cur)LOCAL_KEYS.forEach(k=>{if(k in cur)np[k]=cur[k];});
      next[pid]=np;
    });
    Object.entries(profiles).forEach(([pid,p])=>{if(p&&p._livePlaceholder&&!next[pid])next[pid]=p;});
    if(!Object.keys(next).length)return false; // ne jamais vider l'app entièrement
    profiles=next;
    if(!profiles[currentPid])currentPid=Object.keys(profiles)[0];
    entries=profiles[currentPid].entries;
    refreshShadow();
    applying=true;
    try{persist();renderSidebar();updateTopbar();render($('search').value);}finally{applying=false;}
    return true;
  }

  /* ── Horodatage des fiches modifiées (pour départager les conflits) ── */
  const efp=e=>{const{updatedAt,updatedBy,...rest}=e;return JSON.stringify(rest);};
  let shadow=new Map();
  function refreshShadow(){
    shadow=new Map();
    Object.values(profiles).forEach(p=>(p&&p.entries||[]).forEach(e=>{if(e&&e.id)shadow.set(e.id,efp(e));}));
  }
  function stampChanged(){
    const now=Date.now(),seen=new Map();
    Object.values(profiles).forEach(p=>(p&&p.entries||[]).forEach(e=>{
      if(!e||!e.id)return;
      const f=efp(e);
      if(shadow.has(e.id)&&shadow.get(e.id)!==f){e.updatedAt=now;}
      else if(!shadow.has(e.id)&&!e.updatedAt){e.updatedAt=e.createdAt||now;}
      seen.set(e.id,f);
    }));
    shadow=seen;
  }

  /* ── Google Identity Services ── */
  let gisPromise=null;
  function loadGis(){
    if(window.google&&google.accounts&&google.accounts.oauth2)return Promise.resolve();
    if(gisPromise)return gisPromise;
    gisPromise=new Promise((res,rej)=>{
      const s=document.createElement('script');
      s.src='https://accounts.google.com/gsi/client';s.async=true;
      s.onload=()=>res();s.onerror=()=>{gisPromise=null;rej(new Error('gis'));};
      document.head.appendChild(s);
    });
    return gisPromise;
  }
  // Doit être appelé depuis un clic (la fenêtre Google est une pop-up).
  async function requestToken(first){
    await loadGis();
    return new Promise((res,rej)=>{
      const tc=google.accounts.oauth2.initTokenClient({
        client_id:CLIENT_ID,scope:SCOPE,
        login_hint:st.email||undefined,
        callback:r=>{
          if(!r||r.error)return rej(new Error(r&&r.error||'auth'));
          if(!google.accounts.oauth2.hasGrantedAllScopes(r,SCOPE))return rej(new Error('scope'));
          st.tok=r.access_token;st.exp=Date.now()+(Number(r.expires_in)||3600)*1000;saveSt();
          expiredWarned=false;res();
        },
        error_callback:e=>rej(new Error(e&&e.type||'popup'))
      });
      tc.requestAccessToken({prompt:first?'consent':''});
    });
  }

  /* ── API Drive ── */
  class NeedAuth extends Error{}
  async function api(url,opts={}){
    if(!tokenValid())throw new NeedAuth();
    const r=await tfetch(url,{...opts,cache:'no-store',headers:{...(opts.headers||{}),Authorization:'Bearer '+st.tok}},opts.body?120000:30000);
    log(opts.method||'GET',url.replace(/^https:\/\/www\.googleapis\.com/,'').split('?')[0],'→',r.status);
    if(r.status===401){st.tok=null;saveSt();throw new NeedAuth();}
    return r;
  }
  async function findFile(){
    const q=encodeURIComponent(`name='${FILE_NAME}' and trashed=false`);
    const r=await api(`${API}/files?spaces=appDataFolder&q=${q}&fields=files(id,version,modifiedTime)&orderBy=modifiedTime desc&pageSize=10`);
    if(!r.ok)throw new Error('list '+r.status);
    const j=await r.json();return (j.files&&j.files[0])||null;
  }
  async function getMeta(id){
    const r=await api(`${API}/files/${id}?fields=id,version`);
    if(r.status===404)return null;
    if(!r.ok)throw new Error('meta '+r.status);
    return r.json();
  }
  async function download(id){
    const r=await api(`${API}/files/${id}?alt=media`);
    if(!r.ok)throw new Error('get '+r.status);
    return r.json();
  }
  // Envoi « resumable » : pas de limite de 5 Mo (images en base64).
  async function upload(snap){
    const body=JSON.stringify({format:'query-gdrive',v:1,savedAt:Date.now(),order:snap.order,profiles:snap.profiles});
    const meta=st.fileId?{}:{name:FILE_NAME,parents:['appDataFolder'],mimeType:'application/json'};
    const url=st.fileId?`${UPLOAD}/files/${st.fileId}?uploadType=resumable&fields=id,version`
                       :`${UPLOAD}/files?uploadType=resumable&fields=id,version`;
    const init=await api(url,{method:st.fileId?'PATCH':'POST',
      headers:{'Content-Type':'application/json; charset=UTF-8','X-Upload-Content-Type':'application/json'},
      body:JSON.stringify(meta)});
    if(init.status===404&&st.fileId){st.fileId=null;return upload(snap);}
    if(!init.ok)throw new Error('init '+init.status);
    const loc=init.headers.get('Location');if(!loc)throw new Error('no location');
    const r=await tfetch(loc,{method:'PUT',cache:'no-store',headers:{'Content-Type':'application/json'},body},120000);
    log('PUT contenu',Math.round(body.length/1024)+' Ko','→',r.status);
    if(!r.ok)throw new Error('put '+r.status);
    return r.json();
  }
  async function fetchEmail(){
    try{
      const r=await api(`${API}/about?fields=user(emailAddress)`);
      if(r.ok){const j=await r.json();st.email=(j.user&&j.user.emailAddress)||'';saveSt();}
    }catch(_){}
  }

  /* ── Synchro ── */
  async function syncNow(opts){
    if(!st.enabled||!CLIENT_ID)return;
    if(running){again=true;return;}
    if(!navigator.onLine){setStatus('offline');return;}
    if(!tokenValid()){setStatus('auth');warnExpired();return;}
    if(uiBusy()){schedule(DEBOUNCE_MS);return;}
    running=true;again=false;
    const t0=Date.now();
    try{
      setStatus('syncing');log('début synchro');
      if(!st.fileId){const f=await findFile();if(f){st.fileId=f.id;st.version=null;}}
      const base=await withTimeout(getBase(),15000,'lecture base');
      let remote=null,remoteVer=null;
      if(st.fileId){
        const m=await getMeta(st.fileId);
        if(!m){st.fileId=null;st.version=null;}
        else{
          remoteVer=m.version;
          log('version Drive',m.version,'connue',st.version);
          if(m.version!==st.version||!base)remote=normalizeRemote(await download(st.fileId));
        }
      }
      if(uiBusy()){running=false;schedule(DEBOUNCE_MS);setStatus('pending');return;}
      const local=snapshotLocal();
      const merged=remote?merge3(base||null,local,remote):local;
      let pulled=false;
      if(!same(merged,local))pulled=applyLocal(merged);
      const remoteNow=remote||(st.fileId?base:null);
      if(!st.fileId||!remoteNow||!same(merged,remoteNow)){
        const f=await upload(merged);
        st.fileId=f.id;st.version=f.version;
      }else st.version=remoteVer;
      await withTimeout(setBase(merged),15000,'écriture base');
      st.lastSync=Date.now();saveSt();
      setStatus('synced');log('fin synchro',(Date.now()-t0)+' ms',pulled?'(reçu)':'');
      if(pulled&&!(opts&&opts.quiet))showToast(t('gdPulled'));
    }catch(e){
      if(e instanceof NeedAuth){setStatus('auth');warnExpired();}
      else{console.warn('[Query gdrive]',e);log('ERREUR',e&&e.message||e);setStatus(navigator.onLine?'error':'offline');}
    }finally{
      running=false;
      if(again)schedule(500);
    }
  }
  function schedule(ms){
    if(timer)clearTimeout(timer);
    timer=setTimeout(()=>{timer=null;syncNow();},ms);
  }
  function warnExpired(){if(!expiredWarned){expiredWarned=true;showToast(t('gdExpired'));}}

  /* ── Accroche sur persist() ── */
  const _basePersist=persist;
  persist=function(){
    if(!applying&&st.enabled)stampChanged();
    const r=_basePersist.apply(this,arguments);
    if(!applying&&st.enabled){
      if(status==='synced'||status==='idle')setStatus('pending');
      schedule(DEBOUNCE_MS);
    }
    return r;
  };

  /* ── Actions utilisateur ── */
  async function connect(){
    if(!CLIENT_ID){showToast(t('gdNotConfigured'),{error:true});return;}
    try{await requestToken(!st.enabled);}
    catch(e){showToast(t(e.message==='scope'?'gdScopeDenied':'gdAuthFail'),{error:true});return;}
    const wasEnabled=st.enabled;
    st.enabled=true;saveSt();
    if(!st.email)await fetchEmail();
    if(!wasEnabled)showToast(t('gdConnected'));
    startPolling();
    await syncNow();
    renderBox();
  }
  async function disconnect(){
    if(!(await openConfirmModal(t('gdDisconnectConfirm'),t('gdDisconnect'),t('gdSection'))))return;
    try{if(st.tok&&window.google&&google.accounts)google.accounts.oauth2.revoke(st.tok,()=>{});}catch(_){}
    st={enabled:false,email:'',fileId:null,version:null,tok:null,exp:0,lastSync:0};saveSt();
    await clearBase();
    stopPolling();setStatus('idle');
    showToast(t('gdDisconnected'));
  }

  const GLOGO='<svg width="16" height="16" viewBox="0 0 48 48" aria-hidden="true"><path fill="#FFC107" d="M43.6 20.5H42V20H24v8h11.3C33.7 32.7 29.2 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 12.9 4 4 12.9 4 24s8.9 20 20 20 20-8.9 20-20c0-1.3-.1-2.4-.4-3.5z"/><path fill="#FF3D00" d="M6.3 14.7l6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z"/><path fill="#4CAF50" d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-5.2 0-9.6-3.3-11.3-7.9l-6.5 5C9.5 39.6 16.2 44 24 44z"/><path fill="#1976D2" d="M43.6 20.5H42V20H24v8h11.3c-.8 2.2-2.2 4.2-4.1 5.6l6.2 5.2C37 39.2 44 34 44 24c0-1.3-.1-2.4-.4-3.5z"/></svg>';

  /* ── Interface : carte Google Drive dans la barre latérale ──
        Non connecté → carte bien visible (masquable : elle devient alors une
        simple ligne « Connecter Google Drive »). Connecté → ligne de compte
        avec l'état de la synchro ; « ⋮ » ouvre le menu du compte. ── */
  const SVG=p=>`<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${p}</svg>`;
  const CLOUD='<path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9z"/>';
  const IC={
    cloud:SVG(CLOUD),
    ok:SVG(CLOUD+'<path d="m9.5 14 2 2 3.5-4"/>'),
    sync:SVG('<path d="M21 12a9 9 0 0 1-15.5 6.2L3 16"/><path d="M3 21v-5h5"/><path d="M3 12a9 9 0 0 1 15.5-6.2L21 8"/><path d="M21 3v5h-5"/>'),
    warn:SVG('<path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/><path d="M12 9v4M12 17h.01"/>'),
    off:SVG('<path d="m2 2 20 20"/><path d="M5.8 5.8A7 7 0 0 0 9 19h8.5a4.5 4.5 0 0 0 1.3-.2"/><path d="M21.5 14.8A4.5 4.5 0 0 0 17.5 10h-1.8A7 7 0 0 0 9.9 5.1"/>'),
    lock:SVG('<rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>'),
    out:SVG('<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><path d="m16 17 5-5-5-5"/><path d="M21 12H9"/>'),
    x:SVG('<path d="M18 6 6 18M6 6l12 12"/>'),
    more:SVG('<circle cx="12" cy="5" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="12" cy="19" r="1"/>')
  };
  const HIDE_KEY='query_gdrive_hide';
  const isHidden=()=>{try{return localStorage.getItem(HIDE_KEY)==='1';}catch(_){return false;}};
  function statusLabel(){
    return t({syncing:'gdStSyncing',synced:'gdStSynced',auth:'gdStAuth',offline:'gdStOffline',error:'gdStError',pending:'gdStPending'}[status]||'gdStSynced');
  }
  function fmtTime(ms){
    try{return new Date(ms).toLocaleString(lang==='fr'?'fr-FR':'en-US',{dateStyle:'short',timeStyle:'short'});}catch(_){return '';}
  }
  function hhmm(ms){
    try{return new Date(ms).toLocaleTimeString(lang==='fr'?'fr-FR':'en-US',{hour:'2-digit',minute:'2-digit'});}catch(_){return '';}
  }
  const needAuth=()=>status==='auth'||!tokenValid();
  let menuOpen=false;
  function setStatus(s){status=s;renderBox();}
  function renderBox(){
    const box=$('gdBox');if(!box)return;
    if(!CLIENT_ID){box.innerHTML='';return;}
    if(!st.enabled){
      menuOpen=false;
      if(isHidden()){
        box.innerHTML=`<button class="sb-btn gd-compact" id="gdConnectBtn">${GLOGO}<span>${esc(t('gdCompact'))}</span></button>`;
      }else{
        box.innerHTML=`<div class="gd-card">
          <button class="gd-card-x" id="gdHideBtn" title="${esc(t('gdLater'))}" aria-label="${esc(t('gdLater'))}">${IC.x}</button>
          <div class="gd-card-head"><span class="gd-card-ic">${IC.cloud}</span><span class="gd-card-title">${esc(t('gdCardTitle'))}</span></div>
          <p class="gd-card-txt">${esc(t('gdCardText'))}</p>
          <button class="gd-google-btn" id="gdConnectBtn">${GLOGO}<span>${esc(t('gdConnect'))}</span></button>
          <a class="gd-card-link" href="privacy.html" target="_blank" rel="noopener">${IC.lock}<span>${esc(t('gdCardPrivacy'))}</span></a>
        </div>`;
        $('gdHideBtn').addEventListener('click',()=>{try{localStorage.setItem(HIDE_KEY,'1');}catch(_){}renderBox();});
      }
      const cb=$('gdConnectBtn');
      cb.addEventListener('click',connect);
      // La librairie Google n'est chargée qu'à l'approche du bouton : rien n'est
      // envoyé à Google pour les utilisateurs qui n'utilisent pas la synchro.
      ['pointerenter','focus','touchstart'].forEach(ev=>cb.addEventListener(ev,()=>loadGis().catch(()=>{}),{once:true,passive:true}));
      return;
    }
    const auth=needAuth();
    const state=auth?'auth':status;
    const icon=auth?IC.warn:({synced:IC.ok,syncing:IC.sync,pending:IC.sync,error:IC.warn,offline:IC.off}[status]||IC.ok);
    const title=auth?t('gdStAuth'):'Google Drive';
    const sub=auth?t('gdChipAuthSub'):(status==='synced'&&st.lastSync?t('gdStSynced')+' · '+hhmm(st.lastSync):statusLabel());
    box.innerHTML=`<div class="gd-acct" data-state="${state}">
      <button class="gd-chip" id="gdChip" title="${esc(st.email||'Google Drive')}">
        <span class="gd-chip-ic">${icon}</span>
        <span class="gd-chip-txt"><span class="gd-chip-title">${esc(title)}</span><span class="gd-chip-sub">${esc(sub)}</span></span>
      </button>
      <button class="gd-more" id="gdMoreBtn" aria-haspopup="menu" aria-expanded="${menuOpen}" title="${esc(t('gdMenu'))}" aria-label="${esc(t('gdMenu'))}">${IC.more}</button>
    </div>
    ${menuOpen?`<div class="gd-menu" role="menu">
      <div class="gd-menu-head"><div class="gd-menu-mail">${esc(st.email||'Google Drive')}</div><div class="gd-menu-sub">${esc(st.lastSync?t('gdLast',fmtTime(st.lastSync)):t('gdNever'))}</div></div>
      <button role="menuitem" class="gd-menu-item" id="gdSyncBtn">${auth?IC.warn:IC.sync}<span>${esc(t(auth?'gdReconnect':'gdSyncNow'))}</span></button>
      <a role="menuitem" class="gd-menu-item" href="privacy.html" target="_blank" rel="noopener">${IC.lock}<span>${esc(t('gdPrivacy'))}</span></a>
      <button role="menuitem" class="gd-menu-item gd-danger" id="gdDisconnectBtn">${IC.out}<span>${esc(t('gdDisconnect'))}</span></button>
    </div>`:''}`;
    // Session expirée : un clic reconnecte directement (le clic autorise la pop-up Google).
    $('gdChip').addEventListener('click',()=>{if(needAuth())connect();else{menuOpen=!menuOpen;renderBox();}});
    $('gdMoreBtn').addEventListener('click',()=>{menuOpen=!menuOpen;renderBox();if(menuOpen){const f=$('gdSyncBtn');if(f)f.focus();}});
    if(menuOpen){
      $('gdSyncBtn').addEventListener('click',()=>{menuOpen=false;if(needAuth())connect();else syncNow();renderBox();});
      $('gdDisconnectBtn').addEventListener('click',()=>{menuOpen=false;renderBox();disconnect();});
    }
  }
  // composedPath() est figé au moment du clic : il reste valable même si le
  // bouton cliqué vient d'être redessiné (et donc détaché du document).
  document.addEventListener('click',e=>{if(menuOpen&&!e.composedPath().some(n=>n.id==='gdBox')){menuOpen=false;renderBox();}});
  document.addEventListener('keydown',e=>{if(menuOpen&&e.key==='Escape'){menuOpen=false;renderBox();const b=$('gdMoreBtn');if(b)b.focus();}});
  const _baseApplyTr=applyTr;
  applyTr=function(){const r=_baseApplyTr.apply(this,arguments);renderBox();return r;};

  /* ── Rafraîchissement : retour sur l'onglet, réseau retrouvé, minuterie ── */
  function startPolling(){
    stopPolling();
    pollTimer=setInterval(()=>{if(document.visibilityState==='visible')syncNow({quiet:true});},POLL_MS);
  }
  function stopPolling(){if(pollTimer){clearInterval(pollTimer);pollTimer=null;}}
  document.addEventListener('visibilitychange',()=>{if(document.visibilityState==='visible'&&st.enabled)syncNow();});
  window.addEventListener('online',()=>{if(st.enabled)syncNow();});
  window.addEventListener('offline',()=>{if(st.enabled)setStatus('offline');});

  /* ── Démarrage, une fois l'app chargée ── */
  function boot(){
    refreshShadow();
    renderBox();
    if(!st.enabled||!CLIENT_ID)return;
    loadGis().catch(()=>{});
    startPolling();
    syncNow({quiet:false});
  }
  document.addEventListener('query-ready',boot,{once:true});
})();
