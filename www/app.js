/* Fold 8 Wallpapers — processamento 100% no navegador. */
'use strict';

// ---------- Resoluções (largura x altura em orientação de uso) ----------
const MODELS = {
  fold8: {
    label: 'Z Fold 8',
    slug: 'fold8',
    targets: [
      { id: 'inner', name: 'Tela interna (aberto)', w: 2448, h: 1848 },
      { id: 'cover', name: 'Tela externa (fechado)', w: 1248, h: 1972 },
      { id: '4k', name: '4K UHD', w: 3840, h: 2160, auto: true },
    ],
  },
  ultra: {
    label: 'Z Fold 8 Ultra',
    slug: 'fold8ultra',
    targets: [
      { id: 'inner', name: 'Tela interna (aberto)', w: 2256, h: 2504 },
      { id: 'cover', name: 'Tela externa (fechado)', w: 1080, h: 2520 },
      { id: '4k', name: '4K UHD', w: 3840, h: 2160, auto: true },
    ],
  },
};

// Tudo local (funciona offline e dentro do APK)
const LIB = {
  tf: 'vendor/tf.min.js',
  defaultModel: 'vendor/default-model.min.js',
  upscaler: 'vendor/upscaler.min.js',
  modelDef: (kind, s) => `vendor/models/esrgan-${kind}/x${s}/def.min.js`,
  modelJson: (kind, s) => new URL(`vendor/models/esrgan-${kind}/x${s}/model.json`, location.href).href,
  modelGlobal: (kind, s) => `ESRGAN${kind === 'slim' ? 'Slim' : 'Medium'}${s}x`,
};

// Ponte nativa (presente só no APK Android)
const NATIVE = window.AndroidBridge || null;

// Limites de memória (WebView de celular cai se passar disso)
const MAX_SRC_PIXELS = 16e6;    // imagem de origem (ex.: 4900×3260)
const MAX_AI_OUT_PIXELS = 16e6; // imagem ampliada pela IA
const PREVIEW_MAX = 1600;       // lado maior da cópia usada nas prévias
const AI_TILE = 128;            // bloco processado pela IA por vez
const AI_PAD = 8;               // sobreposição entre blocos (evita costuras)
const AI_MIN_GAIN = 1.4;       // abaixo disso, Lanczos já basta

// ---------- Estado ----------
const state = {
  src: null,        // { canvas, w, h, name }
  model: 'fold8',
  ai: 'medium',
  sharp: 60,
  vivid: 5,
  fmt: 'png',
  views: {},        // por target id
  results: [],
  busy: false,
};

const $ = (s, el = document) => el.querySelector(s);
const CTX_FILTER = 'filter' in CanvasRenderingContext2D.prototype;
if (NATIVE) {
  document.documentElement.classList.add('native');
  $('#zipBtn').textContent = 'Salvar todas na galeria';
}
const picaInst = window.pica ? window.pica({ features: ['js', 'wasm', 'ww'] }) : null;

// ---------- Utilidades ----------
function makeCanvas(w, h) {
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(w));
  c.height = Math.max(1, Math.round(h));
  return c;
}
// Libera a memória de canvases temporários imediatamente (GC do celular é lento)
function free(...cs) {
  for (const c of cs) if (c) { c.width = 0; c.height = 0; }
}
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const nextFrame = () => new Promise(r => requestAnimationFrame(() => r()));

function loadScript(url) {
  return new Promise((resolve, reject) => {
    if (document.querySelector(`script[src="${url}"]`)) return resolve();
    const s = document.createElement('script');
    s.src = url;
    s.onload = () => resolve();
    s.onerror = () => reject(new Error('Falha ao carregar ' + url));
    document.head.appendChild(s);
  });
}

function fmtBytes(n) {
  return n > 1e6 ? (n / 1e6).toFixed(1) + ' MB' : Math.round(n / 1e3) + ' KB';
}

async function resizeHQ(from, to, unsharp = 0) {
  if (picaInst) {
    await picaInst.resize(from, to, {
      filter: 'lanczos3',
      unsharpAmount: unsharp,
      unsharpRadius: 0.6,
      unsharpThreshold: 1,
    });
  } else {
    // fallback: redução em etapas
    const ctx = to.getContext('2d');
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(from, 0, 0, to.width, to.height);
  }
  return to;
}

// ---------- Geometria ----------
function targetDims(t) {
  const v = state.views[t.id];
  return v.rotated ? { w: t.h, h: t.w } : { w: t.w, h: t.h };
}

// Recorte (em px da imagem original) para o modo "preencher"
function cropFor(t) {
  const { w: iw, h: ih } = state.src;
  const { w: tw, h: th } = targetDims(t);
  const v = state.views[t.id];
  const A = tw / th;
  let cw, ch;
  if (iw / ih > A) { ch = ih; cw = ih * A; } else { cw = iw; ch = iw / A; }
  cw /= v.zoom; ch /= v.zoom;
  const cx = clamp(v.cx * iw, cw / 2, iw - cw / 2);
  const cy = clamp(v.cy * ih, ch / 2, ih - ch / 2);
  v.cx = cx / iw; v.cy = cy / ih;
  return { sx: cx - cw / 2, sy: cy - ch / 2, sw: cw, sh: ch };
}

// Fator de ampliação necessário (px de saída / px da origem)
function neededScale(t) {
  const { w: tw, h: th } = targetDims(t);
  const v = state.views[t.id];
  if (v.mode === 'fit') return Math.min(tw / state.src.w, th / state.src.h);
  return tw / cropFor(t).sw;
}

// ---------- Upload ----------
const drop = $('#drop');
const fileInput = $('#file');

// No APK a foto é escolhida e reduzida pelo Android (suporta HEIC e fotos de 200 MP)
function pickImage() {
  if (state.busy) return;
  if (NATIVE && NATIVE.pickImage) NATIVE.pickImage();
  else fileInput.click();
}
window.nativeImageLoading = () => {
  drop.querySelector('strong').textContent = 'Abrindo imagem…';
  $('#srcDims').textContent = 'Abrindo imagem…';
};
drop.addEventListener('click', pickImage);
drop.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') pickImage(); });
$('#changeBtn').addEventListener('click', pickImage);
fileInput.addEventListener('change', () => fileInput.files[0] && loadFile(fileInput.files[0]));
['dragenter', 'dragover'].forEach(ev => document.addEventListener(ev, e => { e.preventDefault(); drop.classList.add('over'); }));
['dragleave', 'drop'].forEach(ev => document.addEventListener(ev, e => { e.preventDefault(); drop.classList.remove('over'); }));
document.addEventListener('drop', e => {
  const f = [...(e.dataTransfer?.files || [])].find(f => f.type.startsWith('image/'));
  if (f) loadFile(f);
});
document.addEventListener('paste', e => {
  const item = [...(e.clipboardData?.items || [])].find(i => i.type.startsWith('image/'));
  if (item) loadFile(item.getAsFile());
});

// Imagem compartilhada pela Galeria (APK: "Compartilhar → Fold 8 Wallpapers")
window.loadSharedUrl = async (url, name, origW, origH) => {
  try {
    const blob = await (await fetch(url)).blob();
    const ext = (blob.type.split('/')[1] || 'jpg').replace('jpeg', 'jpg');
    loadFile(new File([blob], name || `imagem.${ext}`, { type: blob.type }), origW, origH);
  } catch (e) {
    console.error(e);
    alert('Não consegui abrir essa imagem.');
  }
};

async function decodeImage(file) {
  try {
    return await createImageBitmap(file, { imageOrientation: 'from-image' });
  } catch {
    const url = URL.createObjectURL(file);
    try {
      const img = new Image();
      img.decoding = 'async';
      img.src = url;
      await img.decode();
      return img;
    } finally {
      setTimeout(() => URL.revokeObjectURL(url), 5000);
    }
  }
}

async function loadFile(file, origW, origH) {
  if (state.busy) return;
  let bmp;
  try {
    bmp = await decodeImage(file);
  } catch {
    alert('Não consegui abrir essa imagem. Se for HEIC, converta para JPG primeiro.');
    return;
  }
  let w = bmp.naturalWidth || bmp.width;
  let h = bmp.naturalHeight || bmp.height;
  let s = 1;
  if (w * h > MAX_SRC_PIXELS) s = Math.sqrt(MAX_SRC_PIXELS / (w * h));
  if (state.src) free(state.src.canvas, state.src.preview);
  const canvas = makeCanvas(w * s, h * s);
  canvas.getContext('2d').drawImage(bmp, 0, 0, canvas.width, canvas.height);
  if (bmp.close) bmp.close();

  // cópia pequena para prévias rápidas
  const ps = Math.min(1, PREVIEW_MAX / Math.max(canvas.width, canvas.height));
  const preview = makeCanvas(canvas.width * ps, canvas.height * ps);
  const pctx = preview.getContext('2d');
  pctx.imageSmoothingQuality = 'high';
  pctx.drawImage(canvas, 0, 0, preview.width, preview.height);

  state.src = { canvas, preview, w: canvas.width, h: canvas.height, name: file.name || 'imagem' };
  $('#thumb').src = preview.toDataURL('image/jpeg', 0.7);
  $('#srcName').textContent = state.src.name;
  const ow = origW || w, oh = origH || h;
  $('#srcDims').textContent = `${ow}×${oh}px` +
    (canvas.width !== ow ? ` (usando ${canvas.width}×${canvas.height})` : '');
  drop.querySelector('strong').textContent = 'Toque para escolher uma imagem';
  drop.hidden = true;
  $('#workspace').hidden = false;
  clearResults();
  resetViews();
  buildTargets();
}

// ---------- Configurações ----------
function bindSeg(id, key, onChange) {
  const seg = $(id);
  seg.addEventListener('click', e => {
    const b = e.target.closest('button');
    if (!b) return;
    seg.querySelectorAll('button').forEach(x => x.classList.toggle('on', x === b));
    state[key] = b.dataset.v;
    onChange && onChange();
  });
}
bindSeg('#modelSeg', 'model', () => { resetViews(); buildTargets(); clearResults(); });
bindSeg('#aiSeg', 'ai', () => refreshQuality());
bindSeg('#fmtSeg', 'fmt');
$('#sharp').addEventListener('input', e => { state.sharp = +e.target.value; $('#sharpVal').textContent = state.sharp; });
$('#vivid').addEventListener('input', e => { state.vivid = +e.target.value; $('#vividVal').textContent = state.vivid + '%'; });

function resetViews() {
  state.views = {};
  for (const t of MODELS[state.model].targets) {
    const landscapeSrc = state.src && state.src.w < state.src.h ? false : true;
    state.views[t.id] = {
      enabled: true,
      mode: 'cover',
      zoom: 1,
      cx: 0.5,
      cy: 0.5,
      rotated: t.auto ? !landscapeSrc : false,
    };
  }
}

// ---------- Cards de enquadramento ----------
const targetsEl = $('#targets');
const cards = {};

function buildTargets() {
  targetsEl.innerHTML = '';
  for (const t of MODELS[state.model].targets) {
    const node = $('#targetTpl').content.firstElementChild.cloneNode(true);
    const v = state.views[t.id];
    const canvas = $('.frame', node);
    cards[t.id] = { node, canvas, t };

    $('.t-name', node).textContent = t.name;
    $('.t-enabled', node).addEventListener('change', e => {
      v.enabled = e.target.checked;
      node.classList.toggle('disabled', !v.enabled);
    });
    const modeSeg = $('.t-mode', node);
    modeSeg.addEventListener('click', e => {
      const b = e.target.closest('button');
      if (!b) return;
      modeSeg.querySelectorAll('button').forEach(x => x.classList.toggle('on', x === b));
      v.mode = b.dataset.v;
      drawPreview(t);
    });
    const zoom = $('.t-zoom', node);
    zoom.addEventListener('input', () => { v.zoom = zoom.value / 100; drawPreview(t); });
    $('.t-rotate', node).addEventListener('click', () => { v.rotated = !v.rotated; drawPreview(t); });
    $('.t-reset', node).addEventListener('click', () => {
      v.zoom = 1; v.cx = 0.5; v.cy = 0.5; zoom.value = 100; drawPreview(t);
    });
    attachGestures(t, canvas, zoom);
    targetsEl.appendChild(node);
    drawPreview(t);
  }
}

function attachGestures(t, canvas, zoomInput) {
  const v = state.views[t.id];
  const pts = new Map();
  let lastDist = 0;

  canvas.addEventListener('pointerdown', e => {
    canvas.setPointerCapture(e.pointerId);
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pts.size === 2) lastDist = dist();
  });
  canvas.addEventListener('pointermove', e => {
    if (!pts.has(e.pointerId) || v.mode !== 'cover') return;
    const prev = pts.get(e.pointerId);
    const cur = { x: e.clientX, y: e.clientY };
    pts.set(e.pointerId, cur);
    if (pts.size === 1) {
      const c = cropFor(t);
      const k = c.sw / canvas.clientWidth;
      v.cx -= ((cur.x - prev.x) * k) / state.src.w;
      v.cy -= ((cur.y - prev.y) * k) / state.src.h;
      drawPreview(t);
    } else if (pts.size === 2) {
      const d = dist();
      if (lastDist) setZoom(v.zoom * (d / lastDist));
      lastDist = d;
    }
  });
  const up = e => { pts.delete(e.pointerId); lastDist = pts.size === 2 ? dist() : 0; };
  canvas.addEventListener('pointerup', up);
  canvas.addEventListener('pointercancel', up);
  canvas.addEventListener('wheel', e => {
    if (v.mode !== 'cover') return;
    e.preventDefault();
    setZoom(v.zoom * Math.exp(-e.deltaY * 0.0015));
  }, { passive: false });

  function dist() {
    const [a, b] = [...pts.values()];
    return Math.hypot(a.x - b.x, a.y - b.y);
  }
  function setZoom(z) {
    v.zoom = clamp(z, 1, 4);
    zoomInput.value = Math.round(v.zoom * 100);
    drawPreview(t);
  }
}

function drawPreview(t) {
  const card = cards[t.id];
  if (!card || !state.src) return;
  const { canvas, node } = card;
  const { w: tw, h: th } = targetDims(t);
  const v = state.views[t.id];
  const wrap = canvas.parentElement;
  const maxW = Math.max(120, (wrap.clientWidth || 240) - 20);
  const maxH = wrap.clientHeight ? wrap.clientHeight - 20 : 280;
  const s = Math.min(maxW / tw, maxH / th);
  const dw = Math.round(tw * s), dh = Math.round(th * s);
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  canvas.style.width = dw + 'px';
  canvas.style.height = dh + 'px';
  canvas.width = Math.round(dw * dpr);
  canvas.height = Math.round(dh * dpr);
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  const pv = state.src.preview;
  paint(ctx, pv, t, canvas.width, canvas.height, pv.width / state.src.w);

  $('.t-dims', node).textContent = `${tw} × ${th}`;
  $('.t-zoom', node).disabled = v.mode !== 'cover';
  updateQuality(t);
}

// Desenha um alvo num contexto (usado no preview e no fundo do modo "fit")
function paint(ctx, img, t, W, H, imgScale) {
  const v = state.views[t.id];
  ctx.clearRect(0, 0, W, H);
  if (v.mode === 'cover') {
    const c = cropFor(t);
    ctx.drawImage(img, c.sx * imgScale, c.sy * imgScale, c.sw * imgScale, c.sh * imgScale, 0, 0, W, H);
  } else {
    drawBlurBackground(ctx, img, W, H);
    const iw = img.width, ih = img.height;
    const s = Math.min(W / iw, H / ih);
    const fw = iw * s, fh = ih * s;
    ctx.drawImage(img, (W - fw) / 2, (H - fh) / 2, fw, fh);
  }
}

function drawBlurBackground(ctx, img, W, H) {
  // fundo: imagem em "cover", reduzida, desfocada e escurecida
  const small = makeCanvas(Math.max(8, W / 16), Math.max(8, H / 16));
  const sctx = small.getContext('2d');
  const iw = img.width, ih = img.height;
  const s = Math.max(small.width / iw, small.height / ih);
  sctx.drawImage(img, (small.width - iw * s) / 2, (small.height - ih * s) / 2, iw * s, ih * s);
  const blurred = makeCanvas(small.width, small.height);
  const bctx = blurred.getContext('2d');
  bctx.filter = 'blur(3px)';
  bctx.drawImage(small, 0, 0);
  bctx.filter = 'none';
  ctx.save();
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  // margem para esconder bordas do blur
  const m = Math.max(W, H) * 0.04;
  ctx.drawImage(blurred, -m, -m, W + 2 * m, H + 2 * m);
  ctx.fillStyle = 'rgba(0,0,0,.28)';
  ctx.fillRect(0, 0, W, H);
  ctx.restore();
  free(small, blurred);
}

function updateQuality(t) {
  const node = cards[t.id].node;
  const q = $('.t-quality', node);
  const need = neededScale(t);
  if (need <= 1) {
    q.innerHTML = `<span class="ok">● Resolução nativa suficiente</span>`;
  } else if (state.ai !== 'off' && need >= AI_MIN_GAIN) {
    q.innerHTML = `<span class="ok">● Ampliação ×${need.toFixed(1)} com IA</span>`;
  } else if (need < AI_MIN_GAIN) {
    q.innerHTML = `<span class="ok">● Ampliação leve ×${need.toFixed(2)} (Lanczos)</span>`;
  } else {
    q.innerHTML = `<span class="warn">● Ampliação ×${need.toFixed(1)} sem IA — pode ficar suave</span>`;
  }
}
function refreshQuality() {
  for (const t of MODELS[state.model].targets) if (cards[t.id]) updateQuality(t);
}

let resizeTimer;
window.addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => MODELS[state.model].targets.forEach(drawPreview), 150);
});

// ---------- Progresso ----------
function progress(pct, text) {
  $('#progress').hidden = false;
  $('#barFill').style.width = clamp(pct, 0, 100).toFixed(1) + '%';
  if (text) $('#progressText').textContent = text;
}

// ---------- IA (UpscalerJS + Real-ESRGAN) ----------
const upscalers = {};
async function getUpscaler(kind, s) {
  const key = kind + s;
  if (upscalers[key]) return upscalers[key];
  await loadScript(LIB.tf);
  await loadScript(LIB.defaultModel);
  await loadScript(LIB.upscaler);
  await loadScript(LIB.modelDef(kind, s));
  const modelDef = window[LIB.modelGlobal(kind, s)];
  if (!modelDef) throw new Error('Modelo de IA indisponível');
  await tf.ready();
  const up = new window.Upscaler({ model: { ...modelDef, path: LIB.modelJson(kind, s) } });
  upscalers[key] = up;
  return up;
}

// Amplia em blocos de tamanho fixo: memória constante e shaders reaproveitados.
async function aiUpscale(src, need, onProg) {
  const kind = state.ai;
  const s = need <= 2.3 ? 2 : need <= 3.4 ? 3 : 4;

  // reduz a entrada se a saída passaria do limite de memória
  let input = src;
  const maxIn = MAX_AI_OUT_PIXELS / (s * s);
  if (src.width * src.height > maxIn) {
    const k = Math.sqrt(maxIn / (src.width * src.height));
    input = makeCanvas(src.width * k, src.height * k);
    await resizeHQ(src, input, 0);
  }

  onProg(0, `Carregando modelo de IA (${kind === 'slim' ? 'rápido' : 'qualidade'}, ×${s})…`);
  const up = await getUpscaler(kind, s);

  const W = input.width, H = input.height;
  const TW = Math.min(W, AI_TILE + 2 * AI_PAD);
  const TH = Math.min(H, AI_TILE + 2 * AI_PAD);
  const out = makeCanvas(W * s, H * s);
  const octx = out.getContext('2d');
  const tileIn = makeCanvas(TW, TH);
  const tctx = tileIn.getContext('2d', { willReadFrequently: true });
  const tileOut = makeCanvas(1, 1);
  const cols = Math.ceil(W / AI_TILE), rows = Math.ceil(H / AI_TILE);
  const total = cols * rows;
  let n = 0;
  onProg(0, `Ampliando com IA ×${s} (${W}×${H} → ${W * s}×${H * s})…`);

  try {
    for (let ty = 0; ty < rows; ty++) {
      for (let tx = 0; tx < cols; tx++) {
        const x = tx * AI_TILE, y = ty * AI_TILE;
        const w = Math.min(AI_TILE, W - x), h = Math.min(AI_TILE, H - y);
        // janela de tamanho fixo com margem, deslocada para dentro da imagem
        const x0 = clamp(x - AI_PAD, 0, W - TW), y0 = clamp(y - AI_PAD, 0, H - TH);
        tctx.clearRect(0, 0, TW, TH);
        tctx.drawImage(input, x0, y0, TW, TH, 0, 0, TW, TH);

        const inT = tf.browser.fromPixels(tileIn);
        let res;
        try { res = await up.upscale(inT, { output: 'tensor' }); } finally { inT.dispose(); }
        const px = tf.tidy(() => {
          const r = res.rank === 4 ? res.squeeze([0]) : res;
          return r.slice([(y - y0) * s, (x - x0) * s, 0], [h * s, w * s, 3])
            .clipByValue(0, 255).round().toInt();
        });
        res.dispose();
        tileOut.width = w * s;
        tileOut.height = h * s;
        await tf.browser.toPixels(px, tileOut);
        px.dispose();
        octx.drawImage(tileOut, x * s, y * s);

        n++;
        onProg((n / total) * 100);
        if (n % 3 === 0) await new Promise(r => setTimeout(r, 0));
      }
    }
  } catch (e) {
    free(out);
    throw e;
  } finally {
    free(tileIn, tileOut);
    if (input !== src) free(input);
  }
  return out;
}

// ---------- Geração ----------
$('#genBtn').addEventListener('click', generate);

async function generate() {
  if (state.busy || !state.src) return;
  const targets = MODELS[state.model].targets.filter(t => state.views[t.id].enabled);
  if (!targets.length) return alert('Ative pelo menos uma tela.');
  state.busy = true;
  $('#genBtn').disabled = true;
  NATIVE?.keepAwake?.(true);
  clearResults();
  let master = null;

  try {
    const need = Math.max(...targets.map(neededScale));
    master = state.src.canvas;
    let note = '';

    // 1) Upscale com IA (uma vez, reaproveitado por todas as telas)
    if (state.ai !== 'off' && need >= AI_MIN_GAIN) {
      try {
        master = await aiUpscale(state.src.canvas, need, (p, txt) => progress(p * 0.7, txt));
        note = `IA ×${(master.width / state.src.w).toFixed(1)}`;
      } catch (err) {
        console.error(err);
        note = 'IA indisponível — usado Lanczos';
        master = state.src.canvas;
      }
    }
    const ms = master.width / state.src.w; // escala do master em relação à origem

    // 2) Recorte + redimensionamento Lanczos + nitidez para cada tela
    for (let i = 0; i < targets.length; i++) {
      const t = targets[i];
      const { w: tw, h: th } = targetDims(t);
      progress(70 + (i / targets.length) * 28, `Gerando ${t.name} (${tw}×${th})…`);
      await nextFrame();
      const out = await renderTarget(t, master, ms, tw, th);
      const blob = await new Promise(r =>
        out.toBlob(r, state.fmt === 'png' ? 'image/png' : 'image/jpeg', 0.97));
      free(out);
      if (!blob) throw new Error('Memória insuficiente ao salvar a imagem');
      addResult(t, tw, th, blob, note);
    }
    progress(100, 'Pronto!');
    $('#results').hidden = false;
    $('#results').scrollIntoView({ behavior: 'smooth', block: 'start' });
  } catch (err) {
    console.error(err);
    progress(0, 'Erro: ' + (err.message || err));
  } finally {
    if (master && master !== state.src.canvas) free(master);
    state.busy = false;
    $('#genBtn').disabled = false;
    NATIVE?.keepAwake?.(false);
  }
}

async function renderTarget(t, master, ms, tw, th) {
  const v = state.views[t.id];
  const out = makeCanvas(tw, th);
  const ctx = out.getContext('2d');

  if (v.mode === 'cover') {
    const c = cropFor(t);
    const crop = makeCanvas(c.sw * ms, c.sh * ms);
    crop.getContext('2d').drawImage(master, c.sx * ms, c.sy * ms, c.sw * ms, c.sh * ms, 0, 0, crop.width, crop.height);
    await resizeHQ(crop, out, state.sharp);
    free(crop);
  } else {
    drawBlurBackground(ctx, master, tw, th);
    const s = Math.min(tw / master.width, th / master.height);
    const fg = makeCanvas(master.width * s, master.height * s);
    await resizeHQ(master, fg, state.sharp);
    ctx.drawImage(fg, Math.round((tw - fg.width) / 2), Math.round((th - fg.height) / 2));
    free(fg);
  }

  if (state.vivid > 0 && CTX_FILTER) {
    const k = state.vivid / 100;
    const graded = makeCanvas(tw, th);
    const g = graded.getContext('2d');
    g.filter = `contrast(${1 + k * 0.6}) saturate(${1 + k * 1.2})`;
    g.drawImage(out, 0, 0);
    free(out);
    return graded;
  }
  return out;
}

// ---------- Resultados ----------
function clearResults() {
  state.results.forEach(r => URL.revokeObjectURL(r.url));
  state.results = [];
  $('#resultGrid').innerHTML = '';
  $('#results').hidden = true;
  $('#progress').hidden = true;
}

function fileBase() {
  return (state.src?.name || 'wallpaper').replace(/\.[^.]+$/, '').replace(/[^\w-]+/g, '_').slice(0, 40);
}

function addResult(t, w, h, blob, note) {
  const ext = state.fmt === 'png' ? 'png' : 'jpg';
  const label = { inner: 'interna', cover: 'externa', '4k': '4k' }[t.id];
  const name = `${fileBase()}_${MODELS[state.model].slug}_${label}_${w}x${h}.${ext}`;
  const url = URL.createObjectURL(blob);
  state.results.push({ name, url, blob });

  const el = document.createElement('div');
  el.className = 'card result';
  el.innerHTML = `
    <img alt="">
    <div><strong></strong><div class="muted mono"></div></div>
    <div class="r-actions">
      <a class="btn small" download>Baixar</a>
    </div>`;
  $('img', el).src = url;
  $('img', el).alt = t.name;
  $('strong', el).textContent = t.name;
  $('.mono', el).textContent = `${w}×${h} · ${fmtBytes(blob.size)}${note ? ' · ' + note : ''}`;
  const a = $('a', el);
  const actions = $('.r-actions', el);

  if (NATIVE) {
    a.remove();
    const save = button('Salvar na galeria', async b => {
      await nativeCall(b, 'saveImage', name, blob, 'Salvo ✓');
    });
    const wall = button('Definir como papel de parede', async b => {
      await nativeCall(b, 'setWallpaper', name, blob, null);
    }, 'primary');
    actions.append(save, wall);
  } else {
    a.href = url;
    a.download = name;
    const file = new File([blob], name, { type: blob.type });
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      actions.appendChild(button('Compartilhar', () =>
        navigator.share({ files: [file], title: name }).catch(() => {})));
    }
  }
  $('#resultGrid').appendChild(el);
}

function button(text, onClick, variant) {
  const b = document.createElement('button');
  b.className = 'btn small' + (variant ? ' ' + variant : '');
  b.textContent = text;
  b.onclick = () => onClick(b);
  return b;
}

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(',')[1]);
    r.onerror = reject;
    r.readAsDataURL(blob);
  });
}

// Envia o arquivo ao app nativo (galeria / papel de parede)
async function nativeCall(btn, method, name, blob, doneText) {
  const label = btn.textContent;
  btn.disabled = true;
  btn.textContent = '…';
  try {
    const b64 = await blobToBase64(blob);
    const ok = NATIVE[method](name, blob.type, b64);
    btn.textContent = ok === false ? 'Falhou' : (doneText || label);
  } catch (e) {
    console.error(e);
    btn.textContent = 'Falhou';
  }
  setTimeout(() => { btn.textContent = label; btn.disabled = false; }, 2500);
}

$('#zipBtn').addEventListener('click', async () => {
  if (!state.results.length || !window.JSZip) return;
  if (NATIVE) {
    // no APK: salva todas direto na galeria
    const btn = $('#zipBtn');
    btn.disabled = true;
    let ok = 0;
    for (const r of state.results) {
      btn.textContent = `Salvando ${ok + 1}/${state.results.length}…`;
      if (NATIVE.saveImage(r.name, r.blob.type, await blobToBase64(r.blob)) !== false) ok++;
    }
    btn.textContent = `${ok} salvas na galeria ✓`;
    setTimeout(() => { btn.textContent = 'Salvar todas na galeria'; btn.disabled = false; }, 3000);
    return;
  }
  const zip = new JSZip();
  state.results.forEach(r => zip.file(r.name, r.blob));
  const blob = await zip.generateAsync({ type: 'blob', compression: 'STORE' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `${fileBase()}_${MODELS[state.model].slug}_wallpapers.zip`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
});
