// CardFix Engine worker: يحمّل OpenCV.js محليًا عند أول طلب. كشف الزوايا + تصحيح المنظور.
// لا يستخدم أي شبكة غير ملف opencv.js المحلي. لا معالجة توليدية: هندسة فقط.
let cv = null, loading = null;

async function ensureCV(url) {
  if (cv) return cv;
  if (!loading) loading = (async () => {
    importScripts(url);
    let c = self.cv;
    if (c && typeof c.then === 'function') c = await c;           // نسخة تُرجع Promise
    if (!c.Mat) await new Promise((res) => { c.onRuntimeInitialized = res; });
    cv = c; return c;
  })();
  return loading;
}

function orderCorners(pts) { // [[x,y]...] -> TL,TR,BR,BL
  const s = pts.map((p) => p[0] + p[1]), d = pts.map((p) => p[0] - p[1]);
  return [pts[s.indexOf(Math.min(...s))], pts[d.indexOf(Math.max(...d))], pts[s.indexOf(Math.max(...s))], pts[d.indexOf(Math.min(...d))]];
}
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);

function detect(imgData) {
  const src = cv.matFromImageData(imgData);
  const W = src.cols, H = src.rows, area = W * H;
  const gray = new cv.Mat(); cv.cvtColor(src, gray, cv.COLOR_RGBA2GRAY);
  const eq = new cv.Mat(); const clahe = new cv.CLAHE(2.0, new cv.Size(8, 8)); clahe.apply(gray, eq);
  const blur = new cv.Mat(); cv.GaussianBlur(eq, blur, new cv.Size(5, 5), 0);
  const candidates = [];
  const tryMat = (bin, bonus = 1) => {
    const contours = new cv.MatVector(), hier = new cv.Mat();
    cv.findContours(bin, contours, hier, cv.RETR_LIST, cv.CHAIN_APPROX_SIMPLE);
    for (let i = 0; i < contours.size(); i++) {
      const c = contours.get(i);
      const a = cv.contourArea(c);
      if (a < area * 0.12 || a > area * 0.98) { c.delete(); continue; }
      const hull = new cv.Mat(); cv.convexHull(c, hull);
      const peri = cv.arcLength(hull, true);
      const ap = new cv.Mat(); cv.approxPolyDP(hull, ap, 0.03 * peri, true);
      let pts = null, kind = 'poly';
      if (ap.rows === 4) { pts = []; for (let k = 0; k < 4; k++) pts.push([ap.data32S[k * 2], ap.data32S[k * 2 + 1]]); }
      else {
        const r = cv.minAreaRect(hull); const v = cv.RotatedRect.points(r);
        pts = v.map((p) => [p.x, p.y]); kind = 'rect';
      }
      pts = orderCorners(pts);
      const w = (dist(pts[0], pts[1]) + dist(pts[3], pts[2])) / 2, h = (dist(pts[0], pts[3]) + dist(pts[1], pts[2])) / 2;
      const ratio = Math.max(w, h) / Math.min(w, h);
      // البطاقة: نسبة قريبة من 1.586 (نسمح 1.25–2.0). الأفضل: أكبر مساحة × قرب النسبة.
      if (ratio > 1.25 && ratio < 2.0) {
        const score = (cv.contourArea(hull) / area) * (1 - Math.abs(ratio - 1.586) / 1.2) * (kind === 'poly' ? 1.05 : 1) * bonus;
        candidates.push({ pts, score, kind });
      }
      c.delete(); hull.delete(); ap.delete();
    }
    contours.delete(); hier.delete();
  };
  // مسار 1: حواف
  const edges = new cv.Mat(); cv.Canny(blur, edges, 40, 120);
  const k = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(5, 5));
  const dil = new cv.Mat(); cv.dilate(edges, dil, k); cv.morphologyEx(dil, dil, cv.MORPH_CLOSE, k);
  tryMat(dil);
  // مسار 1ب: بُعد اللون عن لون الخلفية (الإطار الخارجي للصورة). يلتقط البطاقة كاملة حتى لو فيها شريط غامق.
  try {
    const rgb = new cv.Mat(); cv.cvtColor(src, rgb, cv.COLOR_RGBA2RGB);
    const lab = new cv.Mat(); cv.cvtColor(rgb, lab, cv.COLOR_RGB2Lab);
    const m = Math.max(2, Math.round(Math.min(W, H) * 0.04)), px = [];
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      if (x < m || y < m || x >= W - m || y >= H - m) { if ((x + y) % 3 === 0) { const o = (y * W + x) * 3; px.push([lab.data[o], lab.data[o + 1], lab.data[o + 2]]); } }
    }
    const med = [0, 1, 2].map((c) => { const v = px.map((q) => q[c]).sort((a, b) => a - b); return v[v.length >> 1]; });
    const dm = new cv.Mat(H, W, cv.CV_8UC1);
    for (let i = 0, n = W * H; i < n; i++) {
      const dl = lab.data[i * 3] - med[0], da = lab.data[i * 3 + 1] - med[1], db = lab.data[i * 3 + 2] - med[2];
      const d = Math.sqrt(dl * dl + da * da + db * db) * 3; dm.data[i] = d > 255 ? 255 : d;
    }
    const db2 = new cv.Mat(); cv.GaussianBlur(dm, db2, new cv.Size(7, 7), 0);
    const bth = new cv.Mat(); cv.threshold(db2, bth, 0, 255, cv.THRESH_BINARY + cv.THRESH_OTSU);
    const kk = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(9, 9));
    cv.morphologyEx(bth, bth, cv.MORPH_CLOSE, kk); cv.morphologyEx(bth, bth, cv.MORPH_OPEN, kk);
    tryMat(bth, 1.1);
    [rgb, lab, dm, db2, bth, kk].forEach((q) => q.delete());
  } catch (e) { /* نكمل بالمسارات الأخرى */ }
  // مسار 2: Otsu (بطاقة فاتحة على خلفية أغمق أو العكس)
  const th = new cv.Mat(); cv.threshold(blur, th, 0, 255, cv.THRESH_BINARY + cv.THRESH_OTSU);
  cv.morphologyEx(th, th, cv.MORPH_OPEN, k); cv.morphologyEx(th, th, cv.MORPH_CLOSE, k);
  tryMat(th);
  const inv = new cv.Mat(); cv.bitwise_not(th, inv); tryMat(inv);
  [src, gray, eq, blur, edges, k, dil, th, inv].forEach((m) => m.delete()); clahe.delete();
  candidates.sort((a, b) => b.score - a.score);
  if (!candidates.length) return null;
  const best = candidates[0];
  return { corners: best.pts.map((p) => [p[0] / W, p[1] / H]), kind: best.kind, score: best.score };
}

function warp(imgData, cornersPx, outW, outH) {
  const src = cv.matFromImageData(imgData);
  const s = cv.matFromArray(4, 1, cv.CV_32FC2, cornersPx.flat());
  const d = cv.matFromArray(4, 1, cv.CV_32FC2, [0, 0, outW - 1, 0, outW - 1, outH - 1, 0, outH - 1]);
  const M = cv.getPerspectiveTransform(s, d);
  const out = new cv.Mat();
  cv.warpPerspective(src, out, M, new cv.Size(outW, outH), cv.INTER_CUBIC, cv.BORDER_REPLICATE);
  const res = new ImageData(new Uint8ClampedArray(out.data), outW, outH);
  [src, s, d, M, out].forEach((m) => m.delete());
  return res;
}

self.onmessage = async (e) => {
  const { id, op, opencvUrl, imgData, cornersPx, outW, outH } = e.data;
  try {
    await ensureCV(opencvUrl);
    if (op === 'init') self.postMessage({ id, ok: true });
    else if (op === 'detect') self.postMessage({ id, ok: true, result: detect(imgData) });
    else if (op === 'warp') {
      const r = warp(imgData, cornersPx, outW, outH);
      self.postMessage({ id, ok: true, result: r }, [r.data.buffer]);
    }
  } catch (err) {
    self.postMessage({ id, ok: false, error: String(err && err.message || err) });
  }
};
