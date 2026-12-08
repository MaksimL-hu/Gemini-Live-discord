import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  DISCORD_INPUT_SAMPLE_RATE,
  GEMINI_OUTPUT_SAMPLE_RATE,
  GeminiPlaybackResampler,
  PCM_BYTES_PER_SAMPLE,
} from '../src/services/audio/pcm.js';
import { SpeechLeveler } from '../src/services/audio/speech-leveler.js';
import { VoicePitchShifter } from '../src/services/audio/voice-pitch-shifter.js';
import { DiscordOpusPlaybackQueue } from '../src/services/voice/opus-playback-queue.js';

test('raises pitch while preserving the number of frames in a streamed reply', () => {
  const shifter = new VoicePitchShifter(4);
  const input = tone(200, GEMINI_OUTPUT_SAMPLE_RATE);
  const bytesPerChunk = 480 * PCM_BYTES_PER_SAMPLE;
  const chunks = [];

  for (let offset = 0; offset < input.length; offset += bytesPerChunk) {
    chunks.push(shifter.push(input.subarray(offset, offset + bytesPerChunk)));
  }
  const streamed = Buffer.concat(chunks);
  const output = Buffer.concat([streamed, shifter.finish()]);

  assert.ok(streamed.length > 0);
  assert.equal(output.length, input.length);

  const firstFrame = GEMINI_OUTPUT_SAMPLE_RATE / 4;
  const frameCount = GEMINI_OUTPUT_SAMPLE_RATE / 2;
  let crossings = 0;
  for (let frame = firstFrame; frame < firstFrame + frameCount; frame++) {
    const previous = output.readInt16LE((frame - 1) * PCM_BYTES_PER_SAMPLE);
    const current = output.readInt16LE(frame * PCM_BYTES_PER_SAMPLE);
    if (previous <= 0 && current > 0) crossings++;
  }
  const measuredFrequency = crossings * GEMINI_OUTPUT_SAMPLE_RATE / frameCount;
  const expectedFrequency = 200 * 2 ** (4 / 12);
  assert.ok(Math.abs(measuredFrequency - expectedFrequency) < 5);
});

test('keeps short replies and clears buffered audio after an interruption', () => {
  const shifter = new VoicePitchShifter(4);
  const shortReply = tone(200, 1_200);
  const shifted = Buffer.concat([shifter.push(shortReply), shifter.finish()]);
  assert.equal(shifted.length, shortReply.length);
  assert.ok(shifted.some((byte) => byte !== 0));

  shifter.push(shortReply);
  shifter.reset();
  const silence = Buffer.alloc(shortReply.length);
  assert.deepEqual(Buffer.concat([shifter.push(silence), shifter.finish()]), silence);
});

test('plays one Opus packet per read when shifted audio arrives in bursts', (t) => {
  const { playback, resources } = createPlayback(2);
  t.after(() => playback.stop());

  const frames = 100;
  const bytesPerFrame = 480 * PCM_BYTES_PER_SAMPLE;
  const input = tone(200, frames * 480);
  let packetsRead = 0;

  for (let tick = 0; tick < frames; tick++) {
    if (tick % 4 === 0) {
      playback.pushGeminiAudioChunk(input.subarray(tick * bytesPerFrame, (tick + 4) * bytesPerFrame));
    }
    if (resources.length > 0) {
      assert.equal(readSequenceNumber(resources[0]), ++packetsRead);
    }
  }
  playback.finishGeminiAudio();
  while (packetsRead < frames) {
    assert.equal(readSequenceNumber(resources[0]), ++packetsRead);
  }

  assert.equal(resources.length, 1);
  assert.equal(resources[0].playStream.read(), null);
});

test('keeps one resource during a gap and plays the remainder after Gemini finishes', (t) => {
  const { playback, resources } = createPlayback(0);
  t.after(() => playback.stop());
  const opusSilence = Buffer.from([0xf8, 0xff, 0xfe]);

  playback.pushGeminiAudioChunk(tone(200, 6 * 480));
  assert.equal(resources.length, 1);
  for (let frame = 1; frame <= 6; frame++) {
    assert.equal(readSequenceNumber(resources[0]), frame);
  }

  for (let tick = 0; tick < 8; tick++) {
    assert.deepEqual(resources[0].playStream.read(), opusSilence);
  }
  playback.pushGeminiAudioChunk(tone(200, 2 * 480));
  assert.deepEqual(resources[0].playStream.read(), opusSilence);
  playback.finishGeminiAudio();

  assert.equal(readSequenceNumber(resources[0]), 7);
  assert.equal(readSequenceNumber(resources[0]), 8);
  assert.equal(resources[0].playStream.read(), null);
  assert.equal(resources.length, 1);

  playback.interrupt();
  playback.pushGeminiAudioChunk(tone(200, 480));
  assert.equal(resources.length, 1);
  playback.finishGeminiAudio();
  assert.equal(resources.length, 2);
  assert.equal(readSequenceNumber(resources[1]), 9);
});

test('levels loud peaks and lets normal speech recover smoothly', () => {
  const leveler = new SpeechLeveler();
  assert.equal(leveler.processSample(4_000), 4_000);
  const peak = leveler.processSample(42_000);
  assert.ok(peak >= 10_400 && peak < 24_000);

  const afterPeak = leveler.processSample(4_000);
  assert.ok(afterPeak > 0 && afterPeak < 4_000);
  for (let frame = 0; frame < GEMINI_OUTPUT_SAMPLE_RATE / 5; frame++) {
    leveler.processSample(4_000);
  }
  assert.equal(leveler.processSample(4_000), 4_000);
});

test('preserves speech frequencies while suppressing images across split playback chunks', () => {
  const input = tone(9_000, 4_800);
  const resampler = new GeminiPlaybackResampler();
  const complete = resampler.process(input);
  assert.equal(complete.length, input.length * 4);

  resampler.reset();
  const chunkBytes = 653 * PCM_BYTES_PER_SAMPLE;
  const chunks = [];
  for (let offset = 0; offset < input.length; offset += chunkBytes) {
    chunks.push(resampler.process(input.subarray(offset, offset + chunkBytes)));
  }
  assert.deepEqual(Buffer.concat(chunks), complete);

  const fundamental = playbackToneAmplitude(complete, 9_000);
  const image = playbackToneAmplitude(complete, 15_000);
  assert.ok(fundamental > 7_000);
  assert.ok(image < fundamental / 100);

  resampler.reset();
  const silence = Buffer.alloc(chunkBytes);
  assert.deepEqual(resampler.process(silence), Buffer.alloc(chunkBytes * 4));
});

function playbackToneAmplitude(pcm, frequency) {
  const bytesPerFrame = 2 * PCM_BYTES_PER_SAMPLE;
  const firstFrame = 960;
  const frameCount = pcm.length / bytesPerFrame - 2 * firstFrame;
  let real = 0;
  let imaginary = 0;
  for (let index = firstFrame; index < firstFrame + frameCount; index++) {
    const sample = pcm.readInt16LE(index * bytesPerFrame);
    const phase = 2 * Math.PI * frequency * index / DISCORD_INPUT_SAMPLE_RATE;
    real += sample * Math.cos(phase);
    imaginary += sample * Math.sin(phase);
  }
  return 2 * Math.hypot(real, imaginary) / frameCount;
}

function createPlayback(voicePitchSemitones) {
  let packetsEncoded = 0;
  const resources = [];
  const playback = new DiscordOpusPlaybackQueue({
    getConnection: () => ({ subscribe: () => ({ unsubscribe() {} }) }),
    isVoiceReady: () => true,
    outputCodec: {
      encode(frame) {
        assert.equal(frame.length, 3_840);
        const packet = Buffer.alloc(4);
        packet.writeUInt32LE(++packetsEncoded);
        return packet;
      },
    },
    voicePitchSemitones,
    log: () => {},
  });
  playback.player.play = (resource) => resources.push(resource);
  playback.start();
  return { playback, resources };
}

function readSequenceNumber(resource) {
  const packet = resource.playStream.read();
  assert.ok(packet);
  assert.equal(packet.length, 4);
  return packet.readUInt32LE();
}

function tone(frequency, frameCount) {
  const pcm = Buffer.alloc(frameCount * PCM_BYTES_PER_SAMPLE);
  for (let frame = 0; frame < frameCount; frame++) {
    const sample = Math.round(8_000 * Math.sin(2 * Math.PI * frequency * frame / GEMINI_OUTPUT_SAMPLE_RATE));
    pcm.writeInt16LE(sample, frame * PCM_BYTES_PER_SAMPLE);
  }
  return pcm;
}
