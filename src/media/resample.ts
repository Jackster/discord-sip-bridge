/**
 * Sample-rate conversion for Int16 mono PCM.
 * The bridge's canonical rate is 48 kHz (Discord/Opus) with 8 kHz G.711
 * on the SIP side; 20 ms frames are 960 samples at 48 kHz / 160 at 8 kHz.
 */

function clampInt16(v: number): number {
  if (v > 32767) return 32767;
  if (v < -32768) return -32768;
  return Math.round(v);
}

/** Linearly interpolate `input` (sampled at inRate) to outRate. */
export function resample(input: Int16Array, inRate: number, outRate: number): Int16Array {
  if (!(inRate > 0) || !(outRate > 0)) {
    throw new RangeError(`sample rates must be positive (got ${inRate} -> ${outRate})`);
  }
  if (input.length === 0) return new Int16Array(0);
  if (inRate === outRate) return Int16Array.from(input);

  const outLength = Math.round((input.length * outRate) / inRate);
  const out = new Int16Array(outLength);
  const ratio = inRate / outRate;
  const lastIndex = input.length - 1;

  for (let i = 0; i < outLength; i += 1) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    if (idx >= lastIndex) {
      out[i] = input[lastIndex] as number;
    } else {
      const frac = pos - idx;
      const a = input[idx] as number;
      const b = input[idx + 1] as number;
      out[i] = clampInt16(a + (b - a) * frac);
    }
  }
  return out;
}

/** 8 kHz -> 48 kHz by linear interpolation; exactly 6x the input length. */
export function upsample8to48(input: Int16Array): Int16Array {
  if (input.length === 0) return new Int16Array(0);
  const out = new Int16Array(input.length * 6);
  const lastIndex = input.length - 1;
  for (let i = 0; i < out.length; i += 1) {
    const pos = i / 6;
    const idx = Math.floor(pos);
    if (idx >= lastIndex) {
      out[i] = input[lastIndex] as number;
    } else {
      const frac = pos - idx;
      const a = input[idx] as number;
      const b = input[idx + 1] as number;
      out[i] = clampInt16(a + (b - a) * frac);
    }
  }
  return out;
}

/**
 * 48 kHz -> 8 kHz by box-average lowpass (mean of each group of 6).
 * Output length is exactly floor(input.length / 6); a trailing partial
 * group is dropped.
 */
export function downsample48to8(input: Int16Array): Int16Array {
  const outLength = Math.floor(input.length / 6);
  const out = new Int16Array(outLength);
  for (let i = 0; i < outLength; i += 1) {
    let sum = 0;
    const base = i * 6;
    for (let k = 0; k < 6; k += 1) {
      sum += input[base + k] as number;
    }
    out[i] = clampInt16(sum / 6);
  }
  return out;
}
