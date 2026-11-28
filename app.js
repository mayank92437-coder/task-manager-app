(function () {
  'use strict';

  var CFG_KEY = 'mt-cfg-v2', CACHE_KEY = 'mt-cache-v2', Q_KEY = 'mt-queue-v2';
  var MAX_FILES = 5, MAX_BYTES = 10 * 1024 * 1024;
  var DEFAULT_CATS = ['Study', 'Assignment', 'Project', 'Personal'];
  var TICK = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.5 8.5l3 3 6-7"/></svg>';

  /* ---------- storage (cache only; real data lives in Google Sheet) ---------- */
  function load(k, d) { try { var r = localStorage.getItem(k); return r ? JSON.parse(r) : d; } catch (e) { return d; } }
  function save(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} }

  var cfg = load(CFG_KEY, null);
  var tasks = (load(CACHE_KEY, []) || []).map(norm);
  var queue = load(Q_KEY, []) || [];
  var loaded = tasks.length > 0;
  var syncing = false, statusKind = 'idle', statusMsg = '';
  var filter = 'all', catFilter = '', confirmId = null, saving = false;
  var picked = [];            // new files chosen in form: {blob,name,size,type,url}
  var removeIds = {};         // existing file ids to remove (edit mode)
  var editId = null, toastTimer = null, deferredInstall = null;

  function $(id) { return document.getElementById(id); }
  function h(tag, props, kids) {
    var e = document.createElement(tag);
    if (props) for (var k in props) {
      if (k === 'class') e.className = props[k];
      else if (k === 'text') e.textContent = props[k];
      else if (k === 'html') e.innerHTML = props[k];
      else if (k === 'hue') e.style.setProperty('--h', props[k]);
      else if (k.slice(0, 2) === 'on') e.addEventListener(k.slice(2), props[k]);
      else e.setAttribute(k, props[k]);
    }
    (kids || []).forEach(function (c) { if (c != null) e.appendChild(typeof c === 'string' ? document.createTextNode(c) : c); });
    return e;
  }
  function hue(s) { var x = 0; s = String(s).toLowerCase(); for (var i = 0; i < s.length; i++) x = (x * 31 + s.charCodeAt(i)) % 360; return x; }
  function uid() { return 't' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7); }
  function safeUrl(u) { return /^https:\/\//.test(String(u || '')) ? u : '#'; }
  function fmtSize(n) { return n > 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB'; }
  function ext(name) { var m = /\.([a-z0-9]{1,5})$/i.exec(name || ''); return m ? m[1].toUpperCase() : 'FILE'; }

  function norm(o) {
    o = o || {};
    return {
      id: String(o.id || uid()),
      name: String(o.name || '').slice(0, 120),
      category: String(o.category || 'General').slice(0, 30),
      done: !!o.done,
      createdAt: Number(o.createdAt) || Date.now(),
      doneAt: o.doneAt ? Number(o.doneAt) : null,
      files: Array.isArray(o.files) ? o.files.map(function (f) {
        return { id: String(f.id), name: String(f.name || 'file'), mime: String(f.mime || ''), size: Number(f.size) || 0, url: String(f.url || '') };
      }) : [],
      pending: !!o.pending
    };
  }
  function saveCache() { save(CACHE_KEY, tasks); }
  function saveQueue() { save(Q_KEY, queue); }

  function toast(msg) {
    var t = $('toast'); t.textContent = msg; t.hidden = false;
    clearTimeout(toastTimer); toastTimer = setTimeout(function () { t.hidden = true; }, 3000);
  }

  /* ---------- API (Apps Script web app) ---------- */
  var ERR_TEXT = {
    network: 'Internet ya server se connection nahi hua.',
    bad_key: 'Secret key galat hai. Settings me check karo.',
    bad_response: 'Server ne galat jawab diya. Web app ko "Who has access: Anyone" se deploy kiya hai?',
    name_required: 'Task ka naam likho.',
    not_found: 'Ye task ab server par nahi mila.'
  };
  function errText(code) {
    code = String(code || '');
    if (ERR_TEXT[code]) return ERR_TEXT[code];
    if (code.indexOf('server:') === 0) return code.slice(7).trim() || 'Server error.';
    return 'Kuch gadbad hui: ' + code;
  }
  function api(body, ms, cfgOverride) {
    var c = cfgOverride || cfg;
    var ctrl = new AbortController();
    var timer = setTimeout(function () { ctrl.abort(); }, ms || 30000);
    return fetch(c.url, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' }, // no CORS preflight
      body: JSON.stringify(Object.assign({ key: c.key }, body)),
      signal: ctrl.signal,
      redirect: 'follow'
    }).then(function (r) { return r.text(); }).then(function (txt) {
      clearTimeout(timer);
      var j; try { j = JSON.parse(txt); } catch (e) { throw { code: 'bad_response' }; }
      if (!j.ok) throw { code: j.error || 'server' };
      return j;
    }, function () { clearTimeout(timer); throw { code: 'network' }; });
  }

  /* ---------- sync: queue of small changes, then fresh list ---------- */
  function opBody(op) {
    if (op.op === 'add') return { action: 'add', task: op.task, files: [] };
    if (op.op === 'toggle') return { action: 'toggle', id: op.id, done: op.done };
    if (op.op === 'delete') return { action: 'delete', id: op.id };
    return { action: 'update', id: op.id, name: op.name, category: op.category, removeFileIds: op.removeFileIds || [], files: [] };
  }
  function runQueue() {
    if (!queue.length) return Promise.resolve();
    return api(opBody(queue[0]), 30000).then(function () {
      queue.shift(); saveQueue(); return runQueue();
    }, function (e) {
      if (e.code === 'network' || e.code === 'bad_key' || e.code === 'bad_response') throw e;
      queue.shift(); saveQueue(); toast('Ek change save nahi hua. ' + errText(e.code));
      return runQueue();
    });
  }
  function sync() {
    if (!cfg || syncing) return Promise.resolve();
    syncing = true; setStatus('syncing'); $('btn-refresh').classList.add('spin');
    return runQueue().then(function () {
      if (queue.length) return;
      return api({ action: 'list' }, 30000).then(function (j) {
        if (queue.length) return; // user changed something meanwhile; next sync will refresh
        tasks = j.tasks.map(norm); saveCache(); loaded = true;
      });
    }).then(function () {
      syncing = false; $('btn-refresh').classList.remove('spin');
      setStatus(queue.length ? 'offline' : 'ok'); render();
      if (queue.length) sync();
    }, function (e) {
      syncing = false; $('btn-refresh').classList.remove('spin');
      loaded = true;
      if (e.code === 'network') setStatus('offline'); else setStatus('error', errText(e.code));
      render();
    });
  }
  function setStatus(kind, msg) {
    statusKind = kind; statusMsg = msg || '';
    var el = $('status'); el.classList.toggle('bad', kind === 'error');
    var n = queue.length;
    if (!cfg) el.textContent = 'Google se connect nahi hai';
    else if (kind === 'syncing') el.textContent = 'Sync ho raha hai...';
    else if (kind === 'offline') el.textContent = 'Offline' + (n ? ' · ' + n + ' change sync hona baaki' : ' · purana data dikh raha hai');
    else if (kind === 'error') el.textContent = msg;
    else if (kind === 'ok') el.textContent = 'Sync ho gaya';
    else el.textContent = n ? n + ' change sync hona baaki' : '';
  }
  function enqueue(op) { queue.push(op); saveQueue(); saveCache(); render(); sync(); }

  /* ---------- derived ---------- */
  function counts() { var p = 0, d = 0; tasks.forEach(function (t) { t.done ? d++ : p++; }); return { pending: p, done: d, all: tasks.length }; }
  function categories() { var s = {}, o = []; tasks.forEach(function (t) { if (!s[t.category]) { s[t.category] = 1; o.push(t.category); } }); return o.sort(); }
  function visible() {
    return tasks.filter(function (t) {
      if (filter === 'pending' && t.done) return false;
      if (filter === 'done' && !t.done) return false;
      if (catFilter && t.category !== catFilter) return false;
      return true;
    }).sort(function (a, b) { return a.done !== b.done ? (a.done ? 1 : -1) : b.createdAt - a.createdAt; });
  }

  /* ---------- home render ---------- */
  function renderFiles(t) {
    if (!t.files.length) return null;
    var wrap = h('div', { class: 'files' });
    t.files.forEach(function (f) {
      var url = safeUrl(f.url);
      if (/^image\//.test(f.mime)) {
        var a = h('a', { class: 'thumb', href: url, target: '_blank', rel: 'noopener', 'aria-label': f.name });
        var img = h('img', { src: 'https://drive.google.com/thumbnail?id=' + encodeURIComponent(f.id) + '&sz=w300', alt: f.name, loading: 'lazy', referrerpolicy: 'no-referrer' });
        img.addEventListener('error', function () { a.className = 'fchip'; a.textContent = ''; a.appendChild(h('b', { text: ext(f.name) })); a.appendChild(h('span', { text: f.name })); });
        a.appendChild(img); wrap.appendChild(a);
      } else {
        wrap.appendChild(h('a', { class: 'fchip', href: url, target: '_blank', rel: 'noopener' }, [h('b', { text: ext(f.name) }), h('span', { text: f.name })]));
      }
    });
    return wrap;
  }

  function renderCard(t) {
    var date = new Date(t.createdAt).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' });
    var check = h('button', { class: 'check', type: 'button', 'aria-pressed': String(t.done), 'aria-label': (t.done ? 'Pending me wapas karo: ' : 'Done mark karo: ') + t.name,
      onclick: function () { t.done = !t.done; t.doneAt = t.done ? Date.now() : null; enqueue({ op: 'toggle', id: t.id, done: t.done }); } },
      [h('span', { html: TICK })]);
    var meta = h('div', { class: 'meta' }, [
      h('span', { class: 'pill cat', hue: hue(t.category), text: t.category }),
      h('span', { class: 'pill ' + (t.done ? 'done' : 'pending'), text: t.done ? 'Done' : 'Pending' }),
      h('span', { text: date })
    ]);
    var kids = [h('h3', { class: 'name', text: t.name }), meta, renderFiles(t)];
    var sure = confirmId === t.id;
    kids.push(h('div', { class: 'actions' }, [
      h('a', { class: 'link', href: '#edit/' + encodeURIComponent(t.id), text: 'Edit' }),
      h('button', { class: 'link' + (sure ? ' sure' : ''), type: 'button', text: sure ? 'Pakka delete?' : 'Delete', onclick: function () {
        if (confirmId === t.id) {
          confirmId = null; tasks = tasks.filter(function (x) { return x.id !== t.id; });
          enqueue({ op: 'delete', id: t.id });
        } else { confirmId = t.id; renderHome(); setTimeout(function () { if (confirmId === t.id) { confirmId = null; renderHome(); } }, 3500); }
      } })
    ]));
    return h('article', { class: 'card' + (t.done ? ' done' : '') }, [check, h('div', { class: 'body' }, kids)]);
  }

  function renderHome() {
    var root = $('view-home'); root.textContent = '';
    if (!loaded) { root.appendChild(h('div', { class: 'skeleton' })); root.appendChild(h('div', { class: 'skeleton' })); return; }
    var c = counts();
    var pct = c.all ? Math.round(c.done / c.all * 100) : 0;
    root.appendChild(h('div', { class: 'summary' }, [
      h('div', { class: 'sum-row' }, [
        h('strong', { text: c.all ? c.pending + ' pending' : 'Koi task nahi' }),
        h('span', { text: c.all ? c.done + ' of ' + c.all + ' done, ' + pct + '%' : 'Add Task se shuru karo' })
      ]),
      h('div', { class: 'bar', role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': String(pct), 'aria-label': 'Kitna kaam done hua' }, [h('i', { style: 'width:' + pct + '%' })])
    ]));
    if (!c.all) {
      root.appendChild(h('div', { class: 'empty' }, [
        h('h2', { text: 'Abhi koi task nahi hai' }),
        h('p', { text: 'Pehla task banao. Naam, category aur material (photo ya file) daal sakte ho.' }),
        h('a', { class: 'btn', href: '#add', text: 'Task add karo' })
      ]));
      return;
    }
    var seg = h('div', { class: 'seg', role: 'group', 'aria-label': 'Status filter' });
    [['all', 'All', c.all], ['pending', 'Pending', c.pending], ['done', 'Done', c.done]].forEach(function (x) {
      seg.appendChild(h('button', { type: 'button', 'aria-pressed': String(filter === x[0]), onclick: function () { filter = x[0]; renderHome(); } }, [x[1], h('b', { text: String(x[2]) })]));
    });
    root.appendChild(h('div', { class: 'filters' }, [seg, h('a', { class: 'btn', href: '#add', text: '+ Add Task' })]));
    var cats = categories();
    if (catFilter && cats.indexOf(catFilter) < 0) catFilter = '';
    if (cats.length > 1) {
      var cw = h('div', { class: 'cats', role: 'group', 'aria-label': 'Category filter' });
      cw.appendChild(h('button', { type: 'button', 'aria-pressed': String(!catFilter), text: 'Sab categories', onclick: function () { catFilter = ''; renderHome(); } }));
      cats.forEach(function (k) { cw.appendChild(h('button', { type: 'button', 'aria-pressed': String(catFilter === k), text: k, onclick: function () { catFilter = catFilter === k ? '' : k; renderHome(); } })); });
      root.appendChild(cw);
    }
    var list = visible();
    if (!list.length) { root.appendChild(h('div', { class: 'empty' }, [h('p', { text: filter === 'done' ? 'Abhi koi task done nahi hua.' : 'Is filter me koi task nahi mila.' })])); return; }
    var grid = h('div', { class: 'grid' });
    list.forEach(function (t) { grid.appendChild(renderCard(t)); });
    root.appendChild(grid);
  }

  /* ---------- form (add + edit) ---------- */
  function renderCatHelpers() {
    var seen = {}, all = [];
    DEFAULT_CATS.concat(categories()).forEach(function (k) { if (!seen[k]) { seen[k] = 1; all.push(k); } });
    var dl = $('cat-list'); dl.textContent = '';
    all.forEach(function (k) { dl.appendChild(h('option', { value: k })); });
    var q = $('quick-cats'); q.textContent = '';
    all.slice(0, 8).forEach(function (k) { q.appendChild(h('button', { type: 'button', text: k, onclick: function () { $('f-cat').value = k; } })); });
  }

  function renderPicked() {
    var ex = $('existing-files'); ex.textContent = '';
    var t = editId && tasks.filter(function (x) { return x.id === editId; })[0];
    if (t) t.files.forEach(function (f) {
      var gone = !!removeIds[f.id];
      ex.appendChild(h('div', { class: 'pick' + (gone ? ' gone' : '') }, [
        h('div', { class: 'pv', text: ext(f.name) }),
        h('div', { class: 'pn' }, [h('span', { text: f.name }), h('small', { text: f.size ? fmtSize(f.size) : 'Upload ho chuki' })]),
        h('button', { class: 'link', type: 'button', text: gone ? 'Wapas' : 'Hatao', onclick: function () { if (gone) delete removeIds[f.id]; else removeIds[f.id] = 1; renderPicked(); } })
      ]));
    });
    var nw = $('new-files'); nw.textContent = '';
    picked.forEach(function (p, i) {
      var pv = p.url ? h('img', { class: 'pv', src: p.url, alt: '' }) : h('div', { class: 'pv', text: ext(p.name) });
      nw.appendChild(h('div', { class: 'pick' }, [pv,
        h('div', { class: 'pn' }, [h('span', { text: p.name }), h('small', { text: fmtSize(p.size) })]),
        h('button', { class: 'link', type: 'button', text: 'Hatao', onclick: function () { if (p.url) URL.revokeObjectURL(p.url); picked.splice(i, 1); renderPicked(); } })]));
    });
  }

  function showErr(id, msg) { var e = $(id); e.hidden = !msg; e.textContent = msg || ''; }

  function openForm(id) {
    editId = id || null; picked.forEach(function (p) { if (p.url) URL.revokeObjectURL(p.url); }); picked = []; removeIds = {};
    var t = editId && tasks.filter(function (x) { return x.id === editId; })[0];
    if (editId && !t) { location.hash = '#home'; return; }
    $('form-title').textContent = t ? 'Task edit karo' : 'Naya task';
    $('btn-save').textContent = t ? 'Save karo' : 'Task add karo';
    $('f-name').value = t ? t.name : ''; $('f-cat').value = t ? t.category : ''; $('f-files').value = '';
    showErr('err-name'); showErr('err-files'); showErr('err-form');
    renderCatHelpers(); renderPicked();
  }

  function prepare(file) {
    if (!/^image\/(jpeg|png|webp)$/.test(file.type) || !window.createImageBitmap) return Promise.resolve({ blob: file, name: file.name, type: file.type });
    return createImageBitmap(file).then(function (bm) {
      var s = Math.min(1, 1600 / Math.max(bm.width, bm.height));
      var c = document.createElement('canvas'); c.width = Math.round(bm.width * s); c.height = Math.round(bm.height * s);
      var g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height); g.drawImage(bm, 0, 0, c.width, c.height);
      return new Promise(function (res) {
        c.toBlob(function (b) {
          if (b && b.size < file.size) res({ blob: b, name: file.name.replace(/\.\w+$/, '') + '.jpg', type: 'image/jpeg' });
          else res({ blob: file, name: file.name, type: file.type });
        }, 'image/jpeg', 0.82);
      });
    }).catch(function () { return { blob: file, name: file.name, type: file.type }; });
  }

  function addFiles(list) {
    var t = editId && tasks.filter(function (x) { return x.id === editId; })[0];
    var keep = t ? t.files.filter(function (f) { return !removeIds[f.id]; }).length : 0;
    var files = Array.prototype.slice.call(list || []), problems = [], chain = Promise.resolve();
    showErr('err-files');
    files.forEach(function (f) {
      chain = chain.then(function () {
        if (keep + picked.length >= MAX_FILES) { problems.push('Max ' + MAX_FILES + ' files hi ho sakti hain.'); return; }
        return prepare(f).then(function (p) {
          if (p.blob.size > MAX_BYTES) { problems.push(f.name + ' 10 MB se badi hai.'); return; }
          picked.push({ blob: p.blob, name: p.name, type: p.type || 'application/octet-stream', size: p.blob.size, url: /^image\//.test(p.type) ? URL.createObjectURL(p.blob) : '' });
        });
      });
    });
    chain.then(function () { renderPicked(); if (problems.length) showErr('err-files', problems.filter(function (x, i, a) { return a.indexOf(x) === i; }).join(' ')); });
  }

  function toB64(blob) {
    return new Promise(function (res, rej) { var r = new FileReader(); r.onload = function () { res(String(r.result).split(',')[1] || ''); }; r.onerror = rej; r.readAsDataURL(blob); });
  }
  function uploadPayload() {
    return Promise.all(picked.map(function (p) { return toB64(p.blob).then(function (d) { return { name: p.name, mime: p.type, data: d }; }); }));
  }

  function setSaving(on) { saving = on; var b = $('btn-save'); b.disabled = on; if (on) b.textContent = 'Upload ho raha hai...'; else b.textContent = editId ? 'Save karo' : 'Task add karo'; }

  function submitForm(ev) {
    ev.preventDefault(); if (saving) return;
    var name = $('f-name').value.trim(), cat = $('f-cat').value.trim() || 'General';
    showErr('err-form');
    if (!name) { showErr('err-name', 'Task ka naam likho.'); $('f-name').focus(); return; } showErr('err-name');
    var removed = Object.keys(removeIds);
    var done = function () { toast(editId ? 'Task save ho gaya' : 'Task add ho gaya'); location.hash = '#home'; };

    if (!picked.length) {            // small change: instant, works offline
      if (editId) {
        var t = tasks.filter(function (x) { return x.id === editId; })[0];
        t.name = name; t.category = cat; t.files = t.files.filter(function (f) { return !removeIds[f.id]; });
        enqueue({ op: 'update', id: editId, name: name, category: cat, removeFileIds: removed });
      } else {
        var nt = norm({ id: uid(), name: name, category: cat, createdAt: Date.now() });
        tasks.unshift(nt); enqueue({ op: 'add', task: { id: nt.id, name: nt.name, category: nt.category, createdAt: nt.createdAt } });
      }
      done(); return;
    }
    // with files: needs internet, wait for server
    setSaving(true);
    uploadPayload().then(function (files) {
      var body = editId ? { action: 'update', id: editId, name: name, category: cat, removeFileIds: removed, files: files }
                        : { action: 'add', task: { id: uid(), name: name, category: cat, createdAt: Date.now() }, files: files };
      return api(body, 180000);
    }).then(function (j) {
      var nt = norm(j.task);
      if (editId) tasks = tasks.map(function (x) { return x.id === editId ? nt : x; }); else tasks.unshift(nt);
      saveCache(); setSaving(false); done(); sync();
    }, function (e) {
      setSaving(false);
      showErr('err-form', e.code === 'network' ? 'Upload nahi hua. Internet check karke dobara Save dabao. Aapki files form me hi hain.' : errText(e.code));
    });
  }

  /* ---------- settings ---------- */
  function openSettings() {
    $('s-url').value = cfg ? cfg.url : ''; $('s-key').value = cfg ? cfg.key : '';
    showErr('err-settings'); $('btn-disconnect').hidden = !cfg;
    $('settings-intro').textContent = cfg ? 'Connected hai. URL ya key badalni ho to yahan badal sakte ho.' : 'Tasks Google Sheet me aur files Google Drive me save hongi. Apps Script ka Web app URL aur apna secret key yahan daalo. Steps SETUP.txt me hain.';
    $('ios-hint').hidden = !(/iphone|ipad/i.test(navigator.userAgent) && !window.navigator.standalone);
  }
  var disconnectArmed = false;
  function connect(ev) {
    ev.preventDefault();
    var url = $('s-url').value.trim(), key = $('s-key').value.trim();
    if (!/^https:\/\/script\.google\.com\/.+\/exec/.test(url)) { showErr('err-settings', 'URL "https://script.google.com/.../exec" jaisa hona chahiye.'); return; }
    if (!key) { showErr('err-settings', 'Secret key likho.'); return; }
    showErr('err-settings'); var b = $('btn-connect'); b.disabled = true; b.textContent = 'Check ho raha hai...';
    api({ action: 'ping' }, 30000, { url: url, key: key }).then(function () {
      var changed = !cfg || cfg.url !== url;
      cfg = { url: url, key: key }; save(CFG_KEY, cfg);
      if (changed) { tasks = []; loaded = false; queue = []; saveQueue(); saveCache(); }
      b.disabled = false; b.textContent = 'Connect karo'; toast('Connect ho gaya'); location.hash = '#home'; sync();
    }, function (e) {
      b.disabled = false; b.textContent = 'Connect karo'; showErr('err-settings', errText(e.code));
    });
  }
  function disconnect() {
    var b = $('btn-disconnect');
    if (!disconnectArmed) { disconnectArmed = true; b.textContent = 'Pakka? Dobara dabao'; setTimeout(function () { disconnectArmed = false; b.textContent = 'Disconnect'; }, 3500); return; }
    disconnectArmed = false; b.textContent = 'Disconnect';
    cfg = null; tasks = []; queue = []; loaded = false; save(CFG_KEY, null); saveCache(); saveQueue();
    setStatus('idle'); toast('Disconnect ho gaya. Sheet me data safe hai.'); openSettings();
  }

  /* ---------- routing ---------- */
  function route() {
    var hash = location.hash || '#home', view = 'home', id = null;
    if (!cfg) { view = 'settings'; hash = '#settings'; }
    else if (hash === '#add') view = 'form';
    else if (hash.indexOf('#edit/') === 0) { view = 'form'; id = decodeURIComponent(hash.slice(6)); }
    else if (hash === '#settings') view = 'settings';
    ['home', 'form', 'settings'].forEach(function (v) { $('view-' + v).hidden = v !== view; });
    $('nav').hidden = !cfg || view === 'settings';
    $('nav-home').setAttribute('aria-current', view === 'home' ? 'page' : 'false');
    $('nav-add').setAttribute('aria-current', view === 'form' ? 'page' : 'false');
    $('btn-refresh').hidden = !cfg;
    if (view === 'form') openForm(id);
    if (view === 'settings') openSettings();
    if (view === 'home') renderHome();
    window.scrollTo(0, 0);
  }
  function render() { renderHome(); if (!$('view-form').hidden) renderCatHelpers(); setStatus(statusKind, statusMsg); }

  /* ---------- wire up ---------- */
  $('form').addEventListener('submit', submitForm);
  $('settings').addEventListener('submit', connect);
  $('btn-disconnect').addEventListener('click', disconnect);
  $('btn-refresh').addEventListener('click', function () { sync(); });
  $('f-files').addEventListener('change', function (e) { addFiles(e.target.files); e.target.value = ''; });
  var drop = $('drop');
  ['dragenter', 'dragover'].forEach(function (n) { drop.addEventListener(n, function (e) { e.preventDefault(); drop.classList.add('over'); }); });
  ['dragleave', 'drop'].forEach(function (n) { drop.addEventListener(n, function (e) { e.preventDefault(); drop.classList.remove('over'); }); });
  drop.addEventListener('drop', function (e) { if (e.dataTransfer && e.dataTransfer.files.length) addFiles(e.dataTransfer.files); });
  window.addEventListener('hashchange', route);
  window.addEventListener('online', function () { sync(); });
  document.addEventListener('visibilitychange', function () { if (!document.hidden) sync(); });
  setInterval(function () { if (!document.hidden) sync(); }, 60000);

  window.addEventListener('beforeinstallprompt', function (e) { e.preventDefault(); deferredInstall = e; $('btn-install').hidden = false; });
  $('btn-install').addEventListener('click', function () {
    if (!deferredInstall) return; deferredInstall.prompt(); deferredInstall.userChoice.then(function () { deferredInstall = null; $('btn-install').hidden = true; });
  });
  window.addEventListener('appinstalled', function () { $('btn-install').hidden = true; });

  if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    window.addEventListener('load', function () { navigator.serviceWorker.register('sw.js').catch(function () {}); });
  }

  setStatus('idle'); route(); if (cfg) sync();
})();
