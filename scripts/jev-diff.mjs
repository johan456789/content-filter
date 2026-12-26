// Finds what differs between a before and an after shot, in code. Used for the
// enlarged crops Jev is shown and for the harder synthetic bad examples.
// `analyse` runs inside the browser page, so it must stay self-contained.
export async function analyse([beforeUrl, afterUrl]) {
  const load = async (url) => createImageBitmap(await (await fetch(url)).blob());
  const [b, a] = [await load(beforeUrl), await load(afterUrl)];
  if (b.width !== a.width || Math.max(b.height, a.height) > 3200) return {};
  const w = b.width;
  const BUCKETS = 48;
  const rows = (img) => {
    const c = new OffscreenCanvas(img.width, img.height).getContext("2d");
    c.drawImage(img, 0, 0);
    const d = c.getImageData(0, 0, img.width, img.height).data;
    return Array.from({ length: img.height }, (_, y) => {
      const sum = new Float32Array(BUCKETS);
      const n = new Float32Array(BUCKETS);
      for (let x = 0; x < w; x++) {
        const i = 4 * (y * w + x);
        const k = Math.floor((x * BUCKETS) / w);
        sum[k] += d[i] + d[i + 1] + d[i + 2];
        n[k] += 3;
      }
      return sum.map((s, k) => s / n[k]);
    });
  };
  const rb = rows(b);
  const ra = rows(a);
  const differs = (p, q, k) => Math.abs(p[k] - q[k]) > 4;
  const same = (p, q) => p.every((_, k) => !differs(p, q, k));
  // Runs of flagged rows, joined across small gaps.
  const runs = (flags, gap) => {
    const out = [];
    flags.forEach((f, y) => {
      if (!f) return;
      const last = out.at(-1);
      if (last && y - last.y1 <= gap) last.y1 = y + 1;
      else out.push({ y0: y, y1: y + 1 });
    });
    return out;
  };

  // Rows of `before` kept by `after`, in order (longest common subsequence).
  const n = rb.length;
  const m = ra.length;
  const eq = (i, j) => same(rb[i], ra[j]);
  const dp = new Uint16Array((n + 1) * (m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i * (m + 1) + j] = eq(i, j)
        ? dp[(i + 1) * (m + 1) + j + 1] + 1
        : Math.max(dp[(i + 1) * (m + 1) + j], dp[i * (m + 1) + j + 1]);
    }
  }
  const changed = b.height === a.height ? rb.map((r, y) => !same(r, ra[y])) : null;
  // If lining rows up explains much more than comparing them in place, the page
  // moved. Otherwise something vanished where it was.
  const moved = !changed || n - dp[0] < 0.6 * changed.filter(Boolean).length;

  let mode, bands;
  if (!moved) {
    mode = "overlay";
    bands = runs(changed, 24).map((band) => {
      let k0 = BUCKETS;
      let k1 = 0;
      for (let y = band.y0; y < band.y1; y++) {
        for (let k = 0; k < BUCKETS; k++) {
          if (!differs(rb[y], ra[y], k)) continue;
          k0 = Math.min(k0, k);
          k1 = Math.max(k1, k + 1);
        }
      }
      return { ...band, x0: Math.floor((k0 * w) / BUCKETS), x1: Math.ceil((k1 * w) / BUCKETS), at: band.y0 };
    });
  } else {
    mode = "reflow";
    const gone = new Array(n).fill(false);
    const at = new Array(n).fill(0);
    for (let i = 0, j = 0; i < n; ) {
      if (j < m && eq(i, j)) {
        i++;
        j++;
      } else if (j >= m || dp[(i + 1) * (m + 1) + j] >= dp[i * (m + 1) + j + 1]) {
        gone[i] = true;
        at[i] = j;
        i++;
      } else j++;
    }
    bands = runs(gone, 12)
      // Rows pushed off the bottom edge are not a removal.
      .filter((band) => at[band.y0] < m - 4)
      .map((band) => ({ ...band, x0: 0, x1: w, at: at[band.y0] }));
  }
  bands = bands.filter((band) => band.y1 - band.y0 >= 12);
  if (!bands.length) return {};

  const png = async (canvas) => {
    const buf = new Uint8Array(await (await canvas.convertToBlob({ type: "image/png" })).arrayBuffer());
    let bin = "";
    for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
    return btoa(bin);
  };
  const out = {};

  // The same areas of both shots, enlarged: nearby differences share one crop.
  const MARGIN = 70;
  const size = (s) => (s.y1 - s.y0) * (s.x1 - s.x0);
  const areas = [];
  for (const band of bands) {
    const last = areas.at(-1);
    if (last && band.y0 - last.y1 < 160) {
      Object.assign(last, { y1: band.y1, x0: Math.min(last.x0, band.x0), x1: Math.max(last.x1, band.x1) });
    } else areas.push({ ...band });
  }
  const zooms = areas
    .sort((p, q) => size(q) - size(p))
    .slice(0, 3)
    .sort((p, q) => p.y0 - q.y0);
  for (const [i, area] of zooms.entries()) {
    const y0 = Math.max(0, area.y0 - MARGIN);
    const y1 = Math.min(b.height, area.y1 + MARGIN);
    const x0 = Math.max(0, area.x0 - MARGIN);
    const x1 = Math.min(w, area.x1 + MARGIN);
    // Only worth sending when it is a small part of the page.
    if ((y1 - y0) * (x1 - x0) >= 0.6 * w * b.height) continue;
    const scale = Math.min(3, 1176 / (x1 - x0), 1176 / (y1 - y0));
    const crop = async (img, top) => {
      const sh = Math.min(y1 - y0, img.height - top);
      const c = new OffscreenCanvas(Math.round((x1 - x0) * scale), Math.round(sh * scale));
      const ctx = c.getContext("2d");
      ctx.imageSmoothingQuality = "high";
      ctx.drawImage(img, x0, top, x1 - x0, sh, 0, 0, c.width, c.height);
      return png(c);
    };
    out[`beforeZoom${i}`] = await crop(b, y0);
    out[`afterZoom${i}`] = await crop(a, Math.max(0, Math.min(a.height - (y1 - y0), area.at - (area.y0 - y0))));
  }

  // Put part of the removed content back into `after`.
  const restore = async (band, height) => {
    const c = new OffscreenCanvas(w, a.height);
    const ctx = c.getContext("2d");
    ctx.drawImage(a, 0, 0);
    if (mode === "overlay") {
      ctx.drawImage(b, band.x0, band.y0, band.x1 - band.x0, height, band.x0, band.y0, band.x1 - band.x0, height);
    } else {
      ctx.drawImage(b, 0, band.y0, w, height, 0, band.at, w, height);
      if (a.height > band.at + height) {
        ctx.drawImage(a, 0, band.at, w, a.height - band.at - height, 0, band.at + height, w, a.height - band.at - height);
      }
    }
    return png(c);
  };
  // A leftover has to be visible: it starts at the first row with something on it.
  const inked = (y) => Math.max(...rb[y]) - Math.min(...rb[y]) > 20;
  const largest = bands.reduce((p, q) => (size(q) > size(p) ? q : p));
  let top = largest.y0;
  while (top < largest.y1 && !inked(top)) top++;
  const full = largest.y1 - top;
  if (largest.y1 - largest.y0 >= 70 && full >= 40) {
    const height = Math.min(Math.round(0.6 * full), Math.max(36, Math.round(0.3 * full)));
    const shift = top - largest.y0;
    out.leftover = await restore({ ...largest, y0: top, at: mode === "overlay" ? top : largest.at + Math.min(shift, 24) }, height);
  }
  // Two separate removals, each with something to see and clear of the bottom
  // edge (rows there move in and out without being removed): keep one.
  const inkedRows = (s) => Array.from({ length: s.y1 - s.y0 }, (_, i) => inked(s.y0 + i)).filter(Boolean).length;
  const whole = bands
    .filter((s) => inkedRows(s) >= 20 && s.y1 <= b.height - 40)
    .sort((p, q) => inkedRows(q) - inkedRows(p))
    .slice(0, 2);
  if (whole.length === 2) out.oneLeft = await restore(whole[1], whole[1].y1 - whole[1].y0);
  return out;
}
