import { SoundTouch } from '@soundtouchjs/core';
import { GEMINI_OUTPUT_SAMPLE_RATE, PCM_BYTES_PER_SAMPLE, clamp16Bit } from './pcm.js';

const CHANNELS = 2;
const PCM_SCALE = 32_768;
// This silence flushes the processor's lookahead. Only real input frames are played.
const FINISH_PADDING = new Float32Array((GEMINI_OUTPUT_SAMPLE_RATE / 2) * CHANNELS);

export class VoicePitchShifter {
  constructor(semitones, formatSample = (sample) => clamp16Bit(Math.round(sample))) {
    this.semitones = semitones;
    this.formatSample = formatSample;
    this.reset();
  }

  push(pcm) {
    const frames = Math.floor(pcm.length / PCM_BYTES_PER_SAMPLE);
    if (frames === 0) return Buffer.alloc(0);

    if (!this.processor) {
      this.processor = new SoundTouch({
        sampleRate: GEMINI_OUTPUT_SAMPLE_RATE,
        sampleBufferType: 'fifo',
      });
      this.processor.pitchSemitones = this.semitones;
    }

    const samples = new Float32Array(frames * CHANNELS);
    for (let frame = 0; frame < frames; frame++) {
      const sample = pcm.readInt16LE(frame * PCM_BYTES_PER_SAMPLE) / PCM_SCALE;
      samples[frame * CHANNELS] = sample;
      samples[frame * CHANNELS + 1] = sample;
    }

    this.pendingFrames += frames;
    this.processor.inputBuffer.putSamples(samples);
    this.processor.process();
    return this.readOutput();
  }

  finish() {
    if (!this.processor) return Buffer.alloc(0);

    this.processor.inputBuffer.putSamples(FINISH_PADDING);
    this.processor.process();
    const output = this.readOutput();
    this.reset();
    return output;
  }

  reset() {
    this.processor = null;
    this.pendingFrames = 0;
  }

  readOutput() {
    const { outputBuffer } = this.processor;
    const frames = Math.min(outputBuffer.frameCount, this.pendingFrames);
    if (frames === 0) return Buffer.alloc(0);

    const samples = new Float32Array(frames * CHANNELS);
    outputBuffer.receiveSamples(samples, frames);
    const pcm = Buffer.allocUnsafe(frames * PCM_BYTES_PER_SAMPLE);
    for (let frame = 0; frame < frames; frame++) {
      const sample = this.formatSample(samples[frame * CHANNELS] * PCM_SCALE);
      pcm.writeInt16LE(sample, frame * PCM_BYTES_PER_SAMPLE);
    }

    this.pendingFrames -= frames;
    return pcm;
  }
}
