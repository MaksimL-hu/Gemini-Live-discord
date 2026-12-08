import { GEMINI_OUTPUT_SAMPLE_RATE, PCM_BYTES_PER_SAMPLE, clamp16Bit } from './pcm.js';

const COMPRESSION_THRESHOLD = 10_400;
const COMPRESSION_RATIO = 3;
const RELEASE_FACTOR = Math.exp(-1 / (0.08 * GEMINI_OUTPUT_SAMPLE_RATE));

export class SpeechLeveler {
  constructor() {
    this.reset();
  }

  reset() {
    this.envelope = 0;
  }

  processSample(sample) {
    this.envelope = Math.max(Math.abs(sample), this.envelope * RELEASE_FACTOR);

    if (this.envelope <= COMPRESSION_THRESHOLD) {
      return clamp16Bit(Math.round(sample));
    }

    const compressedPeak = COMPRESSION_THRESHOLD
      + (this.envelope - COMPRESSION_THRESHOLD) / COMPRESSION_RATIO;
    return clamp16Bit(Math.round(sample * compressedPeak / this.envelope));
  }

  processPcm(pcm) {
    const output = Buffer.allocUnsafe(pcm.length);
    for (let offset = 0; offset < pcm.length; offset += PCM_BYTES_PER_SAMPLE) {
      output.writeInt16LE(this.processSample(pcm.readInt16LE(offset)), offset);
    }
    return output;
  }
}
