// Compare ratios, so changing units (ms to seconds, bytes to MB) cannot
// change the order. A smaller score wins. All clips have the same duration.
export function rankEncoders(encoders, mode, uploadBytesPerMs = 0) {
  const candidates = encoders.filter(item => {
    const sample = item.samples[mode];
    return sample?.ms > 0 && sample.bytes > 0;
  });
  const hasQuality = candidates.some(item => Number.isFinite(item.samples[mode].ssim));
  function score({ samples }) {
    const { ms, bytes, ssim } = samples[mode];
    const time = ms + (uploadBytesPerMs > 0 ? bytes / uploadBytesPerMs : 0);
    if (mode === 'speed') return time;
    if (hasQuality && !Number.isFinite(ssim)) return Infinity;
    const loss = hasQuality ? Math.max(1e-6, 1 - ssim) : 1;
    if (mode === 'quality') return hasQuality ? loss ** 4 * bytes : time;
    return loss * bytes * time;
  }
  return candidates.sort((a, b) => score(a) - score(b) || a.samples[mode].ms - b.samples[mode].ms);
}
