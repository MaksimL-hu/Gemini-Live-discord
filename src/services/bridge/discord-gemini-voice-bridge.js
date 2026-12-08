import { joinVoiceChannel } from '@discordjs/voice';
import opusPkg from '@discordjs/opus';
const { OpusEncoder } = opusPkg;

import { config } from '../../config/index.js';
import { logImportantEvent, logRoutineAction } from '../../utils/logging.js';
import {
  DISCORD_CHANNELS,
  DISCORD_FRAME_MS,
  DISCORD_INPUT_SAMPLE_RATE,
  GEMINI_INPUT_SAMPLE_RATE,
} from '../audio/pcm.js';
import { GeminiLiveSessionManager } from '../gemini/live-session-manager.js';
import { SpeakerAudioReceiver } from '../voice/speaker-audio-receiver.js';
import { waitForVoiceReady } from '../voice/connection-ready.js';
import { DiscordOpusPlaybackQueue } from '../voice/opus-playback-queue.js';
import { attachVoiceConnectionLifecycle } from '../voice/connection-lifecycle.js';
import { LocalBargeInController } from './local-barge-in-controller.js';
import { ModelAudioGate } from './model-audio-gate.js';
import { getDiscordSpeaker } from './speaker-labels.js';
import { TurnState } from './turn-state.js';

const MAX_REPLY_WAIT_MS = 5_000;
const MAX_FRAMES_PER_TICK = 5;

export class DiscordGeminiVoiceBridge {
  /**
   * @param {import('discord.js').BaseGuildVoiceChannel} voiceChannel
   * @param {import('discord.js').Client} client
   */
  constructor(voiceChannel, client) {
    this.client = client;
    this.guildId = voiceChannel.guild.id;
    this.channelId = voiceChannel.id;
    this.voiceChannel = voiceChannel;

    this.connection = null;
    this.detachConnectionLifecycle = null;
    this.voiceReady = false;
    this.destroyed = false;

    this.turnState = new TurnState();
    this.bargeInController = new LocalBargeInController({
      rmsThreshold: config.localBargeInRmsThreshold,
      consecutiveFrames: config.localBargeInConsecutiveFrames,
      preRollMs: config.localBargeInPreRollMs,
      log: (scope, ...args) => this.log(scope, ...args),
    });
    this.modelAudioGate = new ModelAudioGate();

    this.previousTurnEndedAt = 0;
    this.replyWaitUntil = 0;

    this.outputCodec = new OpusEncoder(DISCORD_INPUT_SAMPLE_RATE, DISCORD_CHANNELS);

    this.speakerReceiver = null;
    this.playback = null;
    this.geminiSession = null;
    this.audioTicker = null;
    this.ttsBuffer = '';
  }

  async start() {
    this.connection = joinVoiceChannel({
      channelId: this.channelId,
      guildId: this.guildId,
      adapterCreator: this.voiceChannel.guild.voiceAdapterCreator,
      selfDeaf: false,
      selfMute: false,
    });

    this.attachVoiceConnectionHandlers();
    this.attachDiscordReceiver();
    this.attachPlaybackQueue();
    this.attachGeminiSession();
    this.startAudioLoop();
    this.playback.start();

    await waitForVoiceReady(this.connection, this.guildId);
    this.voiceReady = true;
    await this.geminiSession.connect();
  }

  attachVoiceConnectionHandlers() {
    this.detachConnectionLifecycle = attachVoiceConnectionLifecycle({
      connection: this.connection,
      isDestroyed: () => this.destroyed,
      onVoiceReadyChanged: (ready) => {
        this.voiceReady = ready;
        if (ready) this.playback?.startPlaybackIfReady();
      },
      onUnrecoverableDisconnect: async () => {
        await this.stop();
      },
      log: (scope, ...args) => this.log(scope, ...args),
    });
  }

  attachDiscordReceiver() {
    this.speakerReceiver = new SpeakerAudioReceiver({
      receiver: this.connection.receiver,
      createDecoder: () => new OpusEncoder(DISCORD_INPUT_SAMPLE_RATE, DISCORD_CHANNELS),
      speechEndMs: config.discordSpeechEndMs,
      queueCapFrames: config.discordSpeakerQueueCapFrames,
      shouldAcceptUser: (userId) => this.canAcceptSpeaker(userId),
      log: (scope, ...args) => this.log(scope, ...args),
    });
    this.speakerReceiver.start();
  }

  attachPlaybackQueue() {
    this.playback = new DiscordOpusPlaybackQueue({
      getConnection: () => this.connection,
      isVoiceReady: () => this.voiceReady,
      outputCodec: this.outputCodec,
      voicePitchSemitones: config.voicePitchSemitones,
      maxPacketQueueFrames: config.playbackPacketQueueMaxFrames,
      log: (scope, ...args) => this.log(scope, ...args),
    });
  }

  attachGeminiSession() {
    this.geminiSession = new GeminiLiveSessionManager({
      guildId: this.guildId,
      log: (scope, ...args) => this.log(scope, ...args),
      onMessage: (message) => this.handleGeminiServerMessage(message),
      onSessionReset: () => this.resetForGeminiReconnect(),
    });
  }

  canAcceptSpeaker(userId) {
    if (this.destroyed || !this.voiceReady || !this.geminiSession?.ready || !userId) return false;
    if (userId === this.client.user?.id) return false;

    const user = this.client.users.cache.get(userId);
    return !user?.bot;
  }

  handleGeminiServerMessage(message) {
    const serverContent = message.serverContent;
    if (!serverContent) return;

    this.maybeReleaseStaleModelAudioGate();
    const shouldDropModelAudio = this.modelAudioGate.shouldDropModelAudio();

    if (serverContent.outputTranscription?.text && !shouldDropModelAudio) {
      this.appendTtsBuffer(serverContent.outputTranscription.text);
    }

    if (serverContent.interrupted) {
      this.flushTtsBuffer({ interrupted: true });
      this.clearServerBargeInWait();
      this.interruptPlayback();
      return;
    }

    if (serverContent.turnComplete) {
      this.flushTtsBuffer();
      this.clearServerBargeInWait();
    }

    if (serverContent.turnComplete || serverContent.waitingForInput) {
      this.replyWaitUntil = 0;
    }

    if (serverContent.inputTranscription?.text) {
      // Input transcripts arrive separately from the audio turns.
      this.log('stt', serverContent.inputTranscription.text);
    }

    if (shouldDropModelAudio) return;

    const parts = serverContent.modelTurn?.parts ?? [];
    for (const part of parts) {
      const inlineData = part.inlineData;
      if (!inlineData?.data) continue;
      if (inlineData.mimeType && !inlineData.mimeType.startsWith('audio/')) continue;
      this.pushGeminiAudioChunk(Buffer.from(inlineData.data, 'base64'));
    }
    if (serverContent.generationComplete || serverContent.turnComplete) {
      this.playback?.finishGeminiAudio();
    }
  }

  appendTtsBuffer(text) {
    this.ttsBuffer += text;
  }

  flushTtsBuffer({ interrupted = false } = {}) {
    if (!this.ttsBuffer) return;

    const suffix = interrupted ? ' [interrupted]' : '';
    this.log('tts', `${this.ttsBuffer}${suffix}`);
    this.ttsBuffer = '';
  }

  startAudioLoop() {
    if (this.audioTicker) return;
    const loop = () => {
      if (this.destroyed) return;
      if (this.voiceReady && this.geminiSession?.ready && this.speakerReceiver) {
        this.flushSpeakerAudio();
      }
      this.audioTicker = setTimeout(loop, DISCORD_FRAME_MS);
    };

    this.audioTicker = setTimeout(loop, DISCORD_FRAME_MS);
  }

  flushSpeakerAudio() {
    const turn = this.speakerReceiver.peekTurn();
    if (!turn) return;

    // Let the answer finish before forwarding speech that overlapped the preceding speaker.
    const queuedDuringPreviousTurn = turn.startedAt <= this.previousTurnEndedAt;
    const replyInProgress = Date.now() < this.replyWaitUntil || this.playback?.isActive();
    if (!this.turnState.turnSentAudio && queuedDuringPreviousTurn && replyInProgress) return;

    const frameCount = Math.min(turn.frames.length, MAX_FRAMES_PER_TICK);
    for (let frameIndex = 0; frameIndex < frameCount; frameIndex++) {
      this.forwardSpeakerFrame(turn.frames.shift(), turn.userId);
    }

    if (turn.ended && turn.frames.length === 0 && Date.now() >= this.turnState.turnMinForwardUntil) {
      this.finishSpeakerTurn();
    }
  }

  forwardSpeakerFrame(pcm16Mono, userId) {
    const playbackActive = this.playback?.isActive() ?? false;

    this.bargeInController.armIfPlaybackStartedBeforeTurn(
      playbackActive,
      this.turnState.turnSentAudio,
    );

    if (playbackActive && this.bargeInController.bargeInMode) {
      const decision = this.bargeInController.evaluateFrame(pcm16Mono, userId);
      if (decision.action === 'hold') {
        return;
      }

      if (decision.action === 'barge_in') {
        this.modelAudioGate.beginAwaitingServerAck();
        this.turnState.extendMinForward(config.localBargeInMinForwardMs);

        this.interruptPlayback();

        for (const chunk of decision.preRollChunks) {
          this.sendAudioChunkToGemini(chunk, userId);
        }
        return;
      }
    }

    this.sendAudioChunkToGemini(pcm16Mono, userId);
  }

  finishSpeakerTurn() {
    if (this.turnState.turnSentAudio && this.geminiSession.sendRealtime({ audioStreamEnd: true })) {
      this.previousTurnEndedAt = Date.now();
      this.replyWaitUntil = this.previousTurnEndedAt + MAX_REPLY_WAIT_MS;
    }
    this.speakerReceiver.removeTurn();
    this.turnState.reset();
    this.bargeInController.reset();
  }

  sendAudioChunkToGemini(pcm16Mono, userId) {
    if (!this.geminiSession?.ready) return;

    if (!this.turnState.turnSentAudio) {
      const speaker = getDiscordSpeaker({
        userId,
        voiceChannel: this.voiceChannel,
        client: this.client,
      });
      if (!this.geminiSession.setSpeaker(speaker)) return;
    }

    const sent = this.geminiSession.sendRealtime({
      audio: {
        data: pcm16Mono.toString('base64'),
        mimeType: `audio/pcm;rate=${GEMINI_INPUT_SAMPLE_RATE}`,
      },
    });
    if (sent) {
      this.turnState.turnSentAudio = true;
      if (this.modelAudioGate.isAwaitingServerAck()) {
        this.turnState.extendMinForward(config.localBargeInMinForwardMs);
      }
    }
  }

  pushGeminiAudioChunk(pcm24Mono) {
    this.playback?.pushGeminiAudioChunk(pcm24Mono);
  }

  interruptPlayback() {
    this.playback?.interrupt();
  }

  clearServerBargeInWait() {
    this.modelAudioGate.clear();
  }

  maybeReleaseStaleModelAudioGate() {
    this.modelAudioGate.maybeReleaseStaleModelAudioGate(config.serverInterruptFallbackMs);
  }

  resetTurnState() {
    this.previousTurnEndedAt = 0;
    this.replyWaitUntil = 0;
    this.turnState.reset();
    this.bargeInController.reset();
  }

  async resetForGeminiReconnect() {
    this.flushTtsBuffer({ interrupted: true });
    this.clearServerBargeInWait();
    this.interruptPlayback();
    this.resetTurnState();
    this.speakerReceiver?.reset();
  }

  async reconnectGemini(options = {}) {
    await this.geminiSession?.reconnect(options);
  }

  async resetGeminiSession() {
    this.geminiSession?.resetResumptionState();
    await this.reconnectGemini({ manual: true });
  }

  async stop() {
    this.destroyed = true;

    if (this.audioTicker) {
      clearTimeout(this.audioTicker);
      this.audioTicker = null;
    }

    if (this.detachConnectionLifecycle) {
      this.detachConnectionLifecycle();
      this.detachConnectionLifecycle = null;
    }

    this.clearServerBargeInWait();
    this.flushTtsBuffer({ interrupted: true });
    this.interruptPlayback();
    this.resetTurnState();
    this.speakerReceiver?.stop();
    this.playback?.stop();

    await this.geminiSession?.stop();

    this.voiceReady = false;

    try {
      this.connection?.destroy();
    } catch (error) {
      this.log('voice', 'Failed to destroy voice connection', error);
    }

    try {
      this.outputCodec?.delete?.();
    } catch (error) {
      this.log('voice', 'Failed to cleanup opus codecs', error);
    }

    this.outputCodec = null;
    this.connection = null;
    this.speakerReceiver = null;
    this.playback = null;
    this.geminiSession = null;
  }

  log(scope, ...args) {
    const prefix = `[${scope}:${this.guildId}]`;
    if (scope === 'gemini' && args.some((value) => value instanceof Error)) {
      console.error(prefix, ...args);
      return;
    }

    if (scope === 'voice' && args.some((value) => value instanceof Error)) {
      console.warn(prefix, ...args);
      return;
    }

    if (isImportantBridgeEvent(scope, args)) {
      logImportantEvent(prefix, ...args);
      return;
    }

    logRoutineAction(prefix, ...args);
  }
}

const GEMINI_IMPORTANT_MESSAGE_SNIPPETS = [
  'Setup complete',
  'Live connection opened',
  'Live connection closed',
  'Received goAway; reconnecting',
  'Live API rejected',
  'Scheduling reconnect attempt',
  'Entering degraded state',
  'Manual reset requested',
];

const VOICE_IMPORTANT_MESSAGE_SNIPPETS = [
  'Voice connection did not recover after disconnect; destroying bridge',
];

function isImportantBridgeEvent(scope, args) {
  const message = getFirstStringArg(args);
  if (!message) return false;

  if (scope === 'gemini') {
    return GEMINI_IMPORTANT_MESSAGE_SNIPPETS.some((snippet) => message.includes(snippet));
  }

  if (scope === 'voice') {
    return VOICE_IMPORTANT_MESSAGE_SNIPPETS.some((snippet) => message.includes(snippet));
  }

  return false;
}

function getFirstStringArg(args) {
  for (const value of args) {
    if (typeof value === 'string') return value;
  }

  return '';
}
