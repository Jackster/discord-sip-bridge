/**
 * Sample-rate conversion for Int16 mono PCM.
 * The bridge's canonical rate is 48 kHz (Discord/Opus) with 8 kHz G.711
 * on the SIP side; 20 ms frames are 960 samples at 48 kHz / 160 at 8 kHz.
 *
 * Implementation: polyphase windowed-sinc FIR resampler.
 *
 * The rational rate `outputRate/inputRate` is reduced by gcd to `L/M`.
 * For every output sample the ideal input position is `n*M/L`; the
 * fractional part cycles through exactly `L` phases (integer phase
 * accumulator, no floating-point drift). Each phase is a Kaiser-windowed
 * sinc kernel centred on the ideal position, normalised so its DC gain
 * is exactly 1. The kernel cutoff band-limits the signal to the narrower
 * rate: `passbandEdgeRatio * 0.5 * min(inputRate, outputRate)` Hz. That
 * makes the same design act as an anti-image filter when upsampling and
 * an anti-alias filter when downsampling. (The old linear interpolator
 * imaged at only ~5 dB rejection and the old 6-sample box average aliased
 * above-Nyquist tones at full level.)
 *
 * `tapsPerPhase` is the number of input-domain taps used per upsampled
 * output; when downsampling the kernel spans the same *time* duration
 * (`tapsPerPhase / minRate`), so it uses `tapsPerPhase * ceil(in/out)`
 * input taps. Kernel time support is therefore `tapsPerPhase/minRate`
 * seconds in both directions. Because the kernel is centred on the ideal
 * position there is no sample misalignment, but a streaming resampler can
 * only emit an output once input up to half the kernel past the position
 * has arrived: group/availability delay is half the support (a few ms at
 * the defaults, well under one 20 ms frame).
 *
 * One-shot helpers (`resample`, `upsample8to48`, `downsample48to8`) run a
 * temporary streaming resampler over the input, flush the tail with zero
 * padding (standard zero-extension convolution), then pad/truncate to
 * the historical exact output-length contracts.
 */

function clampInt16(v: number): number {
  if (v > 32767) return 32767;
  if (v < -32768) return -32768;
  return Math.round(v);
}

function gcd(a: number, b: number): number {
  let x = Math.abs(a);
  let y = Math.abs(b);
  while (y !== 0) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x === 0 ? 1 : x;
}

/** Modified Bessel function I0 (power series), for the Kaiser window. */
function besselI0(x: number): number {
  let sum = 1;
  let term = 1;
  const quarter = (x / 2) * (x / 2);
  for (let k = 1; k <= 100; k += 1) {
    term *= quarter / (k * k);
    sum += term;
    if (term < sum * 1e-15) break;
  }
  return sum;
}

const DEFAULT_TAPS_PER_PHASE = 64;
const DEFAULT_PASSBAND_EDGE_RATIO = 0.92;
/**
 * Kaiser beta. ~6 gives roughly 60 dB theoretical stopband attenuation
 * with a transition width narrow enough that 3400 Hz sits ~1 dB inside
 * the passband of the 3680 Hz edge for 8 kHz-band signals.
 */
const KAISER_BETA = 6.0;
const I0_BETA = besselI0(KAISER_BETA);

function kaiserWindow(u: number): number {
  // u in [-1, 1]; 0 outside.
  if (u <= -1 || u >= 1) return 0;
  return besselI0(KAISER_BETA * Math.sqrt(Math.max(0, 1 - u * u))) / I0_BETA;
}

function sinc(x: number): number {
  if (x === 0) return 1;
  const px = Math.PI * x;
  return Math.sin(px) / px;
}

function sanitizeTapsPerPhase(taps: number | undefined): number {
  if (taps === undefined || !Number.isFinite(taps) || taps < 4) return DEFAULT_TAPS_PER_PHASE;
  return Math.min(1024, Math.floor(taps));
}

/**
 * Number of input-domain kernel taps per output sample. Upsampling uses
 * `tapsPerPhase` input taps; downsampling stretches the same time span
 * over proportionally more input samples. Always even.
 */
function inputTapsFor(inRate: number, outRate: number, tapsPerPhase: number): number {
  const multiplier = inRate > outRate ? Math.ceil(inRate / outRate) : 1;
  let t = tapsPerPhase * multiplier;
  if (t % 2 !== 0) t += 1;
  return t;
}

export interface PolyphaseResamplerOptions {
  tapsPerPhase?: number;
  passbandEdgeRatio?: number;
}

/**
 * Stateful streaming polyphase resampler for integer sample-rate ratios.
 * Feed arbitrary chunks via `process`; output concatenation is the
 * continuous resampled signal. Early calls may return fewer samples
 * while the kernel primes (bounded by half the kernel support, < 1 frame
 * at the defaults); steady-state output per input frame is exact.
 */
export class PolyphaseResampler {
  readonly inputRate: number;
  readonly outputRate: number;
  /** Cumulative counters for diagnostics. */
  readonly stats: { inputSamples: number; outputSamples: number } = {
    inputSamples: 0,
    outputSamples: 0,
  };

  private readonly lRed: number; // outputRate / gcd
  private readonly mRed: number; // inputRate / gcd
  private readonly phases: Float64Array[];
  private readonly tapsIn: number;
  private readonly halfFloor: number; // floor(tapsIn/2), offset of kernel centre tap
  private readonly passthrough: boolean;

  private history: number[] = [];
  private historyStart = 0; // absolute input index of history[0]
  private totalIn = 0;
  private nextOut = 0; // global output index

  constructor(inputRate: number, outputRate: number, opts?: PolyphaseResamplerOptions) {
    if (
      !Number.isFinite(inputRate) ||
      !Number.isFinite(outputRate) ||
      inputRate <= 0 ||
      outputRate <= 0 ||
      !Number.isInteger(inputRate) ||
      !Number.isInteger(outputRate)
    ) {
      throw new RangeError(
        `PolyphaseResampler rates must be positive integers (got ${inputRate} -> ${outputRate})`,
      );
    }
    this.inputRate = inputRate;
    this.outputRate = outputRate;

    const g = gcd(inputRate, outputRate);
    this.lRed = outputRate / g;
    this.mRed = inputRate / g;
    this.passthrough = this.lRed === 1 && this.mRed === 1;

    const requestedRatio = opts?.passbandEdgeRatio;
    const passbandRatio =
      requestedRatio !== undefined && Number.isFinite(requestedRatio)
        ? Math.min(1, Math.max(0.05, requestedRatio))
        : DEFAULT_PASSBAND_EDGE_RATIO;

    if (this.passthrough) {
      this.phases = [Float64Array.of(1)];
      this.tapsIn = 1;
      this.halfFloor = 0;
      return;
    }

    const tapsPerPhase = sanitizeTapsPerPhase(opts?.tapsPerPhase);
    this.tapsIn = inputTapsFor(inputRate, outputRate, tapsPerPhase);
    this.halfFloor = Math.floor(this.tapsIn / 2);

    // Sinc cutoff in cycles per input sample: band-limit to
    // passbandRatio * 0.5 * min(in,out) Hz.
    const fc = 0.5 * passbandRatio * Math.min(1, outputRate / inputRate);
    const half = this.tapsIn / 2;

    this.phases = [];
    for (let p = 0; p < this.lRed; p += 1) {
      const frac = p / this.lRed;
      const coeff = new Float64Array(this.tapsIn);
      let sum = 0;
      for (let t = 0; t < this.tapsIn; t += 1) {
        const off = t - this.halfFloor; // input index relative to floor(pos)
        const d = off - frac; // distance from ideal position, input samples
        const v = 2 * fc * sinc(2 * fc * d) * kaiserWindow(d / half);
        coeff[t] = v;
        sum += v;
      }
      // Normalise each phase to exact unity DC gain.
      if (Math.abs(sum) > 1e-12) {
        for (let t = 0; t < this.tapsIn; t += 1) coeff[t] = (coeff[t] as number) / sum;
      }
      this.phases.push(coeff);
    }
  }

  /** Resample a chunk, returning however many outputs are now supported. */
  process(input: Int16Array): Int16Array {
    if (input.length === 0) return new Int16Array(0);

    if (this.passthrough) {
      this.stats.inputSamples += input.length;
      this.stats.outputSamples += input.length;
      this.totalIn += input.length;
      this.nextOut += input.length;
      return Int16Array.from(input);
    }

    for (let i = 0; i < input.length; i += 1) this.history.push(input[i] as number);
    this.totalIn += input.length;
    this.stats.inputSamples = this.totalIn;

    const maxOff = this.tapsIn - 1 - this.halfFloor;
    const out: number[] = [];

    for (;;) {
      const posNum = this.nextOut * this.mRed; // position * L, exact integer
      const base = Math.floor(posNum / this.lRed);
      if (base + maxOff >= this.totalIn) break; // kernel tail not yet arrived

      const phase = posNum % this.lRed;
      const coeff = this.phases[phase] as Float64Array;
      let sum = 0;
      for (let t = 0; t < this.tapsIn; t += 1) {
        const idx = base + (t - this.halfFloor);
        if (idx < 0) continue; // zero extension before the stream start
        const rel = idx - this.historyStart;
        if (rel < 0) continue; // already dropped (cannot happen for live outputs)
        sum += (coeff[t] as number) * (this.history[rel] as number);
      }
      out.push(clampInt16(sum));
      this.nextOut += 1;
      this.stats.outputSamples += 1;
    }

    // Drop input samples no future output can reference.
    const nextBase = Math.floor((this.nextOut * this.mRed) / this.lRed);
    const minNeeded = nextBase - this.halfFloor;
    if (minNeeded > this.historyStart) {
      const drop = minNeeded - this.historyStart;
      this.history.splice(0, drop);
      this.historyStart = minNeeded;
    }

    return Int16Array.from(out);
  }

  reset(): void {
    this.history = [];
    this.historyStart = 0;
    this.totalIn = 0;
    this.nextOut = 0;
    this.stats.inputSamples = 0;
    this.stats.outputSamples = 0;
  }
}

/**
 * One-shot FIR resample of `input` to exactly `targetLength` samples:
 * stream the input, flush the tail with zero padding, then pad/truncate.
 */
function resampleFirOneShot(
  input: Int16Array,
  inRate: number,
  outRate: number,
  targetLength: number,
): Int16Array {
  if (targetLength <= 0) return new Int16Array(0);
  const r = new PolyphaseResampler(inRate, outRate);
  const head = r.process(input);
  const tapsIn = inputTapsFor(inRate, outRate, DEFAULT_TAPS_PER_PHASE);
  const flush = r.process(new Int16Array(Math.floor(tapsIn / 2) + 2));
  const total = head.length + flush.length;
  const out = new Int16Array(targetLength);
  out.set(head.subarray(0, Math.min(head.length, targetLength)), 0);
  if (total > head.length && head.length < targetLength) {
    out.set(flush.subarray(0, Math.min(flush.length, targetLength - head.length)), head.length);
  }
  return out;
}

/** Historical linear-interpolation resampler (non-integer rates only). */
function resampleLinear(input: Int16Array, inRate: number, outRate: number): Int16Array {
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

/**
 * Resample `input` from inRate to outRate. Output length is
 * `round(input.length * outRate / inRate)` (historical contract).
 * Integer rates use the polyphase FIR; non-integer rates fall back to
 * linear interpolation (no real caller uses non-integer rates).
 */
export function resample(input: Int16Array, inRate: number, outRate: number): Int16Array {
  if (!(inRate > 0) || !(outRate > 0) || !Number.isFinite(inRate) || !Number.isFinite(outRate)) {
    throw new RangeError(`sample rates must be positive (got ${inRate} -> ${outRate})`);
  }
  if (input.length === 0) return new Int16Array(0);
  if (inRate === outRate) return Int16Array.from(input);

  const outLength = Math.round((input.length * outRate) / inRate);
  if (Number.isInteger(inRate) && Number.isInteger(outRate)) {
    return resampleFirOneShot(input, inRate, outRate, outLength);
  }
  return resampleLinear(input, inRate, outRate);
}

/** 8 kHz -> 48 kHz FIR upsample; exactly 6x the input length. */
export function upsample8to48(input: Int16Array): Int16Array {
  if (input.length === 0) return new Int16Array(0);
  return resampleFirOneShot(input, 8000, 48000, input.length * 6);
}

/**
 * 48 kHz -> 8 kHz FIR downsample (windowed-sinc anti-alias filter, not a
 * box average). Output length is exactly floor(input.length / 6); a
 * trailing partial group is dropped (historical contract).
 */
export function downsample48to8(input: Int16Array): Int16Array {
  const outLength = Math.floor(input.length / 6);
  if (outLength <= 0) return new Int16Array(0);
  return resampleFirOneShot(input, 48000, 8000, outLength);
}
