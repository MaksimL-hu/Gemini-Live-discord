export const DISCORD_INPUT_SAMPLE_RATE = 48_000;
export const DISCORD_CHANNELS = 2;
export const GEMINI_INPUT_SAMPLE_RATE = 16_000;
export const GEMINI_OUTPUT_SAMPLE_RATE = 24_000;
export const PCM_BYTES_PER_SAMPLE = 2;
export const DISCORD_FRAME_MS = 20;
export const DISCORD_PLAYBACK_FRAME_BYTES =
  960 * DISCORD_CHANNELS * PCM_BYTES_PER_SAMPLE;
export const GEMINI_MONO_FRAME_BYTES =
  (GEMINI_INPUT_SAMPLE_RATE / 1000) * DISCORD_FRAME_MS * PCM_BYTES_PER_SAMPLE;

/**
 * Downmix Discord PCM (48 kHz, stereo, 16-bit LE) to Gemini PCM (16 kHz, mono, 16-bit LE).
 * This performs simple 3:1 decimation and averaging. It is intentionally lightweight.
 *
 * @param {Buffer} pcm48Stereo
 * @returns {Buffer}
 */
export function discordPcm48StereoToGemini16Mono(pcm48Stereo) {
  const bytesPerFrame = DISCORD_CHANNELS * PCM_BYTES_PER_SAMPLE;
  const inputFrames = Math.floor(pcm48Stereo.length / bytesPerFrame);
  const outputFrames = Math.floor(inputFrames / 3);
  const out = Buffer.allocUnsafe(outputFrames * PCM_BYTES_PER_SAMPLE);

  let outOffset = 0;
  for (let i = 0; i < outputFrames; i += 1) {
    const baseFrame = i * 3;
    let acc = 0;

    for (let j = 0; j < 3; j += 1) {
      const byteOffset = (baseFrame + j) * bytesPerFrame;
      const left = pcm48Stereo.readInt16LE(byteOffset);
      const right = pcm48Stereo.readInt16LE(byteOffset + PCM_BYTES_PER_SAMPLE);
      acc += Math.round((left + right) / 2);
    }

    const mono = clamp16Bit(Math.round(acc / 3));
    out.writeInt16LE(mono, outOffset);
    outOffset += PCM_BYTES_PER_SAMPLE;
  }

  return out;
}

const PLAYBACK_FILTER_TAPS = 64;
const PLAYBACK_FILTER_PHASE_TAPS = PLAYBACK_FILTER_TAPS / 2;
const PLAYBACK_FILTER_CUTOFF_HZ = 10_300;
const playbackFilter = Float64Array.from({ length: PLAYBACK_FILTER_TAPS }, (_, index) => {
  const distance = index - (PLAYBACK_FILTER_TAPS - 1) / 2;
  const angle = 2 * Math.PI * index / (PLAYBACK_FILTER_TAPS - 1);
  const window = 0.42 - 0.5 * Math.cos(angle) + 0.08 * Math.cos(2 * angle);
  const frequency = 2 * Math.PI * PLAYBACK_FILTER_CUTOFF_HZ / DISCORD_INPUT_SAMPLE_RATE;
  return window * Math.sin(frequency * distance) / (Math.PI * distance);
});
const playbackFilterGain = 2 / playbackFilter.reduce((sum, tap) => sum + tap, 0);

/** Convert streamed 24 kHz mono to 48 kHz stereo with a low-pass interpolation filter. */
export class GeminiPlaybackResampler {
  constructor() {
    // Mirror the circular history so both interpolation phases can use a contiguous window.
    this.history = new Float64Array(2 * PLAYBACK_FILTER_PHASE_TAPS);
    this.position = 0;
  }

  reset() {
    this.history.fill(0);
    this.position = 0;
  }

  process(pcm24Mono) {
    const bytesPerStereoFrame = DISCORD_CHANNELS * PCM_BYTES_PER_SAMPLE;
    const inputSamples = Math.floor(pcm24Mono.length / PCM_BYTES_PER_SAMPLE);
    const output = Buffer.allocUnsafe(2 * inputSamples * bytesPerStereoFrame);
    const history = this.history;
    let position = this.position;

    for (let index = 0; index < inputSamples; index++) {
      position = (position + PLAYBACK_FILTER_PHASE_TAPS - 1) % PLAYBACK_FILTER_PHASE_TAPS;
      const sample = pcm24Mono.readInt16LE(index * PCM_BYTES_PER_SAMPLE);
      history[position] = sample;
      history[position + PLAYBACK_FILTER_PHASE_TAPS] = sample;

      let even = 0;
      let odd = 0;
      for (let tap = 0; tap < PLAYBACK_FILTER_PHASE_TAPS; tap++) {
        const previous = history[position + tap];
        even += previous * playbackFilter[2 * tap];
        odd += previous * playbackFilter[2 * tap + 1];
      }

      const firstSample = clamp16Bit(Math.round(even * playbackFilterGain));
      const secondSample = clamp16Bit(Math.round(odd * playbackFilterGain));
      const offset = 2 * index * bytesPerStereoFrame;
      output.writeInt16LE(firstSample, offset);
      output.writeInt16LE(firstSample, offset + PCM_BYTES_PER_SAMPLE);
      output.writeInt16LE(secondSample, offset + bytesPerStereoFrame);
      output.writeInt16LE(secondSample, offset + bytesPerStereoFrame + PCM_BYTES_PER_SAMPLE);
    }

    this.position = position;
    return output;
  }
}

/**
 * Compute RMS for 16-bit little-endian mono PCM.
 *
 * @param {Buffer} pcm16Mono
 * @returns {number}
 */
export function computeMonoPcmRms(pcm16Mono) {
  const sampleCount = Math.floor(pcm16Mono.length / PCM_BYTES_PER_SAMPLE);
  if (sampleCount === 0) return 0;

  let sumSquares = 0;
  for (let i = 0; i < sampleCount; i += 1) {
    const sample = pcm16Mono.readInt16LE(i * PCM_BYTES_PER_SAMPLE);
    sumSquares += sample * sample;
  }

  return Math.sqrt(sumSquares / sampleCount);
}

/**
 * Keep the newest N chunks in place.
 *
 * @param {Array<unknown>} chunks
 * @param {number} maxChunks
 */
export function trimBufferArray(chunks, maxChunks) {
  while (chunks.length > maxChunks) {
    chunks.shift();
  }
}

/**
 * Approximate duration of mono PCM in milliseconds.
 *
 * @param {Buffer} pcm16Mono
 * @param {number} sampleRate
 * @returns {number}
 */
export function monoPcmDurationMs(pcm16Mono, sampleRate) {
  const samples = Math.floor(pcm16Mono.length / PCM_BYTES_PER_SAMPLE);
  return Math.max(1, Math.round((samples / sampleRate) * 1000));
}

export function clamp16Bit(value) {
  return Math.max(-32768, Math.min(32767, value));
}
