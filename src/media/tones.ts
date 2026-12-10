/**
 * 48 kHz mono PCM tones for the Discord side of the bridge
 * (20 ms frames are 960 samples; a full UK ring cycle is 6 s).
 */

const SAMPLE_RATE_48K = 48000;
const FRAME_48K = 960;
// Each component sine peaks at 0.15 of full scale, so the summed tone
// peaks at ~0.3 of full scale and never clips.
const COMPONENT_AMPLITUDE = Math.round(0.15 * 32767);

function dualSine(
  length: number,
  freqA: number,
  freqB: number,
  activeSamples: number,
): Int16Array {
  const out = new Int16Array(length);
  const active = Math.min(activeSamples, length);
  for (let i = 0; i < active; i += 1) {
    const t = i / SAMPLE_RATE_48K;
    const v =
      COMPONENT_AMPLITUDE * Math.sin(2 * Math.PI * freqA * t) +
      COMPONENT_AMPLITUDE * Math.sin(2 * Math.PI * freqB * t);
    out[i] = Math.round(v);
  }
  return out;
}

/** One silent 20 ms frame at 48 kHz: 960 zeros. */
export function silenceFrame48(): Int16Array {
  return new Int16Array(FRAME_48K);
}

/**
 * One full UK ringing cycle as 48 kHz mono PCM:
 * 400 Hz + 450 Hz dual sine, 2 s on / 4 s off (6 s = 288000 samples).
 */
export function ukRingTone48(): Int16Array {
  return dualSine(6 * SAMPLE_RATE_48K, 400, 450, 2 * SAMPLE_RATE_48K);
}

/** US-style dial tone (350 Hz + 440 Hz) as 48 kHz mono PCM, 1 s. */
export function dialTone48(): Int16Array {
  return dualSine(SAMPLE_RATE_48K, 350, 440, SAMPLE_RATE_48K);
}

/** Interleave mono 48 kHz PCM into little-endian stereo Int16 frames (L = R). */
export function pcm16ToStereoBuffer(samples48kMono: Int16Array): Buffer {
  const out = Buffer.alloc(samples48kMono.length * 4);
  for (let i = 0; i < samples48kMono.length; i += 1) {
    const v = samples48kMono[i] as number;
    out.writeInt16LE(v, i * 4);
    out.writeInt16LE(v, i * 4 + 2);
  }
  return out;
}
