/* =====================================================================
 * analysis.js — análise de imagem e pontuação das combinações
 * ---------------------------------------------------------------------
 * Tudo roda no navegador, em <canvas>, sobre versões REDUZIDAS das
 * imagens (header: 150 × 50 px; ícone: 96 × 96 px). Nenhum pixel sai
 * da máquina do usuário.
 *
 * Exposto como `window.Analysis` (script clássico, sem módulos, para
 * funcionar até abrindo o index.html direto do disco).
 * ===================================================================== */
(function (global) {
  'use strict';

  /** Mude este número quando a lógica de análise mudar: invalida o cache. */
  const VERSION = 4;

  const HEADER_SAMPLE_W = 150;   // largura da versão reduzida do header
  const ICON_SAMPLE = 96;        // lado da versão reduzida do ícone
  const EDGE_THRESHOLD = 90;     // magnitude Sobel acima da qual o pixel é "borda"
  const CHROMA_MIN = 12;         // abaixo disso uma cor é considerada neutra (cinza)

  /* -------------------------------------------------------------------
   * Geometria do perfil do X.
   * Unidades: frações da LARGURA da coluna do perfil (= largura do header).
   *
   * Desktop (coluna de 600 px): header 600 × 200; avatar com 25% da
   * largura (≈ 133,5 px, borda incluída), deslocado para cima 15% da
   * largura (≈ 90 px), a 16 px da esquerda, borda de 4 px.
   * Mobile (tela de 375 px): avatar menor em relação à largura e
   * sobreposto pela metade ao header, borda de 3 px.
   * Estes números alimentam tanto o CSS do mockup quanto a análise da
   * região coberta, então ficam num só lugar.
   * ------------------------------------------------------------------- */
  const LAYOUTS = {
    desktop: { label: 'Desktop', baseWidth: 600, avatar: 0.25, overlap: 0.15, left: 16 / 600, border: 4 / 600 },
    mobile:  { label: 'Mobile',  baseWidth: 375, avatar: 0.21, overlap: 0.105, left: 16 / 375, border: 3 / 375 },
  };

  /** Critérios de pontuação, com peso padrão (0–100). */
  const CRITERIA = [
    { key: 'harmony',   label: 'Harmonia de cores',         short: 'Harmonia',   def: 25,
      desc: 'Paletas dominantes comparadas na roda de cores e por distância perceptual (ΔE).' },
    { key: 'contrast',  label: 'Contraste na região do avatar', short: 'Contraste', def: 25,
      desc: 'O ícone se destaca do trecho do header ao redor dele, sem ficar brusco.' },
    { key: 'cover',     label: 'Área coberta limpa',        short: 'Área coberta', def: 20,
      desc: 'Penaliza quando o avatar esconde uma área cheia de detalhes (texto, rosto).' },
    { key: 'coherence', label: 'Temperatura e saturação',   short: 'Coerência',  def: 15,
      desc: 'Cores quentes/frias, saturação e brilho parecidos entre as duas imagens.' },
    { key: 'balance',   label: 'Equilíbrio visual',         short: 'Equilíbrio', def: 15,
      desc: 'Header e ícone não disputam atenção (os dois muito “ocupados”).' },
  ];

  const clamp = (v, lo = 0, hi = 1) => Math.min(hi, Math.max(lo, v));
  const toRad = d => d * Math.PI / 180;
  const toDeg = r => r * 180 / Math.PI;

  /* ===================================================================
   * 1. CONVERSÕES DE COR
   * =================================================================== */

  // Tabela sRGB → linear (evita 3 Math.pow por pixel).
  const LIN = new Float64Array(256);
  for (let i = 0; i < 256; i++) {
    const c = i / 255;
    LIN[i] = c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  }

  function labF(t) {
    return t > 216 / 24389 ? Math.cbrt(t) : (24389 / 27 * t + 16) / 116;
  }

  /**
   * sRGB (0–255, inteiros) → CIELAB (iluminante D65).
   * L* ∈ [0,100]; a* (verde ↔ vermelho) e b* (azul ↔ amarelo) ≈ [-128,127].
   * CIELAB é "perceptualmente uniforme": distâncias nele se aproximam de
   * diferenças que o olho percebe, por isso usamos para ΔE e k-means.
   */
  function rgbToLab(r, g, b) {
    const R = LIN[r], G = LIN[g], B = LIN[b];
    const x = (0.4124564 * R + 0.3575761 * G + 0.1804375 * B) / 0.95047;
    const y = (0.2126729 * R + 0.7151522 * G + 0.0721750 * B);
    const z = (0.0193339 * R + 0.1191920 * G + 0.9503041 * B) / 1.08883;
    const fx = labF(x), fy = labF(y), fz = labF(z);
    return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
  }

  /** RGB → HSL. Matiz em graus (0–360): é a posição na roda de cores. */
  function rgbToHsl(r, g, b) {
    r /= 255; g /= 255; b /= 255;
    const max = Math.max(r, g, b), min = Math.min(r, g, b);
    const l = (max + min) / 2;
    let h = 0, s = 0;
    if (max !== min) {
      const d = max - min;
      s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
      if (max === r) h = (g - b) / d + (g < b ? 6 : 0);
      else if (max === g) h = (b - r) / d + 2;
      else h = (r - g) / d + 4;
      h *= 60;
    }
    return [h, s, l];
  }

  const toHex = rgb => '#' + rgb.map(v => Math.round(v).toString(16).padStart(2, '0')).join('');

  /**
   * ΔE 2000 (CIEDE2000): a fórmula padrão atual de diferença perceptual.
   * Referência de leitura: < 2 imperceptível, ~10 diferença clara,
   * 20–50 cores bem distintas, > 60 opostas (ex.: preto × branco ≈ 100).
   */
  function deltaE2000(c1, c2) {
    const [L1, a1, b1] = c1, [L2, a2, b2] = c2;
    const C1 = Math.hypot(a1, b1), C2 = Math.hypot(a2, b2);
    const Cb7 = Math.pow((C1 + C2) / 2, 7);
    const G = 0.5 * (1 - Math.sqrt(Cb7 / (Cb7 + 6103515625))); // 25^7
    const a1p = (1 + G) * a1, a2p = (1 + G) * a2;
    const C1p = Math.hypot(a1p, b1), C2p = Math.hypot(a2p, b2);
    const h1p = (b1 === 0 && a1p === 0) ? 0 : (toDeg(Math.atan2(b1, a1p)) + 360) % 360;
    const h2p = (b2 === 0 && a2p === 0) ? 0 : (toDeg(Math.atan2(b2, a2p)) + 360) % 360;

    const dLp = L2 - L1;
    const dCp = C2p - C1p;
    let dhp = 0;
    if (C1p * C2p !== 0) {
      dhp = h2p - h1p;
      if (dhp > 180) dhp -= 360; else if (dhp < -180) dhp += 360;
    }
    const dHp = 2 * Math.sqrt(C1p * C2p) * Math.sin(toRad(dhp / 2));

    const Lbp = (L1 + L2) / 2;
    const Cbp = (C1p + C2p) / 2;
    let hbp;
    if (C1p * C2p === 0) hbp = h1p + h2p;
    else if (Math.abs(h1p - h2p) <= 180) hbp = (h1p + h2p) / 2;
    else hbp = (h1p + h2p < 360) ? (h1p + h2p + 360) / 2 : (h1p + h2p - 360) / 2;

    const T = 1 - 0.17 * Math.cos(toRad(hbp - 30)) + 0.24 * Math.cos(toRad(2 * hbp))
            + 0.32 * Math.cos(toRad(3 * hbp + 6)) - 0.20 * Math.cos(toRad(4 * hbp - 63));
    const dTheta = 30 * Math.exp(-Math.pow((hbp - 275) / 25, 2));
    const Cbp7 = Math.pow(Cbp, 7);
    const Rc = 2 * Math.sqrt(Cbp7 / (Cbp7 + 6103515625));
    const Sl = 1 + (0.015 * Math.pow(Lbp - 50, 2)) / Math.sqrt(20 + Math.pow(Lbp - 50, 2));
    const Sc = 1 + 0.045 * Cbp;
    const Sh = 1 + 0.015 * Cbp * T;
    const Rt = -Math.sin(toRad(2 * dTheta)) * Rc;

    const l = dLp / Sl, c = dCp / Sc, h = dHp / Sh;
    return Math.sqrt(l * l + c * c + h * h + Rt * c * h);
  }

  /* ===================================================================
   * 2. LEITURA DE PIXELS
   * =================================================================== */

  /** Retângulo de corte central para uma proporção (igual ao object-fit: cover). */
  function coverRect(w, h, ratio) {
    if (w / h > ratio) {
      const sw = h * ratio;
      return { sx: (w - sw) / 2, sy: 0, sw, sh: h };
    }
    const sh = w / ratio;
    return { sx: 0, sy: (h - sh) / 2, sw: w, sh };
  }

  function makeCanvas(w, h) {
    const canvas = document.createElement('canvas');
    canvas.width = w; canvas.height = h;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    return { canvas, ctx };
  }

  /**
   * Operador de Sobel sobre a luminância: estima o gradiente em cada
   * pixel. Gradiente alto = borda (contorno, letra, textura). A densidade
   * de bordas é a nossa medida de "quanto detalhe" uma região tem.
   */
  function sobel(gray, w, h) {
    const mag = new Float32Array(w * h);
    for (let y = 1; y < h - 1; y++) {
      for (let x = 1; x < w - 1; x++) {
        const i = y * w + x;
        const tl = gray[i - w - 1], t = gray[i - w], tr = gray[i - w + 1];
        const l = gray[i - 1], r = gray[i + 1];
        const bl = gray[i + w - 1], b = gray[i + w], br = gray[i + w + 1];
        const gx = -tl - 2 * l - bl + tr + 2 * r + br;
        const gy = -tl - 2 * t - tr + bl + 2 * b + br;
        mag[i] = Math.sqrt(gx * gx + gy * gy);
      }
    }
    return mag;
  }

  /** Converte o ImageData em arrays por pixel: Lab, RGB, luminância, saturação e bordas. */
  function extractPixels(ctx, w, h) {
    const d = ctx.getImageData(0, 0, w, h).data;
    const n = w * h;
    const lab = new Float32Array(n * 3);
    const rgb = new Uint8Array(n * 3);
    const gray = new Float32Array(n);
    const sat = new Float32Array(n);
    for (let i = 0, p = 0; i < n; i++, p += 4) {
      const r = d[p], g = d[p + 1], b = d[p + 2];
      rgb[i * 3] = r; rgb[i * 3 + 1] = g; rgb[i * 3 + 2] = b;
      const L = rgbToLab(r, g, b);
      lab[i * 3] = L[0]; lab[i * 3 + 1] = L[1]; lab[i * 3 + 2] = L[2];
      gray[i] = 0.299 * r + 0.587 * g + 0.114 * b;
      const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
      sat[i] = mx === 0 ? 0 : (mx - mn) / mx; // saturação HSV (0–1)
    }
    return { w, h, n, lab, rgb, gray, sat, mag: sobel(gray, w, h) };
  }

  /**
   * Estatísticas de uma região (definida por uma máscara opcional):
   * - lab: cor média em CIELAB;
   * - lStd: desvio-padrão da luminosidade (textura / contraste interno);
   * - sat: saturação média; chroma: croma médio em Lab;
   * - temp: temperatura de cor em [-1 (fria/azulada), 1 (quente/alaranjada)];
   * - edge: fração de pixels que são borda (Sobel > limiar);
   * - colorful: métrica de colorido de Hasler & Süsstrunk.
   */
  function regionStats(px, mask) {
    const { w, h, lab, rgb, sat, mag } = px;
    let n = 0, sL = 0, sA = 0, sB = 0, sL2 = 0, sS = 0, sC = 0;
    let inner = 0, edges = 0;
    let sRG = 0, sYB = 0, sRG2 = 0, sYB2 = 0;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        if (mask && !mask(x, y)) continue;
        const i = y * w + x;
        n++;
        const L = lab[i * 3], a = lab[i * 3 + 1], b = lab[i * 3 + 2];
        sL += L; sA += a; sB += b; sL2 += L * L;
        sS += sat[i];
        sC += Math.hypot(a, b);
        if (x > 0 && y > 0 && x < w - 1 && y < h - 1) {
          inner++;
          if (mag[i] > EDGE_THRESHOLD) edges++;
        }
        const r = rgb[i * 3], g = rgb[i * 3 + 1], bl = rgb[i * 3 + 2];
        const rg = r - g, yb = 0.5 * (r + g) - bl;
        sRG += rg; sYB += yb; sRG2 += rg * rg; sYB2 += yb * yb;
      }
    }
    if (n === 0) return null;
    const mL = sL / n, mA = sA / n, mB = sB / n;
    const mRG = sRG / n, mYB = sYB / n;
    const colorful = Math.sqrt(Math.max(0, sRG2 / n - mRG * mRG) + Math.max(0, sYB2 / n - mYB * mYB))
                   + 0.3 * Math.hypot(mRG, mYB);
    return {
      n,
      lab: [mL, mA, mB],
      lStd: Math.sqrt(Math.max(0, sL2 / n - mL * mL)),
      sat: sS / n,
      chroma: sC / n,
      // Temperatura: b* positivo = amarelo/laranja (quente), negativo = azul (fria);
      // a* positivo (vermelho) puxa levemente para o quente.
      temp: clamp((mB + 0.35 * mA) / 35, -1, 1),
      edge: inner ? edges / inner : 0,
      colorful,
    };
  }

  /** "Peso visual" de 0 a 1: bordas + colorido + contraste interno. */
  function busyness(s) {
    return clamp(0.6 * clamp(s.edge / 0.25) + 0.25 * clamp(s.colorful / 90) + 0.15 * clamp(s.lStd / 35));
  }

  /* ===================================================================
   * 3. PALETA DOMINANTE — k-means em CIELAB
   * -------------------------------------------------------------------
   * Agrupa os pixels em k cores. Inicialização k-means++ com gerador
   * pseudoaleatório de semente fixa: a mesma imagem sempre gera a mesma
   * paleta (resultados estáveis e cacheáveis). Depois, cores quase
   * iguais (ΔE2000 < 7) são fundidas.
   * =================================================================== */
  function kmeansPalette(px, mask, k = 5) {
    const idx = [];
    for (let y = 0; y < px.h; y++) for (let x = 0; x < px.w; x++) {
      if (!mask || mask(x, y)) idx.push(y * px.w + x);
    }
    const n = idx.length;
    if (!n) return [];
    const pts = new Float64Array(n * 3);
    for (let i = 0; i < n; i++) {
      const p = idx[i] * 3;
      pts[i * 3] = px.lab[p]; pts[i * 3 + 1] = px.lab[p + 1]; pts[i * 3 + 2] = px.lab[p + 2];
    }
    k = Math.min(k, n);

    let seed = 0x9e3779b9;
    const rand = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
    const dist2 = (i, cents, c) => {
      const dl = pts[i * 3] - cents[c * 3], da = pts[i * 3 + 1] - cents[c * 3 + 1], db = pts[i * 3 + 2] - cents[c * 3 + 2];
      return dl * dl + da * da + db * db;
    };

    // --- k-means++: cada novo centro é sorteado com probabilidade ∝ distância² ---
    const cents = new Float64Array(k * 3);
    const first = Math.floor(rand() * n);
    cents[0] = pts[first * 3]; cents[1] = pts[first * 3 + 1]; cents[2] = pts[first * 3 + 2];
    const d2 = new Float64Array(n).fill(Infinity);
    let kk = 1;
    for (; kk < k; kk++) {
      let sum = 0;
      for (let i = 0; i < n; i++) {
        const dd = dist2(i, cents, kk - 1);
        if (dd < d2[i]) d2[i] = dd;
        sum += d2[i];
      }
      if (sum < 1e-6) break; // imagem de cor única
      let r = rand() * sum, j = 0;
      for (; j < n - 1; j++) { r -= d2[j]; if (r <= 0) break; }
      cents[kk * 3] = pts[j * 3]; cents[kk * 3 + 1] = pts[j * 3 + 1]; cents[kk * 3 + 2] = pts[j * 3 + 2];
    }
    k = kk;

    // --- Iterações de Lloyd ---
    const assign = new Int32Array(n).fill(-1);
    for (let it = 0; it < 15; it++) {
      let changed = 0;
      for (let i = 0; i < n; i++) {
        let best = 0, bd = Infinity;
        for (let c = 0; c < k; c++) { const dd = dist2(i, cents, c); if (dd < bd) { bd = dd; best = c; } }
        if (assign[i] !== best) { assign[i] = best; changed++; }
      }
      const sums = new Float64Array(k * 3), cnt = new Float64Array(k);
      for (let i = 0; i < n; i++) {
        const c = assign[i]; cnt[c]++;
        sums[c * 3] += pts[i * 3]; sums[c * 3 + 1] += pts[i * 3 + 1]; sums[c * 3 + 2] += pts[i * 3 + 2];
      }
      for (let c = 0; c < k; c++) if (cnt[c] > 0) {
        cents[c * 3] = sums[c * 3] / cnt[c]; cents[c * 3 + 1] = sums[c * 3 + 1] / cnt[c]; cents[c * 3 + 2] = sums[c * 3 + 2] / cnt[c];
      }
      if (!changed) break;
    }

    // --- Cor RGB média de cada grupo (para exibir e calcular o matiz) ---
    const rgbSum = new Float64Array(k * 3), cnt = new Float64Array(k);
    for (let i = 0; i < n; i++) {
      const c = assign[i], p = idx[i] * 3; cnt[c]++;
      rgbSum[c * 3] += px.rgb[p]; rgbSum[c * 3 + 1] += px.rgb[p + 1]; rgbSum[c * 3 + 2] += px.rgb[p + 2];
    }
    const clusters = [];
    for (let c = 0; c < k; c++) if (cnt[c] > 0) {
      clusters.push({
        lab: [cents[c * 3], cents[c * 3 + 1], cents[c * 3 + 2]],
        rgb: [rgbSum[c * 3] / cnt[c], rgbSum[c * 3 + 1] / cnt[c], rgbSum[c * 3 + 2] / cnt[c]],
        w: cnt[c] / n,
      });
    }
    clusters.sort((a, b) => b.w - a.w);

    // --- Funde grupos perceptualmente iguais ---
    const merged = [];
    for (const cl of clusters) {
      const m = merged.find(o => deltaE2000(o.lab, cl.lab) < 7);
      if (m) {
        const t = m.w + cl.w;
        m.lab = m.lab.map((v, i) => (v * m.w + cl.lab[i] * cl.w) / t);
        m.rgb = m.rgb.map((v, i) => (v * m.w + cl.rgb[i] * cl.w) / t);
        m.w = t;
      } else merged.push({ lab: cl.lab.slice(), rgb: cl.rgb.slice(), w: cl.w });
    }

    return merged.map(c => {
      const rgb = c.rgb.map(v => Math.round(v));
      return {
        lab: c.lab.map(v => Math.round(v * 100) / 100),
        rgb,
        hex: toHex(rgb),
        w: Math.round(c.w * 10000) / 10000,
        chroma: Math.hypot(c.lab[1], c.lab[2]),
        hue: rgbToHsl(rgb[0], rgb[1], rgb[2])[0],
      };
    }).sort((a, b) => b.w - a.w);
  }

  /* ===================================================================
   * 4. ANÁLISE POR IMAGEM (resultado é cacheado por hash no IndexedDB)
   * =================================================================== */

  /** Centro e raio do avatar, em pixels da versão reduzida do header. */
  function avatarGeometry(layoutKey, w) {
    const L = LAYOUTS[layoutKey];
    const D = L.avatar * w;
    const top = (1 / 3 - L.overlap) * w; // header tem altura = largura/3
    return { cx: L.left * w + D / 2, cy: top + D / 2, r: D / 2 };
  }

  /**
   * Analisa um header. `img` é qualquer fonte desenhável (ImageBitmap,
   * <img>, <canvas>). A imagem é cortada ao centro em 3:1 (como o X
   * exibe) e reduzida para 150 × 50 px.
   */
  function analyzeHeader(img, srcW, srcH) {
    const w = HEADER_SAMPLE_W, h = Math.round(w / 3);
    const { ctx } = makeCanvas(w, h);
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, w, h);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    const r = coverRect(srcW, srcH, 3);
    ctx.drawImage(img, r.sx, r.sy, r.sw, r.sh, 0, 0, w, h);

    const px = extractPixels(ctx, w, h);
    const stats = regionStats(px, null);
    const palette = kmeansPalette(px, null, 5);

    // Para cada layout: a área ESCONDIDA pelo avatar (cover) e o anel
    // de header VISÍVEL logo ao redor dele (ring), onde o contraste importa.
    const regions = {};
    for (const key of Object.keys(LAYOUTS)) {
      const g = avatarGeometry(key, w);
      const d = (x, y) => Math.hypot(x + 0.5 - g.cx, y + 0.5 - g.cy);
      regions[key] = {
        cover: regionStats(px, (x, y) => d(x, y) <= g.r),
        ring: regionStats(px, (x, y) => { const dd = d(x, y); return dd > g.r && dd <= g.r * 1.6; }),
      };
    }
    return { kind: 'header', version: VERSION, stats, palette, busy: busyness(stats), regions };
  }

  /**
   * Analisa um ícone já recortado em quadrado. Só os pixels dentro do
   * círculo contam (é o que aparece no perfil). `edgeRing` é a faixa
   * externa do círculo: é ela que encosta no header.
   */
  function analyzeIcon(img, srcW, srcH) {
    const S = ICON_SAMPLE;
    const { ctx } = makeCanvas(S, S);
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, S, S);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, 0, 0, srcW, srcH, 0, 0, S, S);

    const px = extractPixels(ctx, S, S);
    const c = S / 2, R = S / 2;
    const d = (x, y) => Math.hypot(x + 0.5 - c, y + 0.5 - c);
    const inCircle = (x, y) => d(x, y) <= R;
    const stats = regionStats(px, inCircle);
    const edgeRing = regionStats(px, (x, y) => { const dd = d(x, y); return dd <= R && dd > R * 0.78; });
    const palette = kmeansPalette(px, inCircle, 5);
    return { kind: 'icon', version: VERSION, stats, edgeRing, palette, busy: busyness(stats) };
  }

  /* ===================================================================
   * 5. PONTUAÇÃO DE UM PAR (header × ícone) — cada critério de 0 a 1
   * =================================================================== */

  /**
   * Harmonia na roda de cores: para cada par de cores cromáticas
   * (ícone × header), mede a diferença de matiz (0–180°) e verifica o
   * quanto ela se aproxima de um esquema clássico. Cada esquema é uma
   * gaussiana (σ = 18°) centrada no ângulo ideal; ângulos "no meio do
   * caminho" (≈ 60–90°) tendem a parecer dissonantes e pontuam pouco.
   */
  const HARMONIC_TARGETS = [
    { angle: 0,   amp: 1.00, type: 'monocromáticas' },
    { angle: 30,  amp: 0.92, type: 'análogas' },
    { angle: 120, amp: 0.85, type: 'triádicas' },
    { angle: 150, amp: 0.80, type: 'complementares divididas' },
    { angle: 180, amp: 0.95, type: 'complementares' },
  ];

  function harmonicScore(dh) {
    let best = 0.12, type = 'dissonantes';
    for (const t of HARMONIC_TARGETS) {
      const v = t.amp * Math.exp(-Math.pow(dh - t.angle, 2) / (2 * 18 * 18));
      if (v > best) { best = v; type = t.type; }
    }
    return { score: best, type };
  }

  function hueHarmony(pIcon, pHeader) {
    const chromI = pIcon.filter(c => c.chroma >= CHROMA_MIN).slice(0, 3);
    const chromH = pHeader.filter(c => c.chroma >= CHROMA_MIN).slice(0, 3);
    const wI = chromI.reduce((s, c) => s + c.w, 0);
    const wH = chromH.reduce((s, c) => s + c.w, 0);
    const NEUTRAL = 0.8; // neutros (preto, branco, cinza) combinam com quase tudo
    if (!chromI.length || !chromH.length) return { score: NEUTRAL, type: 'neutras' };

    let s = 0, ws = 0;
    const votes = {};
    for (const a of chromI) for (const b of chromH) {
      let dh = Math.abs(a.hue - b.hue) % 360;
      if (dh > 180) dh = 360 - dh;
      const r = harmonicScore(dh);
      // Pares mais presentes e mais saturados pesam mais.
      const w = a.w * b.w * Math.min(a.chroma, b.chroma);
      s += r.score * w; ws += w;
      votes[r.type] = (votes[r.type] || 0) + w;
    }
    const chromatic = ws ? s / ws : NEUTRAL;
    const type = Object.keys(votes).sort((x, y) => votes[y] - votes[x])[0] || 'neutras';
    // Quanto menos cor (mais neutro) houver em alguma das imagens,
    // mais o resultado se aproxima do valor "neutro".
    const f = clamp(Math.min(wI, wH) / 0.5);
    return { score: f * chromatic + (1 - f) * NEUTRAL, type: f < 0.3 ? 'neutras' : type };
  }

  /**
   * Afinidade de paleta via ΔE2000: para cada cor do ícone, a distância
   * até a cor mais próxima do header (média ponderada pelo peso da cor).
   * Cores compartilhadas (ΔE baixo) amarram visualmente as duas imagens.
   */
  function paletteAffinity(pIcon, pHeader) {
    if (!pIcon.length || !pHeader.length) return 0.5;
    let s = 0, ws = 0;
    for (const a of pIcon) {
      let min = Infinity;
      for (const b of pHeader) min = Math.min(min, deltaE2000(a.lab, b.lab));
      s += min * a.w; ws += a.w;
    }
    const m = s / ws;
    return clamp(1 - (m - 6) / 60);
  }

  /**
   * Curva de contraste em ΔE2000: baixo demais → o ícone some no fundo;
   * faixa ideal 20–55; acima disso cai devagar (diferença brusca), mas
   * nunca abaixo de 0,45, já que a borda do avatar separa as duas áreas.
   */
  function contrastCurve(d) {
    if (d < 20) return clamp(0.08 + 0.92 * Math.pow(d / 20, 1.3));
    if (d <= 55) return 1;
    return clamp(1 - (d - 55) / 80, 0.45, 1);
  }

  function scorePair(H, I, layoutKey) {
    const reg = (H.regions && (H.regions[layoutKey] || H.regions.desktop)) || {};
    const cover = reg.cover || H.stats;
    const ring = reg.ring || H.stats;
    const iconEdge = I.edgeRing || I.stats;

    // 1) Harmonia: 70% roda de cores + 30% afinidade de paleta (ΔE).
    //    A roda pesa mais porque esquemas complementares são harmônicos
    //    mesmo sem compartilhar cores (ΔE alto).
    const hue = hueHarmony(I.palette, H.palette);
    const harmony = clamp(0.7 * hue.score + 0.3 * paletteAffinity(I.palette, H.palette));

    // 2) Contraste: borda do ícone (60%) e cor média do ícone (40%)
    //    contra o anel visível do header ao redor do avatar.
    const dE = 0.6 * deltaE2000(iconEdge.lab, ring.lab) + 0.4 * deltaE2000(I.stats.lab, ring.lab);
    const contrast = contrastCurve(dE);

    // 3) Área coberta: densidade de bordas Sobel ABSOLUTA na área
    //    escondida, densidade RELATIVA ao header inteiro (se a área
    //    escondida é bem mais detalhada que a média, provavelmente há
    //    algo importante ali) e textura (desvio de luminosidade).
    const absDetail = clamp((cover.edge - 0.04) / 0.26);
    const relDetail = clamp((cover.edge / (H.stats.edge + 0.02) - 1) / 1.5);
    const texture = clamp((cover.lStd - 12) / 45);
    const coverScore = clamp(1 - (0.55 * absDetail + 0.25 * relDetail + 0.20 * texture));

    // 4) Coerência: temperatura (40%), saturação (30%), brilho (30%).
    const dt = Math.abs(H.stats.temp - I.stats.temp);
    const ds = Math.abs(H.stats.sat - I.stats.sat);
    const dl = Math.abs(H.stats.lab[0] - I.stats.lab[0]) / 100;
    const sub = { temp: 1 - clamp(dt / 1.2), sat: 1 - clamp(ds / 0.55), light: 1 - clamp(dl / 0.6) };
    // Imagens quase neutras (preto, branco, cinza) combinam com qualquer
    // temperatura e saturação: a penalidade é suavizada nesses casos.
    const neutral = clamp(1 - Math.min(H.stats.chroma, I.stats.chroma) / 12);
    sub.temp = Math.max(sub.temp, 0.7 * neutral);
    sub.sat = Math.max(sub.sat, 0.6 * neutral);
    const coherence = 0.4 * sub.temp + 0.3 * sub.sat + 0.3 * sub.light;
    const cohWorst = Object.keys(sub).sort((a, b) => sub[a] - sub[b])[0];
    const tempOpposite = H.stats.temp * I.stats.temp < 0 && Math.min(Math.abs(H.stats.temp), Math.abs(I.stats.temp)) > 0.2;

    // 5) Equilíbrio: penaliza os dois "ocupados" ao mesmo tempo
    //    (produto dos pesos visuais) e, em menor grau, um header muito
    //    mais chamativo que o ícone (o ícone se perde).
    const hb = H.busy, ib = I.busy;
    const both = hb * ib;
    const dominance = Math.max(0, hb - ib - 0.35);
    const balance = clamp(1 - 1.6 * Math.max(0, both - 0.08) - 0.5 * dominance);

    return {
      scores: { harmony, contrast, cover: coverScore, coherence, balance },
      meta: {
        hueType: hue.type,
        dE,
        contrastSide: dE < 20 ? 'low' : (dE > 55 ? 'high' : 'ok'),
        cohWorst,
        tempOpposite,
        balanceIssue: both - 0.08 > 0.25 ? 'both' : (dominance > 0.1 ? 'header' : null),
        coverEdge: cover.edge,
      },
    };
  }

  /** Média ponderada dos critérios → nota de 0 a 100. Pesos todos zero = pesos iguais. */
  function combine(scores, weights) {
    let s = 0, w = 0;
    for (const c of CRITERIA) {
      const wt = Math.max(0, Number(weights[c.key]) || 0);
      s += wt * scores[c.key]; w += wt;
    }
    if (w === 0) {
      for (const c of CRITERIA) s += scores[c.key];
      return Math.round(100 * s / CRITERIA.length);
    }
    return Math.round(100 * s / w);
  }

  /* ===================================================================
   * 6. FRASE EXPLICATIVA
   * =================================================================== */
  function goodPhrase(key, meta) {
    switch (key) {
      case 'harmony':   return meta.hueType === 'neutras' ? 'paletas neutras que combinam bem' : `cores ${meta.hueType} em harmonia`;
      case 'contrast':  return 'ótimo contraste do avatar com o fundo';
      case 'cover':     return 'o avatar fica sobre uma área limpa';
      case 'coherence': return 'temperatura e saturação coerentes';
      case 'balance':   return 'bom equilíbrio visual entre header e ícone';
    }
    return '';
  }

  function badPhrase(key, meta) {
    switch (key) {
      case 'harmony':   return meta.hueType === 'dissonantes' ? 'as cores ficam dissonantes na roda de cores' : 'as paletas não conversam bem';
      case 'contrast':  return meta.contrastSide === 'high' ? 'o contraste com o fundo é brusco demais' : 'o avatar se confunde com o fundo';
      case 'cover':     return 'o avatar cobre uma área com muitos detalhes';
      case 'coherence': return ({ temp: meta.tempOpposite ? 'as temperaturas de cor se opõem (quente × fria)'
                                                          : 'as temperaturas de cor são bem diferentes',
                                  sat: 'as saturações são muito diferentes',
                                  light: 'o brilho das duas imagens é muito diferente' })[meta.cohWorst];
      case 'balance':   return meta.balanceIssue === 'header' ? 'o header chama mais atenção que o ícone'
                                                              : 'header e ícone muito “ocupados” disputam atenção';
    }
    return '';
  }

  const cap = s => s.charAt(0).toUpperCase() + s.slice(1);

  /** Ex.: "Ótimo contraste do avatar com o fundo, mas o avatar cobre uma área com muitos detalhes." */
  function explain(scores, meta, weights) {
    const keys = CRITERIA.map(c => c.key).filter(k => (Number(weights[k]) || 0) > 0);
    const list = (keys.length ? keys : CRITERIA.map(c => c.key)).sort((a, b) => scores[b] - scores[a]);
    const best = list[0], second = list[1];
    const worst = list[list.length - 1], worst2 = list[list.length - 2];
    const GOOD = 0.75, BAD = 0.5;

    if (scores[best] >= GOOD && scores[worst] < BAD) {
      return `${cap(goodPhrase(best, meta))}, mas ${badPhrase(worst, meta)}.`;
    }
    if (scores[best] >= GOOD) {
      return second && scores[second] >= GOOD
        ? `${cap(goodPhrase(best, meta))} e ${goodPhrase(second, meta)}.`
        : `${cap(goodPhrase(best, meta))}; os demais critérios ficam na média.`;
    }
    if (scores[worst] < BAD) {
      return worst2 && worst2 !== worst && scores[worst2] < BAD
        ? `Atenção: ${badPhrase(worst, meta)} e ${badPhrase(worst2, meta)}.`
        : `Atenção: ${badPhrase(worst, meta)}.`;
    }
    return 'Combinação equilibrada, sem pontos fortes nem fracos marcantes.';
  }

  global.Analysis = {
    VERSION, LAYOUTS, CRITERIA,
    rgbToLab, rgbToHsl, deltaE2000, coverRect,
    analyzeHeader, analyzeIcon, scorePair, combine, explain,
  };
})(window);
