import { EndBehaviorType } from '@discordjs/voice';
import {
  GEMINI_MONO_FRAME_BYTES,
  discordPcm48StereoToGemini16Mono,
} from '../audio/pcm.js';

const MAX_PENDING_TURNS = 16;

export class SpeakerAudioReceiver {
  constructor({ receiver, createDecoder, speechEndMs, queueCapFrames, shouldAcceptUser, log }) {
    this.receiver = receiver;
    this.createDecoder = createDecoder;
    this.speechEndMs = speechEndMs;
    this.queueCapFrames = queueCapFrames;
    this.shouldAcceptUser = shouldAcceptUser;
    this.log = log;
    this.activeTurns = new Map();
    this.pendingTurns = [];
    this.started = false;
    this.onSpeakingStart = this.onSpeakingStart.bind(this);
  }

  start() {
    if (this.started) return;
    this.receiver.speaking.on('start', this.onSpeakingStart);
    this.started = true;
  }

  stop() {
    this.receiver.speaking.off('start', this.onSpeakingStart);
    this.started = false;
    for (const turn of this.activeTurns.values()) {
      turn.ended = true;
      turn.decoder = null;
      turn.stream.destroy();
    }
    this.activeTurns.clear();
    this.pendingTurns.length = 0;
  }

  reset() {
    this.stop();
    this.start();
  }

  peekTurn() {
    return this.pendingTurns[0];
  }

  removeTurn() {
    this.pendingTurns.shift();
  }

  onSpeakingStart(userId) {
    if (this.activeTurns.has(userId) || !this.shouldAcceptUser(userId)) return;
    if (this.pendingTurns.length >= MAX_PENDING_TURNS) {
      this.log('voice', 'Speaker queue is full; skipped a new turn');
      return;
    }

    let decoder;
    let stream;
    try {
      decoder = this.createDecoder();
      stream = this.receiver.subscribe(userId, {
        end: { behavior: EndBehaviorType.AfterSilence, duration: this.speechEndMs },
      });
    } catch (error) {
      this.log('voice', 'Failed to subscribe to a speaker', error);
      return;
    }

    const turn = {
      userId,
      startedAt: Date.now(),
      stream,
      decoder,
      frames: [],
      partial: Buffer.alloc(0),
      droppedFrames: 0,
      ended: false,
    };
    this.activeTurns.set(userId, turn);
    this.pendingTurns.push(turn);

    stream.on('data', (packet) => this.receivePacket(turn, packet));
    stream.once('end', () => this.endTurn(turn));
    stream.once('close', () => this.endTurn(turn));
    stream.once('error', (error) => {
      this.log('voice', 'Speaker stream failed', error);
      this.endTurn(turn);
      stream.destroy();
    });
  }

  receivePacket(turn, packet) {
    if (turn.ended || !Buffer.isBuffer(packet) || packet.length < 2) return;

    let pcm;
    try {
      pcm = discordPcm48StereoToGemini16Mono(Buffer.from(turn.decoder.decode(packet)));
    } catch (error) {
      this.log('voice', 'Failed to decode a speaker packet', error);
      return;
    }

    const audio = turn.partial.length ? Buffer.concat([turn.partial, pcm]) : pcm;
    let offset = 0;
    while (offset + GEMINI_MONO_FRAME_BYTES <= audio.length) {
      this.enqueueFrame(turn, audio.subarray(offset, offset + GEMINI_MONO_FRAME_BYTES));
      offset += GEMINI_MONO_FRAME_BYTES;
    }
    turn.partial = audio.subarray(offset);
  }

  enqueueFrame(turn, frame) {
    if (turn.frames.length < this.queueCapFrames) {
      turn.frames.push(frame);
    } else {
      turn.droppedFrames++;
    }
  }

  endTurn(turn) {
    if (turn.ended) return;
    turn.ended = true;
    this.activeTurns.delete(turn.userId);
    turn.decoder = null;
    if (turn.partial.length) {
      const frame = Buffer.alloc(GEMINI_MONO_FRAME_BYTES);
      turn.partial.copy(frame);
      this.enqueueFrame(turn, frame);
    }
    turn.partial = null;
    if (turn.droppedFrames) {
      this.log('voice', `Dropped ${turn.droppedFrames} frames for ${turn.userId} after its buffer filled`);
    }
  }
}
