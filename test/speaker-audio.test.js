import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';

import { Session } from '@google/genai';

import { GEMINI_MONO_FRAME_BYTES } from '../src/services/audio/pcm.js';
import { SpeakerAudioReceiver } from '../src/services/voice/speaker-audio-receiver.js';

process.env.DISCORD_TOKEN = 'test-token';
process.env.GEMINI_API_KEY = 'test-key';
process.env.LOCAL_BARGE_IN_CONSECUTIVE_FRAMES = '3';
process.env.LOCAL_BARGE_IN_RMS_THRESHOLD = '1700';
process.env.LOCAL_BARGE_IN_PREROLL_MS = '240';

const { DiscordGeminiVoiceBridge } = await import('../src/services/bridge/discord-gemini-voice-bridge.js');
const { GeminiLiveSessionManager } = await import('../src/services/gemini/live-session-manager.js');

test('decodes interleaved Discord packets into separate speaker turns', async (t) => {
  const speaking = new EventEmitter();
  const streams = new Map();
  const decoderPackets = [];
  const receiver = new SpeakerAudioReceiver({
    receiver: {
      speaking,
      subscribe(userId) {
        const stream = new PassThrough();
        streams.set(userId, stream);
        return stream;
      },
    },
    createDecoder() {
      const packets = [];
      decoderPackets.push(packets);
      return {
        decode(packet) {
          const value = packet.readInt16LE(0);
          packets.push(value);
          return pcmWithValue(3_840, value);
        },
      };
    },
    speechEndMs: 350,
    queueCapFrames: 50,
    shouldAcceptUser: () => true,
    log: () => {},
  });
  receiver.start();
  t.after(() => receiver.stop());

  speaking.emit('start', '1');
  streams.get('1').write(pcmWithValue(2, 1_000));
  speaking.emit('start', '2');
  streams.get('2').write(pcmWithValue(2, 2_000));
  streams.get('1').write(pcmWithValue(2, 1_100));
  streams.get('2').write(pcmWithValue(2, 2_100));

  const closed = Promise.all([...streams.values()].map((stream) => once(stream, 'end')));
  for (const stream of streams.values()) stream.end();
  await closed;

  assert.deepEqual(decoderPackets, [[1_000, 1_100], [2_000, 2_100]]);
  assertTurn(receiver.peekTurn(), '1', [1_000, 1_100]);
  receiver.removeTurn();
  assertTurn(receiver.peekTurn(), '2', [2_000, 2_100]);
});

test('labels each audio turn and waits for the previous reply before sending overlap', () => {
  const startedAt = Date.now() - 1_000;
  const { bridge, sent, playback } = makeBridge([
    makeTurn('1', startedAt, [1_000, 1_100]),
    makeTurn('2', startedAt + 1, [2_000]),
  ]);

  bridge.flushSpeakerAudio();
  assert.deepEqual(sent, [
    ['speaker', '1', 'Анна'],
    ['audio', 1_000],
    ['audio', 1_100],
    ['end'],
  ]);

  bridge.flushSpeakerAudio();
  assert.equal(sent.length, 4);

  playback.active = true;
  bridge.handleGeminiServerMessage({ serverContent: { turnComplete: true } });
  bridge.flushSpeakerAudio();
  assert.equal(sent.length, 4);

  playback.active = false;
  bridge.flushSpeakerAudio();
  assert.deepEqual(sent.slice(4), [
    ['speaker', '2', 'Максим'],
    ['audio', 2_000],
    ['end'],
  ]);
});

test('labels the pre-roll when a new speaker interrupts playback', () => {
  const { bridge, sent, playback } = makeBridge([
    makeTurn('2', Date.now(), [2_000, 2_100, 2_200]),
  ]);
  playback.active = true;

  bridge.flushSpeakerAudio();

  assert.equal(playback.active, false);
  assert.deepEqual(sent.slice(0, 4), [
    ['speaker', '2', 'Максим'],
    ['audio', 2_000],
    ['audio', 2_100],
    ['audio', 2_200],
  ]);
});

test('withholds audio when the speaker context fails to send', () => {
  const { bridge, sent } = makeBridge([makeTurn('1', Date.now(), [1_000])]);
  bridge.geminiSession.session.sendContextUpdate = () => {
    throw new Error('test socket closed');
  };
  bridge.geminiSession.scheduleReconnect = () => {};

  bridge.flushSpeakerAudio();

  assert.deepEqual(sent, []);
  assert.equal(bridge.geminiSession.ready, false);
});

function assertTurn(turn, userId, samples) {
  assert.equal(turn.userId, userId);
  assert.equal(turn.ended, true);
  assert.deepEqual(turn.frames.map((frame) => frame.readInt16LE(0)), samples);
}

function pcmWithValue(bytes, value) {
  const pcm = Buffer.alloc(bytes);
  for (let offset = 0; offset < pcm.length; offset += 2) pcm.writeInt16LE(value, offset);
  return pcm;
}

function makeTurn(userId, startedAt, samples) {
  return {
    userId,
    startedAt,
    ended: true,
    frames: samples.map((value) => pcmWithValue(GEMINI_MONO_FRAME_BYTES, value)),
  };
}

function makeBridge(turns) {
  const members = new Map([
    ['1', { displayName: 'Анна' }],
    ['2', { displayName: 'Максим' }],
  ]);
  const channel = { id: 'voice', guild: { id: 'guild', members: { cache: members } } };
  const bridge = new DiscordGeminiVoiceBridge(channel, { users: { cache: new Map() } });
  bridge.log = () => {};
  bridge.speakerReceiver = {
    peekTurn: () => turns[0],
    removeTurn: () => turns.shift(),
  };

  const playback = {
    active: false,
    isActive() { return this.active; },
    interrupt() { this.active = false; },
    finishGeminiAudio() {},
  };
  bridge.playback = playback;

  const sent = [];
  bridge.geminiSession = new GeminiLiveSessionManager({ guildId: 'guild', log: () => {}, ai: {} });
  bridge.geminiSession.session = new Session({
    send(message) {
      const { contextUpdate, realtimeInput } = JSON.parse(message);
      if (contextUpdate) {
        const instruction = contextUpdate.systemInstruction.parts[0].text;
        const speaker = JSON.parse(instruction.split('\n\n').at(-1));
        sent.push(['speaker', speaker.discordUserId, speaker.displayName]);
      }
      if (realtimeInput?.audio) {
        sent.push(['audio', Buffer.from(realtimeInput.audio.data, 'base64').readInt16LE(0)]);
      }
      if (realtimeInput?.audioStreamEnd) sent.push(['end']);
    },
    close() {},
  }, { isVertexAI: () => false });
  bridge.geminiSession.ready = true;
  return { bridge, sent, playback };
}
