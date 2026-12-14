/**
 * Finds the tempo (BPM) and where the first beat falls in a piece of music, so the video can land each
 * move on a beat of the user's own sound. Simple and fast: an onset curve (how much louder each short frame
 * is than the one before), autocorrelation for the beat period, then the phase that hits the most onsets.
 */
export interface BeatInfo { bpm: number; offset: number }

export function detectBeat(samples: Float32Array, sampleRate: number): BeatInfo {
  const hop = Math.max(1, Math.round(sampleRate / 100)); // 10 ms frames
  const win = hop * 2;
  const n = Math.floor((samples.length - win) / hop);
  if (n < 300) return { bpm: 120, offset: 0 };
  const fps = sampleRate / hop;

  // onset strength: positive change of the (log) energy
  const energy = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    let e = 0;
    const o = i * hop;
    for (let j = 0; j < win; j++) { const v = samples[o + j]; e += v * v; }
    energy[i] = Math.log(1e-9 + e / win);
  }
  const onset = new Float32Array(n);
  for (let i = 1; i < n; i++) onset[i] = Math.max(0, energy[i] - energy[i - 1]);
  // remove the slow average so only the hits stay
  const avg = new Float32Array(n);
  let acc = 0;
  const W = Math.round(fps * 0.5);
  for (let i = 0; i < n; i++) {
    acc += onset[i];
    if (i >= W) acc -= onset[i - W];
    avg[i] = acc / Math.min(i + 1, W);
  }
  for (let i = 0; i < n; i++) onset[i] = Math.max(0, onset[i] - avg[i]);

  // tempo: autocorrelation between 70 and 180 BPM, gently preferring 90-150 (where most songs feel the beat)
  const minLag = Math.floor((60 / 180) * fps), maxLag = Math.ceil((60 / 70) * fps);
  let bestLag = Math.round((60 / 120) * fps), best = -Infinity;
  for (let lag = minLag; lag <= maxLag; lag++) {
    let s = 0;
    for (let i = lag; i < n; i++) s += onset[i] * onset[i - lag];
    s /= n - lag;
    const bpm = (60 * fps) / lag;
    const pref = Math.exp(-0.5 * Math.pow(Math.log2(bpm / 120) / 0.6, 2));
    const score = s * (0.6 + 0.4 * pref);
    if (score > best) { best = score; bestLag = lag; }
  }
  // refine the period with a parabola around the peak
  const ac = (lag: number) => { let s = 0; for (let i = lag; i < n; i++) s += onset[i] * onset[i - lag]; return s / (n - lag); };
  const y0 = ac(bestLag - 1), y1 = ac(bestLag), y2 = ac(bestLag + 1);
  const d = y0 - 2 * y1 + y2;
  const period0 = bestLag + (d !== 0 ? Math.max(-0.5, Math.min(0.5, (0.5 * (y0 - y2)) / d)) : 0);

  // period + phase together: the grid (period within 1.5% of the estimate) that collects the most onset energy.
  // (A period that is a hair off drifts over the song, so it is refined here, not only from the autocorrelation.)
  const hitAt = (t: number) => { const i = Math.round(t); return (onset[i] ?? 0) + 0.5 * ((onset[i - 1] ?? 0) + (onset[i + 1] ?? 0)); };
  let bestPhase = 0, bestSum = -Infinity, period = period0;
  for (let p = period0 * 0.985; p <= period0 * 1.015; p += 0.02) {
    for (let ph = 0; ph < p; ph += 0.5) {
      let s = 0;
      for (let t = ph; t < n; t += p) s += hitAt(t);
      if (s > bestSum) { bestSum = s; bestPhase = ph; period = p; }
    }
  }
  // fine-tune where the hits start: average, over all beats, the sample-level rise of the amplitude near the grid
  const coarse = bestPhase * hop;
  const periodS = period * hop;
  const span = Math.round(0.06 * sampleRate);
  const fine = new Float32Array(span * 2);
  let beats = 0;
  for (let b = coarse; b + span < samples.length; b += periodS) {
    const c = Math.round(b);
    if (c - span < 1) continue;
    beats++;
    for (let k = -span; k < span; k++) fine[k + span] += Math.abs(samples[c + k]);
  }
  let shift = 0;
  if (beats > 2) {
    // smooth, then the steepest rise = the start of the hit
    const sm = Math.round(sampleRate * 0.002);
    let bestRise = -Infinity;
    for (let k = sm; k < fine.length - sm; k++) {
      let before = 0, after = 0;
      for (let j = 1; j <= sm; j++) { before += fine[k - j]; after += fine[k + j - 1]; }
      if (after - before > bestRise) { bestRise = after - before; shift = k - span; }
    }
  }
  let offset = (coarse + shift) / sampleRate;
  const beatS = periodS / sampleRate;
  offset = ((offset % beatS) + beatS) % beatS;
  return { bpm: Math.round(((60 * fps) / period) * 10) / 10, offset };
}
