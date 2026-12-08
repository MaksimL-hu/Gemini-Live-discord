import { AudioPlayerStatus, createAudioPlayer, createAudioResource, StreamType } from '@discordjs/voice';
import { Readable } from 'node:stream';
import {
  DISCORD_PLAYBACK_FRAME_BYTES,
  GeminiPlaybackResampler,
} from '../audio/pcm.js';
import { SpeechLeveler } from '../audio/speech-leveler.js';
import { VoicePitchShifter } from '../audio/voice-pitch-shifter.js';

const START_BUFFER_FRAMES = 5;
const OPUS_SILENCE_FRAME = Buffer.from([0xf8, 0xff, 0xfe]);

export class DiscordOpusPlaybackQueue {
  constructor({
    getConnection,
    isVoiceReady,
    outputCodec,
    voicePitchSemitones = 0,
    maxPacketQueueFrames = 600,
    log,
  }) {
    this.getConnection = getConnection;
    this.isVoiceReady = isVoiceReady;
    this.outputCodec = outputCodec;
    this.resampler = new GeminiPlaybackResampler();
    this.leveler = new SpeechLeveler();
    this.pitchShifter = voicePitchSemitones > 0
      ? new VoicePitchShifter(voicePitchSemitones, (sample) => this.leveler.processSample(sample))
      : null;
    this.maxPacketQueueFrames = maxPacketQueueFrames;
    this.log = log;

    this.pendingGemini24 = Buffer.alloc(0);
    this.pendingDiscord48 = Buffer.alloc(0);
    this.outboundOpusPackets = [];
    this.receivingAudio = false;
    this.rebuffering = false;

    this.player = createAudioPlayer();
    this.currentStream = null;
    this.subscription = null;
    this.player.on(AudioPlayerStatus.Idle, () => {
      this.currentStream = null;
      this.rebuffering = false;
      this.startPlaybackIfReady();
    });
    this.player.on('error', error => {
      this.log('voice', 'AudioPlayer error:', error);
      this.interrupt();
    });
  }

  start() {
    this.subscription ??= this.getConnection()?.subscribe(this.player);
    this.startPlaybackIfReady();
  }

  stop() {
    this.interrupt();
    this.subscription?.unsubscribe();
    this.subscription = null;
  }

  isActive() {
    return this.currentStream !== null || this.outboundOpusPackets.length > 0;
  }

  pushGeminiAudioChunk(pcm24Mono) {
    if (pcm24Mono.length === 0) return;
    this.receivingAudio = true;
    this.pendingGemini24 = Buffer.concat([this.pendingGemini24, pcm24Mono]);

    const evenByteLength = this.pendingGemini24.length - (this.pendingGemini24.length % 2);
    if (evenByteLength === 0) return;

    const ready24Mono = this.pendingGemini24.subarray(0, evenByteLength);
    this.pendingGemini24 = this.pendingGemini24.subarray(evenByteLength);
    const pcm = this.pitchShifter
      ? this.pitchShifter.push(ready24Mono)
      : this.leveler.processPcm(ready24Mono);
    this.enqueueGeminiAudio(pcm);
    this.startPlaybackIfReady();
  }

  finishGeminiAudio() {
    if (!this.receivingAudio) return;

    if (this.pitchShifter) this.enqueueGeminiAudio(this.pitchShifter.finish());
    this.pendingGemini24 = Buffer.alloc(0);

    if (this.pendingDiscord48.length > 0) {
      const finalFrame = Buffer.alloc(DISCORD_PLAYBACK_FRAME_BYTES);
      this.pendingDiscord48.copy(finalFrame);
      this.pendingDiscord48 = finalFrame;
      this.encodePendingFrames();
    }

    this.resampler.reset();
    this.leveler.reset();
    this.receivingAudio = false;
    this.startPlaybackIfReady();
  }

  enqueueGeminiAudio(pcm24Mono) {
    if (pcm24Mono.length === 0) return;

    this.pendingDiscord48 = Buffer.concat([
      this.pendingDiscord48,
      this.resampler.process(pcm24Mono),
    ]);
    this.encodePendingFrames();
  }

  encodePendingFrames() {
    while (this.pendingDiscord48.length >= DISCORD_PLAYBACK_FRAME_BYTES) {
      const frame = this.pendingDiscord48.subarray(0, DISCORD_PLAYBACK_FRAME_BYTES);
      this.pendingDiscord48 = this.pendingDiscord48.subarray(DISCORD_PLAYBACK_FRAME_BYTES);

      try {
        const encodedPacket = this.outputCodec.encode(Buffer.from(frame));
        this.outboundOpusPackets.push(Buffer.from(encodedPacket));
      } catch (error) {
        this.log('voice', 'Failed to encode PCM frame', error);
        this.interrupt();
        return;
      }
    }

    if (this.outboundOpusPackets.length > this.maxPacketQueueFrames) {
      const dropped = this.outboundOpusPackets.length - this.maxPacketQueueFrames;
      this.outboundOpusPackets.splice(0, dropped);
      this.log(
        'voice',
        `Playback queue overflow; dropped ${dropped} opus frames (cap=${this.maxPacketQueueFrames})`,
      );
    }
  }

  startPlaybackIfReady() {
    if (this.currentStream || !this.subscription || !this.isVoiceReady()) return;

    const queuedFrames = this.outboundOpusPackets.length;
    if (queuedFrames === 0 || (this.receivingAudio && queuedFrames < START_BUFFER_FRAMES)) return;

    // Let Discord's audio player pull one complete Opus packet per playback tick.
    const stream = new Readable({
      objectMode: true,
      highWaterMark: 1,
      read: () => stream.push(this.readPacket()),
    });
    this.currentStream = stream;
    try {
      this.player.play(createAudioResource(stream, { inputType: StreamType.Opus }));
    } catch (error) {
      this.log('voice', 'Failed to start Opus playback', error);
      this.interrupt();
    }
  }

  readPacket() {
    if (this.receivingAudio && this.rebuffering && this.outboundOpusPackets.length < START_BUFFER_FRAMES) {
      return OPUS_SILENCE_FRAME;
    }

    const packet = this.outboundOpusPackets.shift();
    if (packet) {
      this.rebuffering = false;
      return packet;
    }

    // Keep the resource open through delivery gaps until Gemini finishes the reply.
    this.rebuffering = this.receivingAudio;
    return this.receivingAudio ? OPUS_SILENCE_FRAME : null;
  }

  interrupt() {
    this.pitchShifter?.reset();
    this.resampler.reset();
    this.leveler.reset();
    this.receivingAudio = false;
    this.rebuffering = false;
    this.outboundOpusPackets.length = 0;
    this.pendingGemini24 = Buffer.alloc(0);
    this.pendingDiscord48 = Buffer.alloc(0);

    const stream = this.currentStream;
    this.currentStream = null;
    this.player.stop(true);
    stream?.destroy();
  }
}

