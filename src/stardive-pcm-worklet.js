// Dedicated-thread AudioWorkletProcessor for StarDive Vertex Gemini Live (16kHz PCM16LE).
class StarDivePcmProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.targetRate = 16000;
    this.ratio = Math.max(1, sampleRate / this.targetRate);
    this.pos = 0;
    this.outChunkSamples = 2048; // ~128ms @ 16kHz
    this.buf = new Int16Array(this.outChunkSamples);
    this.bufLen = 0;
    this.port.onmessage = (e) => {
      if (e.data && e.data.type === 'flush' && this.bufLen > 0) {
        this._emit();
      }
    };
  }
  _emit() {
    const out = this.buf.slice(0, this.bufLen);
    this.bufLen = 0;
    this.port.postMessage(out.buffer, [out.buffer]);
  }
  process(inputs) {
    const input = inputs && inputs[0];
    if (!input || !input[0] || !input[0].length) return true;
    const ch = input[0];
    if (sampleRate === this.targetRate) {
      for (let i = 0; i < ch.length; i++) {
        const v = Math.max(-1, Math.min(1, ch[i]));
        this.buf[this.bufLen++] = v < 0 ? v * 0x8000 : v * 0x7fff;
        if (this.bufLen >= this.outChunkSamples) this._emit();
      }
      return true;
    }
    let idx = this.pos;
    while (idx < ch.length) {
      const i0 = Math.floor(idx);
      const i1 = Math.min(ch.length - 1, i0 + 1);
      const frac = idx - i0;
      const s = ch[i0] * (1 - frac) + ch[i1] * frac;
      const v = Math.max(-1, Math.min(1, s));
      this.buf[this.bufLen++] = v < 0 ? v * 0x8000 : v * 0x7fff;
      if (this.bufLen >= this.outChunkSamples) this._emit();
      idx += this.ratio;
    }
    this.pos = idx - ch.length;
    return true;
  }
}
registerProcessor('stardive-pcm-processor', StarDivePcmProcessor);
