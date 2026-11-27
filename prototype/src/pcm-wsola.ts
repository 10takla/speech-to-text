// Streaming WSOLA (Waveform Similarity Overlap-Add) time-stretcher for mono PCM speech.
// Changes playback speed while preserving voice pitch, with zero external dependencies.

export interface PcmSampleSource {
  readonly totalSamples: number;
  copyInto(startSample: number, target: Float32Array, length: number): void;
}

export class WsolaStretcher {
  private readonly halfWindow: number;
  private readonly windowSize: number;
  private readonly searchRadius: number;
  private readonly speed: number;
  private readonly hann: Float32Array;
  private readonly tail: Float32Array;
  private readonly template: Float32Array;
  private readonly searchBuf: Float32Array;
  private readonly frameBuf: Float32Array;

  private _inputPos: number;
  private prevPos: number;
  private started = false;
  private _finished = false;

  constructor(sampleRate: number, speed: number, startSample: number) {
    // 32 ms Hann window with 50% overlap (16 ms hop): consecutive windows sum to exactly 1.0.
    this.halfWindow = Math.max(64, Math.round(sampleRate * 0.016));
    this.windowSize = this.halfWindow * 2;
    // ±12 ms lag search covers speech fundamental periods down to ~83 Hz.
    this.searchRadius = Math.max(32, Math.round(sampleRate * 0.012));
    this.speed = speed;
    this._inputPos = Math.max(0, startSample);
    this.prevPos = Math.round(this._inputPos);

    this.hann = new Float32Array(this.windowSize);
    for (let i = 0; i < this.windowSize; i++) {
      this.hann[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / this.windowSize));
    }
    this.tail = new Float32Array(this.halfWindow);
    this.template = new Float32Array(this.halfWindow);
    this.searchBuf = new Float32Array(this.windowSize + this.searchRadius * 2);
    this.frameBuf = new Float32Array(this.windowSize);
  }

  get inputPos(): number {
    return this._inputPos;
  }

  get finished(): boolean {
    return this._finished;
  }

  /** Synthesizes up to `maxOutputSamples` stretched samples from `source`, or returns null if waiting for more input. */
  pull(source: PcmSampleSource, streamEnded: boolean, maxOutputSamples: number): Float32Array | null {
    if (this._finished) return null;
    const H = this.halfWindow;
    const W = this.windowSize;
    const maxFrames = Math.max(1, Math.floor(maxOutputSamples / H));
    const out = new Float32Array(maxFrames * H);
    let written = 0;

    while (written + H <= out.length) {
      if (!this.started) {
        const start = Math.max(0, Math.round(this._inputPos));
        if (!streamEnded && start + W > source.totalSamples) break;
        if (streamEnded && start >= source.totalSamples) {
          this._finished = true;
          break;
        }
        if (streamEnded && start + W > source.totalSamples) {
          const remaining = source.totalSamples - start;
          const tailOnly = new Float32Array(remaining);
          source.copyInto(start, tailOnly, remaining);
          this._inputPos = source.totalSamples;
          this._finished = true;
          return tailOnly;
        }
        source.copyInto(start, this.frameBuf, W);
        const fade = Math.min(64, H);
        for (let i = 0; i < H; i++) {
          out[i] = i < fade ? this.frameBuf[i] * (i / fade) : this.frameBuf[i];
          this.tail[i] = this.frameBuf[H + i] * this.hann[H + i];
        }
        this.prevPos = start;
        this._inputPos += H * this.speed;
        this.started = true;
        written += H;
        continue;
      }

      const nominal = Math.round(this._inputPos);
      if (!streamEnded && nominal + W + this.searchRadius > source.totalSamples) break;
      if (streamEnded && nominal + W > source.totalSamples) {
        out.set(this.tail, written);
        written += H;
        this._inputPos = source.totalSamples;
        this._finished = true;
        break;
      }

      const bestPos = this.findBestPosition(source, nominal);
      source.copyInto(bestPos, this.frameBuf, W);
      for (let i = 0; i < H; i++) {
        out[written + i] = this.tail[i] + this.frameBuf[i] * this.hann[i];
        this.tail[i] = this.frameBuf[H + i] * this.hann[H + i];
      }
      this.prevPos = bestPos;
      this._inputPos += H * this.speed;
      written += H;
    }

    return written > 0 ? out.subarray(0, written) : null;
  }

  private findBestPosition(source: PcmSampleSource, nominal: number): number {
    const H = this.halfWindow;
    const minPos = Math.max(0, nominal - this.searchRadius);
    const maxPos = Math.min(source.totalSamples - this.windowSize, nominal + this.searchRadius);
    const naturalPos = this.prevPos + H;
    if (maxPos <= minPos || naturalPos + H > source.totalSamples) return nominal;

    source.copyInto(naturalPos, this.template, H);
    let templateEnergy = 0;
    for (let i = 0; i < H; i += 4) templateEnergy += this.template[i] * this.template[i];
    if (templateEnergy < 1e-7) return nominal;

    const range = maxPos - minPos;
    source.copyInto(minPos, this.searchBuf, range + H);

    // Coarse search (lag step 2, sample stride 4) followed by fine ±2 sample lock.
    let bestK = nominal - minPos;
    let bestScore = -Infinity;
    for (let k = 0; k <= range; k += 2) {
      let dot = 0;
      let energy = 0;
      for (let i = 0; i < H; i += 4) {
        const sample = this.searchBuf[k + i];
        dot += this.template[i] * sample;
        energy += sample * sample;
      }
      const score = dot / (Math.sqrt(energy) + 1e-8);
      if (score > bestScore) {
        bestScore = score;
        bestK = k;
      }
    }

    const fineFrom = Math.max(0, bestK - 2);
    const fineTo = Math.min(range, bestK + 2);
    bestScore = -Infinity;
    for (let k = fineFrom; k <= fineTo; k++) {
      let dot = 0;
      let energy = 0;
      for (let i = 0; i < H; i++) {
        const sample = this.searchBuf[k + i];
        dot += this.template[i] * sample;
        energy += sample * sample;
      }
      const score = dot / (Math.sqrt(energy) + 1e-8);
      if (score > bestScore) {
        bestScore = score;
        bestK = k;
      }
    }

    return minPos + bestK;
  }
}
