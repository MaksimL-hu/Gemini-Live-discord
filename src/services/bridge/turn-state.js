export class TurnState {
  constructor() {
    this.reset();
  }

  extendMinForward(durationMs) {
    this.turnMinForwardUntil = Math.max(this.turnMinForwardUntil, Date.now() + durationMs);
  }

  reset() {
    this.turnSentAudio = false;
    this.turnMinForwardUntil = 0;
  }
}
