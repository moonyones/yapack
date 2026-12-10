/* =====================================================================
 * app.js — interface, armazenamento (IndexedDB), mockups e ranking
 * A lógica de cor e pontuação fica em analysis.js (window.Analysis).
 * ===================================================================== */
(() => {
  'use strict';

  const A = window.Analysis;
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

  const MAX_BYTES = 15 * 1024 * 1024;
  const MAX_DIM = 12000;
  const MIN_HEADER_W = 300;
  const MIN_ICON = 48;
  const ACCEPT = ['image/png', 'image/jpeg', 'image/webp'];
  const PAGE_SIZE = 30;
  const ICON_RENDER = 400; // lado do ícone recortado usado nos mockups e na análise
  const FONT = '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif';

  const DEFAULT_SETTINGS = () => ({
    name: 'Seu Nome',
    handle: 'seuusuario',
    bio: 'Escrevo sobre design, tecnologia e café. Opiniões são minhas. ☕',
    view: 'desktop',
    mockTheme: 'dark',
    sortBy: 'total',
    onlyFav: false,
    allIcons: false,
    weights: Object.fromEntries(A.CRITERIA.map(c => [c.key, c.def])),
  });

  /* ===================================================================
   * IndexedDB (imagens como Blob; localStorage não comporta imagens)
   * =================================================================== */
  const DB = {
    db: null,
    STORES: ['headers', 'icons', 'favorites', 'analysis', 'settings'],
    open() {
      return new Promise((resolve, reject) => {
        if (!('indexedDB' in window)) return reject(new Error('IndexedDB indisponível'));
        const req = indexedDB.open('header-match', 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          for (const s of this.STORES) if (!db.objectStoreNames.contains(s)) db.createObjectStore(s, { keyPath: 'id' });
        };
        req.onsuccess = () => { this.db = req.result; resolve(); };
        req.onerror = () => reject(req.error);
        req.onblocked = () => reject(new Error('Banco bloqueado por outra aba'));
      });
    },
    run(store, mode, fn) {
      return new Promise((resolve, reject) => {
        const tx = this.db.transaction(store, mode);
        let result;
        const req = fn(tx.objectStore(store));
        if (req) req.onsuccess = () => { result = req.result; };
        tx.oncomplete = () => resolve(result);
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error || new Error('Transação abortada'));
      });
    },
    all(s) { return this.run(s, 'readonly', st => st.getAll()); },
    put(s, v) { return this.run(s, 'readwrite', st => st.put(v)); },
    del(s, id) { return this.run(s, 'readwrite', st => st.delete(id)); },
    clear(s) { return this.run(s, 'readwrite', st => st.clear()); },
  };

  function storageError(e) {
    if (e && (e.name === 'QuotaExceededError' || /quota/i.test(e.message || ''))) {
      toast('O armazenamento do navegador está cheio. Remova algumas imagens e tente de novo.', 'error');
    } else {
      toast('Não foi possível salvar no armazenamento local: ' + (e && e.message ? e.message : e), 'error');
    }
  }

  /* ===================================================================
   * Estado
   * =================================================================== */
  const state = {
    step: 1,
    headers: [],        // {id (hash), name, blob, w, h, added}
    icons: [],          // {id (hash), name, blob, w, h, crop:{z,cx,cy}, added}
    activeIconId: null,
    favorites: new Set(),
    settings: DEFAULT_SETTINGS(),
  };
  const headerUrls = new Map();    // header id → objectURL
  const iconSources = new Map();   // icon id → imagem decodificada
  const iconRenders = new Map();   // `${id}:${cropKey}` → {canvas, url}
  const analysisCache = new Map(); // chave → resultado da análise

  /* ===================================================================
   * Utilidades
   * =================================================================== */
  const debounce = (fn, ms) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };
  const idle = () => new Promise(r => (window.requestIdleCallback
    ? requestIdleCallback(() => r(), { timeout: 250 })
    : setTimeout(r, 16)));
  const fmtMB = b => (b / 1024 / 1024).toFixed(1).replace('.', ',') + ' MB';
  const isOffRatio = h => Math.abs(h.w / h.h - 3) / 3 > 0.02;

  function ratioLabel(w, h) {
    const gcd = (a, b) => (b ? gcd(b, a % b) : a);
    const g = gcd(w, h), a = w / g, b = h / g;
    if (a <= 32 && b <= 32) return `${a}:${b}`;
    return `${(w / h).toFixed(2).replace('.', ',')}:1`;
  }

  /** SHA-256 do arquivo (evita duplicatas). Fallback FNV-1a se crypto.subtle não existir. */
  async function hashBuffer(buf) {
    if (window.crypto && crypto.subtle) {
      const d = await crypto.subtle.digest('SHA-256', buf);
      return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join('');
    }
    const bytes = new Uint8Array(buf);
    let h1 = 0x811c9dc5, h2 = 0x01000193 ^ bytes.length;
    for (let i = 0; i < bytes.length; i++) {
      h1 = Math.imul(h1 ^ bytes[i], 16777619);
      h2 = Math.imul(h2 ^ bytes[bytes.length - 1 - i], 2246822519);
    }
    return 'fnv' + (h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0') + bytes.length.toString(16);
  }

  /** Decodifica um Blob em algo desenhável no canvas. */
  async function loadImage(blob) {
    if (window.createImageBitmap) {
      try {
        const bmp = await createImageBitmap(blob);
        return { img: bmp, width: bmp.width, height: bmp.height, close: () => bmp.close && bmp.close() };
      } catch (e) { /* tenta o caminho com <img> */ }
    }
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.src = url;
    try { await img.decode(); } catch (e) { URL.revokeObjectURL(url); throw new Error('Imagem ilegível'); }
    return { img, width: img.naturalWidth, height: img.naturalHeight, close: () => URL.revokeObjectURL(url) };
  }

  const canvasToBlob = (canvas, type = 'image/png', q = 0.92) =>
    new Promise((res, rej) => canvas.toBlob(b => (b ? res(b) : rej(new Error('Falha ao gerar imagem'))), type, q));

  function headerUrl(h) {
    if (!headerUrls.has(h.id)) headerUrls.set(h.id, URL.createObjectURL(h.blob));
    return headerUrls.get(h.id);
  }
  function dropHeaderUrl(id) {
    const u = headerUrls.get(id);
    if (u) { URL.revokeObjectURL(u); headerUrls.delete(id); }
  }

  /* ---------- Toasts e diálogo ---------- */
  function toast(msg, type = 'info', ms = 5000) {
    const box = $('#toasts');
    const el = document.createElement('div');
    el.className = `toast toast-${type}`;
    el.setAttribute('role', type === 'error' ? 'alert' : 'status');
    const span = document.createElement('span');
    span.textContent = msg;
    const close = document.createElement('button');
    close.type = 'button'; close.className = 'toast-x'; close.setAttribute('aria-label', 'Fechar aviso'); close.textContent = '×';
    close.onclick = () => el.remove();
    el.append(span, close);
    box.appendChild(el);
    if (ms) setTimeout(() => el.remove(), ms);
  }

  function confirmDialog(title, msg, okLabel = 'Confirmar') {
    const dlg = $('#confirmDialog');
    if (!dlg || typeof dlg.showModal !== 'function') return Promise.resolve(window.confirm(`${title}\n\n${msg}`));
    $('#confirmTitle').textContent = title;
    $('#confirmMsg').textContent = msg;
    $('#confirmOk').textContent = okLabel;
    dlg.returnValue = '';
    dlg.showModal();
    return new Promise(res => dlg.addEventListener('close', () => res(dlg.returnValue === 'ok'), { once: true }));
  }

  /* ===================================================================
   * Validação de arquivos
   * =================================================================== */
  function validateFile(f) {
    if (!ACCEPT.includes(f.type)) return `“${f.name}” não é PNG, JPG nem WEBP.`;
    if (f.size > MAX_BYTES) return `“${f.name}” é grande demais (${fmtMB(f.size)}). O limite é 15 MB.`;
    if (f.size === 0) return `“${f.name}” está vazio.`;
    return null;
  }

  async function readImageFile(f, minW, minH) {
    const err = validateFile(f);
    if (err) throw new Error(err);
    const buf = await f.arrayBuffer();
    const id = await hashBuffer(buf);
    const blob = new Blob([buf], { type: f.type });
    let img;
    try { img = await loadImage(blob); } catch (e) { throw new Error(`Não foi possível ler “${f.name}”. O arquivo pode estar corrompido.`); }
    const { width: w, height: h } = img;
    img.close();
    if (w > MAX_DIM || h > MAX_DIM) throw new Error(`“${f.name}” tem ${w}×${h} px: grande demais (máx. ${MAX_DIM} px por lado).`);
    if (w < minW || h < minH) throw new Error(`“${f.name}” tem ${w}×${h} px: pequena demais.`);
    return { id, name: f.name, blob, w, h };
  }

  function setupDropzone(zone, input, onFiles) {
    input.addEventListener('change', () => {
      if (input.files && input.files.length) onFiles([...input.files]);
      input.value = '';
    });
    ['dragenter', 'dragover'].forEach(ev => zone.addEventListener(ev, e => {
      e.preventDefault(); zone.classList.add('is-drag');
    }));
    zone.addEventListener('dragleave', e => {
      if (!zone.contains(e.relatedTarget)) zone.classList.remove('is-drag');
    });
    zone.addEventListener('drop', e => {
      e.preventDefault(); zone.classList.remove('is-drag');
      const files = [...((e.dataTransfer && e.dataTransfer.files) || [])];
      if (files.length) onFiles(files);
    });
  }

  function reportUpload(kind, added, dup, errors) {
    if (added) toast(`${added} ${kind}${added > 1 ? 's' : ''} adicionad${kind === 'header' ? 'a' : 'o'}${added > 1 ? 's' : ''}.`, 'success', 3000);
    if (dup) toast(`${dup} imagem${dup > 1 ? 'ns' : ''} ignorada${dup > 1 ? 's' : ''}: já estava${dup > 1 ? 'm' : ''} na biblioteca.`, 'info');
    errors.forEach(m => toast(m, 'error', 8000));
  }

  /* ===================================================================
   * PASSO 1 — Headers
   * =================================================================== */
  async function addHeaderFiles(files) {
    let added = 0, dup = 0;
    const errors = [];
    if (files.length > 3) toast(`Processando ${files.length} imagens…`, 'info', 2500);
    for (const f of files) {
      try {
        const rec = await readImageFile(f, MIN_HEADER_W, 100);
        if (state.headers.some(h => h.id === rec.id)) { dup++; continue; }
        rec.added = Date.now() + added;
        await DB.put('headers', rec);
        state.headers.push(rec);
        added++;
      } catch (e) {
        if (e && e.name === 'QuotaExceededError') { storageError(e); break; }
        errors.push(e.message);
      }
    }
    reportUpload('header', added, dup, errors);
    if (added) { renderHeaders(); refreshRanking(); }
  }

  function renderHeaders() {
    const grid = $('#headerGrid');
    const frag = document.createDocumentFragment();
    for (const h of state.headers) frag.appendChild(headerItem(h));
    grid.replaceChildren(frag);

    const n = state.headers.length;
    const off = state.headers.filter(isOffRatio).length;
    $('#headersEmpty').hidden = n > 0;
    $('#clearHeadersBtn').disabled = n === 0;
    $('#cropAllBtn').hidden = off < 2;
    $('#headerSummary').textContent = n
      ? `${n} header${n > 1 ? 's' : ''} salva${n > 1 ? 's' : ''}${off ? ` · ${off} fora da proporção 3:1` : ''}`
      : '';
    updateCounts();
  }

  function headerItem(h) {
    const li = document.createElement('li');
    li.className = 'thumb';
    li.dataset.id = h.id;
    const off = isOffRatio(h);
    li.innerHTML = `
      <div class="thumb-img"><img loading="lazy" decoding="async"></div>
      <div class="thumb-body">
        <span class="thumb-name"></span>
        <span class="thumb-dim"></span>
        <div class="thumb-warn" hidden>
          <span class="warn-text"></span>
          <button type="button" class="btn btn-ghost btn-xs" data-act="crop">Cortar ao centro (3:1)</button>
        </div>
      </div>
      <button type="button" class="btn-icon thumb-remove" data-act="remove">
        <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path fill="currentColor" d="M18.3 5.7 12 12l6.3 6.3-1.4 1.4L10.6 13.4 4.3 19.7 2.9 18.3 9.2 12 2.9 5.7l1.4-1.4 6.3 6.3 6.3-6.3z"/></svg>
      </button>`;
    const img = $('img', li);
    img.src = headerUrl(h);
    img.alt = `Header ${h.name}`;
    $('.thumb-name', li).textContent = h.name;
    $('.thumb-name', li).title = h.name;
    const low = h.w < 1000 ? ' · baixa resolução' : '';
    $('.thumb-dim', li).textContent = `${h.w} × ${h.h} px${off ? '' : ' · 3:1 ✓'}${low}`;
    $('.thumb-remove', li).setAttribute('aria-label', `Remover header ${h.name}`);
    if (off) {
      const w = $('.thumb-warn', li);
      w.hidden = false;
      $('.warn-text', w).textContent = `⚠ Proporção ${ratioLabel(h.w, h.h)}; o X usa 3:1 (1500 × 500). As bordas serão cortadas.`;
      li.classList.add('is-off');
    }
    return li;
  }

  /** Corta a header ao centro em 3:1 e substitui o registro (novo hash). */
  async function cropHeaderCenter(h) {
    const src = await loadImage(h.blob);
    try {
      const r = A.coverRect(h.w, h.h, 3);
      const scale = Math.min(1, 3000 / r.sw);
      const w = Math.round(r.sw * scale), hh = Math.round(w / 3);
      const c = document.createElement('canvas');
      c.width = w; c.height = hh;
      const ctx = c.getContext('2d');
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(src.img, r.sx, r.sy, r.sw, r.sh, 0, 0, w, hh);
      const type = h.blob.type === 'image/png' ? 'image/png' : (h.blob.type === 'image/webp' ? 'image/webp' : 'image/jpeg');
      const blob = await canvasToBlob(c, type, 0.92);
      const id = await hashBuffer(await blob.arrayBuffer());
      const idx = state.headers.findIndex(x => x.id === h.id);
      await DB.del('headers', h.id);
      dropHeaderUrl(h.id);
      if (state.headers.some(x => x.id === id)) {
        state.headers.splice(idx, 1); // a versão cortada já existia
      } else {
        const rec = { id, name: h.name.replace(/(\.[a-z0-9]+)?$/i, '-3x1$1'), blob, w, h: hh, added: h.added };
        await DB.put('headers', rec);
        state.headers.splice(idx, 1, rec);
      }
    } finally { src.close(); }
  }

  async function onHeaderGridClick(e) {
    const btn = e.target.closest('button[data-act]');
    if (!btn) return;
    const id = btn.closest('.thumb').dataset.id;
    const h = state.headers.find(x => x.id === id);
    if (!h) return;
    try {
      if (btn.dataset.act === 'remove') {
        await DB.del('headers', id);
        state.headers = state.headers.filter(x => x.id !== id);
        dropHeaderUrl(id);
        toast(`“${h.name}” removida.`, 'info', 2500);
      } else if (btn.dataset.act === 'crop') {
        btn.disabled = true;
        await cropHeaderCenter(h);
        toast(`“${h.name}” cortada para 3:1.`, 'success', 2500);
      }
      renderHeaders();
      refreshRanking();
    } catch (err) { storageError(err); }
  }

  async function cropAllHeaders() {
    const list = state.headers.filter(isOffRatio);
    if (!list.length) return;
    const ok = await confirmDialog('Cortar todas para 3:1?',
      `${list.length} headers serão cortadas ao centro e substituídas pela versão 3:1.`, 'Cortar');
    if (!ok) return;
    try {
      for (const h of list) await cropHeaderCenter(h);
      toast(`${list.length} headers cortadas para 3:1.`, 'success');
    } catch (e) { storageError(e); }
    renderHeaders();
    refreshRanking();
  }

  async function clearHeaders() {
    if (!state.headers.length) return;
    const ok = await confirmDialog('Limpar todas as headers?',
      `As ${state.headers.length} headers salvas neste navegador serão apagadas. Isso não pode ser desfeito.`, 'Apagar tudo');
    if (!ok) return;
    try {
      await DB.clear('headers');
      state.headers.forEach(h => dropHeaderUrl(h.id));
      state.headers = [];
      renderHeaders();
      refreshRanking();
      toast('Biblioteca de headers limpa.', 'info', 3000);
    } catch (e) { storageError(e); }
  }

  /* ===================================================================
   * PASSO 2 — Ícones e recorte
   * =================================================================== */
  const cropKey = c => `${c.z.toFixed(3)}_${c.cx.toFixed(4)}_${c.cy.toFixed(4)}`;
  const activeIcon = () => state.icons.find(i => i.id === state.activeIconId) || null;

  function clampCrop(c, w, h) {
    const z = Math.min(6, Math.max(1, c.z));
    const side = Math.min(w, h) / z;
    const hx = side / (2 * w), hy = side / (2 * h);
    return {
      z,
      cx: Math.min(1 - hx, Math.max(hx, c.cx)),
      cy: Math.min(1 - hy, Math.max(hy, c.cy)),
    };
  }

  function drawCrop(ctx, img, w, h, crop, S) {
    const side = Math.min(w, h) / crop.z;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, crop.cx * w - side / 2, crop.cy * h - side / 2, side, side, 0, 0, S, S);
  }

  async function iconSource(icon) {
    if (!iconSources.has(icon.id)) iconSources.set(icon.id, loadImage(icon.blob));
    return iconSources.get(icon.id);
  }

  /** Ícone recortado em 400 × 400 (canvas + objectURL), cacheado por recorte. */
  async function iconRender(icon) {
    const key = `${icon.id}:${cropKey(icon.crop)}`;
    if (iconRenders.has(key)) return iconRenders.get(key);
    const p = (async () => {
      const src = await iconSource(icon);
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = ICON_RENDER;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, ICON_RENDER, ICON_RENDER);
      drawCrop(ctx, src.img, src.width, src.height, icon.crop, ICON_RENDER);
      const blob = await canvasToBlob(canvas, 'image/png');
      return { key, canvas, url: URL.createObjectURL(blob) };
    })();
    iconRenders.set(key, p);
    // libera renderizações antigas deste ícone (recorte anterior)
    for (const [k, v] of iconRenders) {
      if (k !== key && k.startsWith(icon.id + ':')) {
        iconRenders.delete(k);
        v.then(r => setTimeout(() => URL.revokeObjectURL(r.url), 5000)).catch(() => {});
      }
    }
    return p;
  }

  function forgetIcon(id) {
    for (const [k, v] of iconRenders) if (k.startsWith(id + ':')) {
      iconRenders.delete(k);
      v.then(r => URL.revokeObjectURL(r.url)).catch(() => {});
    }
    const s = iconSources.get(id);
    if (s) { s.then(x => x.close()).catch(() => {}); iconSources.delete(id); }
  }

  async function addIconFiles(files) {
    let added = 0, dup = 0, last = null;
    const errors = [];
    for (const f of files) {
      try {
        const rec = await readImageFile(f, MIN_ICON, MIN_ICON);
        if (state.icons.some(i => i.id === rec.id)) { dup++; last = rec.id; continue; }
        rec.crop = { z: 1, cx: 0.5, cy: 0.5 }; // recorte quadrado central automático
        rec.added = Date.now() + added;
        await DB.put('icons', rec);
        state.icons.push(rec);
        last = rec.id;
        added++;
      } catch (e) {
        if (e && e.name === 'QuotaExceededError') { storageError(e); break; }
        errors.push(e.message);
      }
    }
    reportUpload('ícone', added, dup, errors);
    if (last) setActiveIcon(last);
    else renderIcons();
  }

  function renderIcons() {
    const grid = $('#iconGrid');
    const frag = document.createDocumentFragment();
    for (const icon of state.icons) {
      const li = document.createElement('li');
      li.className = 'icon-item' + (icon.id === state.activeIconId ? ' is-active' : '');
      li.dataset.id = icon.id;
      li.innerHTML = `
        <button type="button" class="icon-pick" data-act="pick">
          <span class="icon-circle"><img alt="" decoding="async"></span>
          <span class="icon-name"></span>
          <span class="icon-badge">Ativo</span>
        </button>
        <button type="button" class="btn-icon icon-remove" data-act="remove">
          <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path fill="currentColor" d="M18.3 5.7 12 12l6.3 6.3-1.4 1.4L10.6 13.4 4.3 19.7 2.9 18.3 9.2 12 2.9 5.7l1.4-1.4 6.3 6.3 6.3-6.3z"/></svg>
        </button>`;
      const pick = $('.icon-pick', li);
      pick.setAttribute('aria-pressed', String(icon.id === state.activeIconId));
      pick.setAttribute('aria-label', `Usar ícone ${icon.name}${icon.id === state.activeIconId ? ' (ativo)' : ''}`);
      $('.icon-name', li).textContent = icon.name;
      $('.icon-remove', li).setAttribute('aria-label', `Remover ícone ${icon.name}`);
      const img = $('img', li);
      iconRender(icon).then(r => { img.src = r.url; }).catch(() => {});
      frag.appendChild(li);
    }
    grid.replaceChildren(frag);
    $('#iconsEmpty').hidden = state.icons.length > 0;
    updateCounts();
  }

  function setActiveIcon(id) {
    state.activeIconId = id;
    saveSettings();
    renderIcons();
    openCropper(activeIcon());
    refreshRanking();
  }

  async function onIconGridClick(e) {
    const btn = e.target.closest('button[data-act]');
    if (!btn) return;
    const id = btn.closest('.icon-item').dataset.id;
    const icon = state.icons.find(i => i.id === id);
    if (!icon) return;
    if (btn.dataset.act === 'pick') return setActiveIcon(id);
    const ok = await confirmDialog('Remover ícone?', `“${icon.name}” será apagado deste navegador.`, 'Remover');
    if (!ok) return;
    try {
      await DB.del('icons', id);
      state.icons = state.icons.filter(i => i.id !== id);
      forgetIcon(id);
      if (state.activeIconId === id) state.activeIconId = state.icons.length ? state.icons[state.icons.length - 1].id : null;
      setActiveIcon(state.activeIconId);
    } catch (err) { storageError(err); }
  }

  /* ---------- Editor de enquadramento (arrastar + zoom) ---------- */
  const cropper = { icon: null, src: null, crop: null, drag: null };

  async function openCropper(icon) {
    const card = $('#cropperCard');
    card.hidden = !icon;
    cropper.icon = icon;
    if (!icon) return;
    cropper.crop = { ...icon.crop };
    try { cropper.src = await iconSource(icon); } catch (e) { toast('Não foi possível abrir o ícone.', 'error'); return; }
    if (cropper.icon !== icon) return;
    cropper.crop = clampCrop(cropper.crop, cropper.src.width, cropper.src.height);
    $('#cropZoom').value = cropper.crop.z;
    $('#cropStatus').textContent = '';
    drawCropper();
  }

  function drawCropper() {
    const c = $('#cropCanvas');
    const ctx = c.getContext('2d');
    const S = c.width;
    ctx.clearRect(0, 0, S, S);
    if (!cropper.src) return;
    drawCrop(ctx, cropper.src.img, cropper.src.width, cropper.src.height, cropper.crop, S);
    // escurece fora do círculo (o que o X exibe é só o círculo)
    ctx.save();
    ctx.fillStyle = 'rgba(0,0,0,.55)';
    ctx.beginPath();
    ctx.rect(0, 0, S, S);
    ctx.arc(S / 2, S / 2, S / 2 - 2, 0, Math.PI * 2, true);
    ctx.fill('evenodd');
    ctx.strokeStyle = 'rgba(255,255,255,.9)';
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.arc(S / 2, S / 2, S / 2 - 2, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();
  }

  function setCrop(c) {
    if (!cropper.src) return;
    cropper.crop = clampCrop(c, cropper.src.width, cropper.src.height);
    $('#cropZoom').value = cropper.crop.z;
    drawCropper();
    $('#cropStatus').textContent = '';
    saveCrop();
  }

  const saveCrop = debounce(async () => {
    const icon = cropper.icon;
    if (!icon) return;
    icon.crop = { ...cropper.crop };
    try {
      await DB.put('icons', icon);
      $('#cropStatus').textContent = 'Enquadramento salvo.';
    } catch (e) { storageError(e); }
    renderIcons();
    refreshRanking();
  }, 400);

  function setupCropper() {
    const c = $('#cropCanvas');
    c.addEventListener('pointerdown', e => {
      if (!cropper.src) return;
      c.setPointerCapture(e.pointerId);
      cropper.drag = { x: e.clientX, y: e.clientY, crop: { ...cropper.crop } };
      c.classList.add('is-dragging');
    });
    c.addEventListener('pointermove', e => {
      const d = cropper.drag;
      if (!d) return;
      const rect = c.getBoundingClientRect();
      const { width: w, height: h } = cropper.src;
      const side = Math.min(w, h) / d.crop.z;
      const k = side / rect.width; // pixels da imagem por pixel de tela
      setCrop({ z: d.crop.z, cx: d.crop.cx - (e.clientX - d.x) * k / w, cy: d.crop.cy - (e.clientY - d.y) * k / h });
    });
    const end = () => { cropper.drag = null; c.classList.remove('is-dragging'); };
    c.addEventListener('pointerup', end);
    c.addEventListener('pointercancel', end);
    c.addEventListener('wheel', e => {
      if (!cropper.src) return;
      e.preventDefault();
      setCrop({ ...cropper.crop, z: cropper.crop.z * Math.exp(-e.deltaY * 0.0015) });
    }, { passive: false });
    c.addEventListener('keydown', e => {
      if (!cropper.src) return;
      const step = 0.04 / cropper.crop.z;
      const map = {
        ArrowLeft: { cx: -step }, ArrowRight: { cx: step }, ArrowUp: { cy: -step }, ArrowDown: { cy: step },
      };
      if (map[e.key]) {
        e.preventDefault();
        setCrop({ ...cropper.crop, cx: cropper.crop.cx + (map[e.key].cx || 0), cy: cropper.crop.cy + (map[e.key].cy || 0) });
      } else if (e.key === '+' || e.key === '=') {
        e.preventDefault(); setCrop({ ...cropper.crop, z: cropper.crop.z * 1.1 });
      } else if (e.key === '-' || e.key === '_') {
        e.preventDefault(); setCrop({ ...cropper.crop, z: cropper.crop.z / 1.1 });
      }
    });
    $('#cropZoom').addEventListener('input', e => setCrop({ ...cropper.crop, z: Number(e.target.value) }));
    $('#cropReset').addEventListener('click', () => setCrop({ z: 1, cx: 0.5, cy: 0.5 }));
  }

  /* ===================================================================
   * Análise em lotes (requestIdleCallback) com barra de progresso
   * Resultados ficam em cache por hash (memória + IndexedDB).
   * =================================================================== */
  const hKey = h => `h${A.VERSION}:${h.id}`;
  const iKey = i => `i${A.VERSION}:${i.id}:${cropKey(i.crop)}`;

  async function analyzeHeaderRec(h) {
    const src = await loadImage(h.blob);
    try { return A.analyzeHeader(src.img, src.width, src.height); } finally { src.close(); }
  }
  async function analyzeIconRec(i) {
    const r = await iconRender(i);
    return A.analyzeIcon(r.canvas, ICON_RENDER, ICON_RENDER);
  }

  function showProgress(done, total) {
    const el = $('#progress');
    el.hidden = false;
    const pct = total ? Math.round(100 * done / total) : 0;
    $('#progressBar i').style.width = pct + '%';
    $('#progressBar').setAttribute('aria-valuenow', String(pct));
    $('#progressText').textContent = `${done} de ${total}`;
  }

  let analysisChain = Promise.resolve();
  function ensureAnalyses() {
    analysisChain = analysisChain.then(runAnalyses).catch(e => {
      console.error(e);
      toast('Erro ao analisar as imagens: ' + e.message, 'error');
    });
    return analysisChain;
  }

  async function runAnalyses() {
    const jobs = [];
    for (const h of state.headers) {
      if (!analysisCache.has(hKey(h))) jobs.push({ key: hKey(h), label: h.name, run: () => analyzeHeaderRec(h) });
    }
    for (const i of state.icons) {
      if (!analysisCache.has(iKey(i))) jobs.push({ key: iKey(i), label: i.name, run: () => analyzeIconRec(i) });
    }
    if (!jobs.length) return;
    showProgress(0, jobs.length);
    for (let k = 0; k < jobs.length; k++) {
      await idle(); // cede o thread entre imagens: a interface continua responsiva
      const job = jobs[k];
      try {
        const data = await job.run();
        analysisCache.set(job.key, data);
        DB.put('analysis', { id: job.key, data }).catch(() => {});
      } catch (e) {
        console.warn(e);
        toast(`Não foi possível analisar “${job.label}”.`, 'error');
      }
      showProgress(k + 1, jobs.length);
    }
    setTimeout(() => { $('#progress').hidden = true; }, 400);
  }

  /* ===================================================================
   * Mockup do perfil (DOM) — mesma geometria de Analysis.LAYOUTS
   * =================================================================== */
  function buildMock(hUrl, iUrl, label) {
    const s = state.settings;
    const L = A.LAYOUTS[s.view];
    const m = document.createElement('div');
    m.className = `mock mock--${s.view} mock--${s.mockTheme}`;
    m.style.setProperty('--base', L.baseWidth);
    m.style.setProperty('--av', L.avatar);
    m.style.setProperty('--ov', L.overlap);
    m.style.setProperty('--bw', L.border * L.baseWidth);
    m.setAttribute('role', 'img');
    m.setAttribute('aria-label', label);
    m.innerHTML = `
      <div class="mock-in">
        <div class="mock-bar"><span class="mock-back">←</span><span class="mock-bar-text"><b class="mb-name"></b><small>1.234 posts</small></span></div>
        <div class="mock-banner"><img alt="" loading="lazy" decoding="async"></div>
        <div class="mock-row">
          <div class="mock-avatar"><img alt="" decoding="async"></div>
          <span class="mock-edit">Editar perfil</span>
        </div>
        <div class="mock-info">
          <div class="mock-name"></div>
          <div class="mock-handle"></div>
          <p class="mock-bio"></p>
          <div class="mock-meta">Entrou em março de 2019</div>
          <div class="mock-follow"><span><b>312</b> Seguindo</span><span><b>1.024</b> Seguidores</span></div>
        </div>
        <div class="mock-tabs"><span class="on">Posts</span><span>Respostas</span><span>Destaques</span><span>Mídia</span></div>
      </div>`;
    $('.mock-banner img', m).src = hUrl;
    $('.mock-avatar img', m).src = iUrl;
    $('.mb-name', m).textContent = s.name || 'Seu Nome';
    $('.mock-name', m).textContent = s.name || 'Seu Nome';
    $('.mock-handle', m).textContent = '@' + (s.handle || 'seuusuario');
    $('.mock-bio', m).textContent = s.bio;
    return m;
  }

  /* ---------- Exportação em PNG (redesenho em canvas, 2×) ---------- */
  function wrapText(ctx, text, maxW) {
    const lines = [];
    for (const para of String(text || '').split('\n')) {
      let line = '';
      for (const word of para.split(/\s+/).filter(Boolean)) {
        const test = line ? line + ' ' + word : word;
        if (ctx.measureText(test).width > maxW && line) { lines.push(line); line = word; }
        else line = test;
      }
      lines.push(line);
    }
    return lines.filter((l, i, arr) => l || i < arr.length - 1);
  }

  async function downloadMock(p) {
    const s = state.settings;
    const L = A.LAYOUTS[s.view];
    const scale = 2;
    const W = L.baseWidth * scale, u = scale;
    const dark = s.mockTheme === 'dark';
    const col = dark
      ? { bg: '#000000', text: '#e7e9ea', muted: '#71767b', line: '#2f3336', btn: '#536471' }
      : { bg: '#ffffff', text: '#0f1419', muted: '#536471', line: '#eff3f4', btn: '#cfd9de' };

    const [hsrc, ir] = await Promise.all([loadImage(p.header.blob), iconRender(p.icon)]);
    try {
      const bannerH = W / 3, D = L.avatar * W, ov = L.overlap * W, pad = 16 * u;
      const meas = document.createElement('canvas').getContext('2d');
      meas.font = `400 ${15 * u}px ${FONT}`;
      const bio = wrapText(meas, s.bio, W - 2 * pad);

      // layout vertical (mesmas medidas do CSS do mockup)
      let y = bannerH + (D - ov) + 12 * u;
      const yName = y; y += 24 * u;
      const yHandle = y; y += 20 * u + 12 * u;
      const yBio = y; y += bio.length * 20 * u + (bio.length ? 12 * u : 0);
      const yMeta = y; y += 20 * u + 12 * u;
      const yFollow = y; y += 20 * u + 16 * u;
      const yTabs = y; y += 53 * u;
      const H = Math.ceil(y);

      const c = document.createElement('canvas');
      c.width = W; c.height = H;
      const ctx = c.getContext('2d');
      ctx.fillStyle = col.bg; ctx.fillRect(0, 0, W, H);
      ctx.imageSmoothingQuality = 'high';

      // header (cover 3:1)
      const r = A.coverRect(hsrc.width, hsrc.height, 3);
      ctx.drawImage(hsrc.img, r.sx, r.sy, r.sw, r.sh, 0, 0, W, bannerH);

      // avatar com borda da cor do fundo
      const cx = L.left * W + D / 2, cy = bannerH - ov + D / 2, bw = L.border * W;
      ctx.fillStyle = col.bg;
      ctx.beginPath(); ctx.arc(cx, cy, D / 2, 0, Math.PI * 2); ctx.fill();
      ctx.save();
      ctx.beginPath(); ctx.arc(cx, cy, D / 2 - bw, 0, Math.PI * 2); ctx.clip();
      ctx.drawImage(ir.canvas, cx - D / 2 + bw, cy - D / 2 + bw, D - 2 * bw, D - 2 * bw);
      ctx.restore();

      // botão "Editar perfil"
      ctx.textBaseline = 'middle';
      ctx.font = `700 ${15 * u}px ${FONT}`;
      const btnTxt = 'Editar perfil';
      const bwid = ctx.measureText(btnTxt).width + 32 * u, bh = 36 * u;
      const bx = W - pad - bwid, by = bannerH + 12 * u;
      ctx.strokeStyle = col.btn; ctx.lineWidth = u;
      ctx.beginPath();
      if (ctx.roundRect) ctx.roundRect(bx, by, bwid, bh, bh / 2); else ctx.rect(bx, by, bwid, bh);
      ctx.stroke();
      ctx.fillStyle = col.text; ctx.textAlign = 'center';
      ctx.fillText(btnTxt, bx + bwid / 2, by + bh / 2);

      // textos
      ctx.textAlign = 'left'; ctx.textBaseline = 'top';
      ctx.fillStyle = col.text; ctx.font = `800 ${20 * u}px ${FONT}`;
      ctx.fillText(s.name || 'Seu Nome', pad, yName);
      ctx.fillStyle = col.muted; ctx.font = `400 ${15 * u}px ${FONT}`;
      ctx.fillText('@' + (s.handle || 'seuusuario'), pad, yHandle);
      ctx.fillStyle = col.text;
      bio.forEach((line, i) => ctx.fillText(line, pad, yBio + i * 20 * u));
      ctx.fillStyle = col.muted;
      ctx.fillText('Entrou em março de 2019', pad, yMeta);
      let fx = pad;
      for (const [num, lbl] of [['312', ' Seguindo'], ['1.024', ' Seguidores']]) {
        ctx.font = `700 ${15 * u}px ${FONT}`; ctx.fillStyle = col.text;
        ctx.fillText(num, fx, yFollow); fx += ctx.measureText(num).width;
        ctx.font = `400 ${15 * u}px ${FONT}`; ctx.fillStyle = col.muted;
        ctx.fillText(lbl, fx, yFollow); fx += ctx.measureText(lbl).width + 20 * u;
      }

      // abas
      const tabs = ['Posts', 'Respostas', 'Destaques', 'Mídia'];
      const tw = W / tabs.length;
      ctx.font = `700 ${15 * u}px ${FONT}`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      tabs.forEach((t, i) => {
        ctx.fillStyle = i === 0 ? col.text : col.muted;
        ctx.fillText(t, tw * i + tw / 2, yTabs + 26 * u);
      });
      ctx.font = `700 ${15 * u}px ${FONT}`;
      const ulw = ctx.measureText('Posts').width;
      ctx.fillStyle = col.text;
      ctx.fillRect(tw / 2 - ulw / 2, yTabs + 49 * u, ulw, 4 * u);
      ctx.fillStyle = col.line;
      ctx.fillRect(0, H - u, W, u);

      const blob = await canvasToBlob(c, 'image/png');
      const a = document.createElement('a');
      const base = s => s.replace(/\.[a-z0-9]+$/i, '').replace(/[^\w-]+/g, '_').slice(0, 40);
      a.download = `mockup-${p.rank}-${base(p.header.name)}-${base(p.icon.name)}-${s.view}-${s.mockTheme}.png`;
      a.href = URL.createObjectURL(blob);
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 4000);
    } finally { hsrc.close(); }
  }

  /* ===================================================================
   * PASSO 3 — Ranking
   * =================================================================== */
  let rankLimit = PAGE_SIZE;
  let lastPairs = [];
  let renderToken = 0;
  const cardCache = new Map();
  let cardSig = '';

  function rankedIcons() {
    if (state.settings.allIcons) return state.icons;
    const a = activeIcon();
    return a ? [a] : [];
  }

  function computePairs() {
    const s = state.settings;
    const out = [];
    for (const h of state.headers) {
      const Ha = analysisCache.get(hKey(h));
      if (!Ha) continue;
      for (const i of rankedIcons()) {
        const Ia = analysisCache.get(iKey(i));
        if (!Ia) continue;
        const r = A.scorePair(Ha, Ia, s.view);
        out.push({
          key: `${h.id}|${i.id}`, header: h, icon: i, Ha, Ia,
          scores: r.scores, meta: r.meta, total: A.combine(r.scores, s.weights),
        });
      }
    }
    const by = s.sortBy;
    out.sort((a, b) => by === 'total'
      ? (b.total - a.total)
      : (b.scores[by] - a.scores[by]) || (b.total - a.total));
    out.forEach((p, i) => { p.rank = i + 1; });
    return out;
  }

  function showRankEmpty(html) {
    const el = $('#rankEmpty');
    el.hidden = false;
    el.innerHTML = html;
    $('#ranking').replaceChildren();
    $('#showMore').hidden = true;
    $('#rankSummary').textContent = '';
  }

  async function renderRanking() {
    const token = ++renderToken;
    const s = state.settings;
    if (!state.headers.length) {
      return showRankEmpty(`<div class="empty-art" aria-hidden="true">🖼️</div><h2>Faltam headers</h2>
        <p>Adicione pelo menos uma header para montar o ranking.</p>
        <button type="button" class="btn btn-primary" data-goto="1">Ir para Headers</button>`);
    }
    if (!state.icons.length) {
      return showRankEmpty(`<div class="empty-art" aria-hidden="true">🙂</div><h2>Falta a foto de perfil</h2>
        <p>Envie um ícone para ver como ele fica com cada header.</p>
        <button type="button" class="btn btn-primary" data-goto="2">Ir para Ícone</button>`);
    }
    const pairs = computePairs();
    lastPairs = pairs;
    updateCounts();
    if (!pairs.length) {
      return showRankEmpty(`<div class="spinner" aria-hidden="true"></div><h2>Analisando imagens…</h2><p>O ranking aparece assim que a análise terminar.</p>`);
    }
    let shown = pairs;
    if (s.onlyFav) shown = pairs.filter(p => state.favorites.has(p.key));
    if (!shown.length) {
      return showRankEmpty(`<div class="empty-art" aria-hidden="true">☆</div><h2>Nenhum favorito ainda</h2>
        <p>Clique na estrela de uma combinação para favoritá-la, ou desmarque “Só favoritos”.</p>`);
    }
    $('#rankEmpty').hidden = true;

    const sig = [s.view, s.mockTheme, s.name, s.handle, s.bio].join('\u0001');
    if (sig !== cardSig) { cardCache.clear(); cardSig = sig; }

    const slice = shown.slice(0, rankLimit);
    const urls = new Map();
    await Promise.all([...new Set(slice.map(p => p.icon))].map(async i => {
      urls.set(i.id, (await iconRender(i)).url);
    }));
    if (token !== renderToken) return; // outro render começou enquanto esperávamos

    const frag = document.createDocumentFragment();
    for (const p of slice) {
      const ck = `${p.key}|${cropKey(p.icon.crop)}`;
      let card = cardCache.get(ck);
      if (!card) { card = createCard(p, urls.get(p.icon.id)); cardCache.set(ck, card); }
      updateCard(card, p);
      frag.appendChild(card);
    }
    $('#ranking').replaceChildren(frag);
    $('#showMore').hidden = shown.length <= rankLimit;
    $('#showMore').textContent = `Mostrar mais (${shown.length - slice.length} restantes)`;
    const sortLbl = s.sortBy === 'total' ? 'nota final' : A.CRITERIA.find(c => c.key === s.sortBy).short.toLowerCase();
    $('#rankSummary').textContent =
      `${pairs.length} combinaç${pairs.length > 1 ? 'ões' : 'ão'} · ordenado por ${sortLbl} · layout ${A.LAYOUTS[s.view].label.toLowerCase()}`;
  }

  function createCard(p, iUrl) {
    const li = document.createElement('li');
    li.className = 'card';
    li.dataset.key = p.key;
    li.innerHTML = `
      <div class="card-top">
        <span class="rank"></span>
        <span class="top-badge" hidden></span>
        <div class="score"><span class="score-num"></span><span class="score-max">/100</span></div>
      </div>
      <div class="card-mock"></div>
      <p class="why"></p>
      <ul class="bars"></ul>
      <div class="palettes">
        <span class="pal-label">Paletas</span>
        <span class="pal" data-pal="h" aria-label="Paleta da header"></span>
        <span class="pal-x" aria-hidden="true">+</span>
        <span class="pal" data-pal="i" aria-label="Paleta do ícone"></span>
      </div>
      <div class="card-foot">
        <span class="pair-names"></span>
        <div class="card-actions">
          <button type="button" class="btn-icon fav" data-act="fav"></button>
          <button type="button" class="btn btn-ghost btn-sm" data-act="png">
            <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path fill="currentColor" d="M12 16 7 11l1.4-1.4 2.6 2.6V4h2v8.2l2.6-2.6L17 11l-5 5Zm-7 4v-2h14v2H5Z"/></svg>
            PNG
          </button>
        </div>
      </div>`;
    $('.card-mock', li).appendChild(buildMock(headerUrl(p.header), iUrl,
      `Pré-visualização do perfil com a header ${p.header.name} e o ícone ${p.icon.name}`));
    const bars = $('.bars', li);
    for (const c of A.CRITERIA) {
      const b = document.createElement('li');
      b.dataset.key = c.key;
      b.innerHTML = `<span class="bar-label"></span><span class="bar" role="img"><i></i></span><span class="bar-val"></span>`;
      $('.bar-label', b).textContent = c.short;
      bars.appendChild(b);
    }
    for (const [sel, pal] of [['[data-pal="h"]', p.Ha.palette], ['[data-pal="i"]', p.Ia.palette]]) {
      const box = $(sel, li);
      for (const col of pal.slice(0, 5)) {
        const sw = document.createElement('i');
        sw.style.background = col.hex;
        sw.style.flexGrow = String(Math.max(0.15, col.w));
        sw.title = `${col.hex} · ${Math.round(col.w * 100)}%`;
        box.appendChild(sw);
      }
    }
    const names = $('.pair-names', li);
    names.textContent = `${p.header.name} + ${p.icon.name}`;
    names.title = names.textContent;
    return li;
  }

  function scoreColor(v) { return `hsl(${Math.round(v * 1.2)}, 72%, 45%)`; }

  function updateCard(li, p) {
    const s = state.settings;
    li.classList.remove('top1', 'top2', 'top3');
    if (p.rank <= 3) li.classList.add('top' + p.rank);
    $('.rank', li).textContent = `#${p.rank}`;
    const badge = $('.top-badge', li);
    badge.hidden = p.rank > 3;
    badge.textContent = ['', '1º lugar', '2º lugar', '3º lugar'][p.rank] || '';
    const num = $('.score-num', li);
    num.textContent = p.total;
    num.style.color = scoreColor(p.total);
    $('.score', li).setAttribute('aria-label', `Nota ${p.total} de 100`);
    $('.why', li).textContent = A.explain(p.scores, p.meta, s.weights);
    for (const b of $$('.bars > li', li)) {
      const k = b.dataset.key;
      const v = Math.round(p.scores[k] * 100);
      const c = A.CRITERIA.find(x => x.key === k);
      $('.bar i', b).style.width = v + '%';
      $('.bar i', b).style.background = scoreColor(v);
      $('.bar', b).setAttribute('aria-label', `${c.label}: ${v} de 100`);
      $('.bar-val', b).textContent = v;
      b.classList.toggle('is-sort', s.sortBy === k);
      b.classList.toggle('is-off', !(Number(s.weights[k]) > 0));
    }
    const fav = state.favorites.has(p.key);
    const fb = $('.fav', li);
    fb.textContent = fav ? '★' : '☆';
    fb.classList.toggle('is-on', fav);
    fb.setAttribute('aria-pressed', String(fav));
    fb.setAttribute('aria-label', fav ? 'Remover dos favoritos' : 'Favoritar combinação');
    fb.title = fb.getAttribute('aria-label');
  }

  async function onRankingClick(e) {
    const btn = e.target.closest('button[data-act]');
    if (!btn) return;
    const key = btn.closest('.card').dataset.key;
    const p = lastPairs.find(x => x.key === key);
    if (!p) return;
    if (btn.dataset.act === 'fav') {
      try {
        if (state.favorites.has(key)) { state.favorites.delete(key); await DB.del('favorites', key); }
        else { state.favorites.add(key); await DB.put('favorites', { id: key, added: Date.now() }); }
      } catch (err) { storageError(err); }
      renderRanking();
    } else if (btn.dataset.act === 'png') {
      btn.disabled = true;
      try { await downloadMock(p); } catch (err) { toast('Não foi possível gerar o PNG: ' + err.message, 'error'); }
      btn.disabled = false;
    }
  }

  /** Recalcula o que faltar e redesenha o ranking (se estiver visível). */
  async function refreshRanking() {
    updateCounts();
    if (state.step === 3) renderRanking(); // mostra o que já existe (ou o aviso de análise)
    await ensureAnalyses();
    if (state.step === 3) renderRanking();
    else updateCounts();
  }

  let rafPending = false;
  function scheduleRender() {
    if (rafPending) return;
    rafPending = true;
    requestAnimationFrame(() => { rafPending = false; renderRanking(); });
  }

  /* ---------- Controles do ranking ---------- */
  function renderWeights() {
    const box = $('#weights');
    box.replaceChildren();
    for (const c of A.CRITERIA) {
      const id = 'w-' + c.key;
      const wrap = document.createElement('div');
      wrap.className = 'weight';
      wrap.innerHTML = `
        <div class="weight-top"><label for="${id}"></label><output for="${id}"></output></div>
        <input type="range" id="${id}" min="0" max="100" step="1">
        <p class="weight-desc"></p>`;
      $('label', wrap).textContent = c.label;
      $('.weight-desc', wrap).textContent = c.desc;
      const input = $('input', wrap);
      input.value = state.settings.weights[c.key];
      input.addEventListener('input', () => {
        state.settings.weights[c.key] = Number(input.value);
        updateWeightOutputs();
        saveSettings();
        scheduleRender();
      });
      box.appendChild(wrap);
    }
    updateWeightOutputs();
  }

  function updateWeightOutputs() {
    const w = state.settings.weights;
    const total = A.CRITERIA.reduce((s, c) => s + (Number(w[c.key]) || 0), 0);
    for (const c of A.CRITERIA) {
      const v = Number(w[c.key]) || 0;
      const pct = total ? Math.round(100 * v / total) : 20;
      const out = $(`#weights output[for="w-${c.key}"]`);
      out.textContent = `${v} · ${pct}%`;
      $(`#w-${c.key}`).setAttribute('aria-valuetext', `${v}, ${pct}% do total`);
    }
  }

  function applySettingsToControls() {
    const s = state.settings;
    $(`#view-${s.view}`).checked = true;
    $(s.mockTheme === 'light' ? '#mt-light' : '#mt-dark').checked = true;
    $('#sortBy').value = s.sortBy;
    $('#onlyFav').checked = s.onlyFav;
    $('#allIcons').checked = s.allIcons;
    $('#pfName').value = s.name;
    $('#pfHandle').value = s.handle;
    $('#pfBio').value = s.bio;
  }

  const saveSettings = debounce(() => {
    DB.put('settings', { id: 'prefs', value: { ...state.settings, activeIconId: state.activeIconId } }).catch(() => {});
  }, 300);

  function setupRankControls() {
    const sel = $('#sortBy');
    sel.appendChild(new Option('Nota final', 'total'));
    for (const c of A.CRITERIA) sel.appendChild(new Option(c.label, c.key));

    const s = () => state.settings;
    $$('input[name="view"]').forEach(r => r.addEventListener('change', () => {
      s().view = r.value; saveSettings(); renderRanking();
    }));
    $$('input[name="mockTheme"]').forEach(r => r.addEventListener('change', () => {
      s().mockTheme = r.value; saveSettings(); renderRanking();
    }));
    sel.addEventListener('change', () => { s().sortBy = sel.value; saveSettings(); renderRanking(); });
    $('#onlyFav').addEventListener('change', e => { s().onlyFav = e.target.checked; saveSettings(); renderRanking(); });
    $('#allIcons').addEventListener('change', e => { s().allIcons = e.target.checked; saveSettings(); refreshRanking(); });
    $('#resetWeights').addEventListener('click', () => {
      s().weights = DEFAULT_SETTINGS().weights;
      renderWeights(); saveSettings(); renderRanking();
    });
    const profileChanged = debounce(() => { saveSettings(); renderRanking(); }, 250);
    $('#pfName').addEventListener('input', e => { s().name = e.target.value; profileChanged(); });
    $('#pfHandle').addEventListener('input', e => {
      const v = e.target.value.replace(/^@+/, '').replace(/[^\w]/g, '');
      if (v !== e.target.value) e.target.value = v;
      s().handle = v; profileChanged();
    });
    $('#pfBio').addEventListener('input', e => { s().bio = e.target.value; profileChanged(); });
    $('#showMore').addEventListener('click', () => { rankLimit += PAGE_SIZE; renderRanking(); });
    $('#ranking').addEventListener('click', onRankingClick);
  }

  /* ===================================================================
   * Passos (abas) e tema
   * =================================================================== */
  function updateCounts() {
    $('#countHeaders').textContent = state.headers.length;
    $('#countIcons').textContent = state.icons.length;
    $('#countPairs').textContent = state.headers.length * rankedIcons().length;
  }

  function goto(n, focus = true) {
    state.step = n;
    for (const t of $$('.step')) {
      const on = Number(t.dataset.step) === n;
      t.setAttribute('aria-selected', String(on));
      t.tabIndex = on ? 0 : -1;
    }
    for (let i = 1; i <= 3; i++) $(`#step-${i}`).hidden = i !== n;
    if (n === 3) { rankLimit = PAGE_SIZE; refreshRanking(); }
    if (focus) $(`#step-${n} h1`).focus({ preventScroll: true });
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  function setupStepper() {
    const tabs = $$('.step');
    tabs.forEach(t => t.addEventListener('click', () => goto(Number(t.dataset.step))));
    $('.stepper-list').addEventListener('keydown', e => {
      const i = tabs.indexOf(document.activeElement);
      if (i < 0) return;
      let j = null;
      if (e.key === 'ArrowRight') j = (i + 1) % tabs.length;
      else if (e.key === 'ArrowLeft') j = (i - 1 + tabs.length) % tabs.length;
      else if (e.key === 'Home') j = 0;
      else if (e.key === 'End') j = tabs.length - 1;
      if (j === null) return;
      e.preventDefault();
      tabs[j].focus();
      goto(j + 1, false);
    });
    document.addEventListener('click', e => {
      const b = e.target.closest('[data-goto]');
      if (b) goto(Number(b.dataset.goto));
    });
    $$('.panel h1').forEach(h => { h.tabIndex = -1; });
  }

  function setupAppTheme() {
    const btn = $('#appThemeBtn');
    const label = () => {
      const dark = document.documentElement.dataset.theme === 'dark';
      $('#appThemeLabel').textContent = dark ? 'Escuro' : 'Claro';
      document.querySelector('meta[name="theme-color"]').content = dark ? '#000000' : '#ffffff';
    };
    btn.addEventListener('click', () => {
      const t = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
      document.documentElement.dataset.theme = t;
      try { localStorage.setItem('hm-theme', t); } catch (e) { /* ok */ }
      label();
    });
    label();
  }

  /* ===================================================================
   * Inicialização
   * =================================================================== */
  async function init() {
    setupAppTheme();
    setupStepper();
    setupCropper();
    setupRankControls();
    setupDropzone($('#headerDrop'), $('#headerInput'), addHeaderFiles);
    setupDropzone($('#iconDrop'), $('#iconInput'), addIconFiles);
    $('#headerGrid').addEventListener('click', onHeaderGridClick);
    $('#iconGrid').addEventListener('click', onIconGridClick);
    $('#clearHeadersBtn').addEventListener('click', clearHeaders);
    $('#cropAllBtn').addEventListener('click', cropAllHeaders);
    // impede que soltar um arquivo fora da área de upload abra a imagem na aba
    ['dragover', 'drop'].forEach(ev => window.addEventListener(ev, e => {
      if (!e.target.closest || !e.target.closest('.dropzone')) e.preventDefault();
    }));

    try {
      await DB.open();
    } catch (e) {
      toast('Não foi possível abrir o armazenamento local (IndexedDB). Em modo anônimo alguns navegadores bloqueiam esse recurso.', 'error', 0);
      return;
    }
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});

    try {
      const [headers, icons, favs, analyses, prefs] = await Promise.all(
        ['headers', 'icons', 'favorites', 'analysis', 'settings'].map(s => DB.all(s)));
      state.headers = headers.sort((a, b) => a.added - b.added);
      state.icons = icons.sort((a, b) => a.added - b.added);
      favs.forEach(f => state.favorites.add(f.id));
      analyses.forEach(a => { if (a.id.startsWith('h' + A.VERSION + ':') || a.id.startsWith('i' + A.VERSION + ':')) analysisCache.set(a.id, a.data); });
      const saved = prefs.find(p => p.id === 'prefs');
      if (saved) {
        const v = saved.value || {};
        const def = DEFAULT_SETTINGS();
        state.settings = { ...def, ...v, weights: { ...def.weights, ...(v.weights || {}) } };
        delete state.settings.activeIconId;
        state.activeIconId = v.activeIconId || null;
      }
      // limpa análises de versões antigas
      analyses.filter(a => !analysisCache.has(a.id)).forEach(a => DB.del('analysis', a.id).catch(() => {}));
    } catch (e) {
      toast('Erro ao carregar seus dados salvos: ' + e.message, 'error', 0);
    }

    if (!activeIcon()) state.activeIconId = state.icons.length ? state.icons[state.icons.length - 1].id : null;

    applySettingsToControls();
    renderWeights();
    renderHeaders();
    renderIcons();
    openCropper(activeIcon());
    goto(!state.headers.length ? 1 : (!state.icons.length ? 2 : 3), false);
  }

  init();
})();
