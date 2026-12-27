class PCMProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const opts = (options && options.processorOptions) || {};
    this.targetRate = opts.targetRate || 16000;
    this.ratio = sampleRate / this.targetRate;
    this.acc = 0;
    this.sum = 0;
    this.count = 0;
    this.out = [];
    this.flushEvery = Math.round(this.targetRate / 10);
  }

  pushOut(value) {
    this.out.push(value);
    if (this.out.length >= this.flushEvery) {
      this.flush();
    }
  }

  flush() {
    if (this.out.length === 0) return;
    const pcm = new Int16Array(this.out.length);
    for (let i = 0; i < this.out.length; i++) {
      let s = this.out[i];
      if (s > 1) s = 1;
      else if (s < -1) s = -1;
      pcm[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
    }
    this.out = [];
    this.port.postMessage(pcm.buffer, [pcm.buffer]);
  }

  process(inputs) {
    const channel = inputs[0] && inputs[0][0];
    if (!channel) return true;

    if (this.ratio <= 1.0001) {
      for (let i = 0; i < channel.length; i++) {
        this.pushOut(channel[i]);
      }
      return true;
    }

    for (let i = 0; i < channel.length; i++) {
      this.sum += channel[i];
      this.count += 1;
      this.acc += 1;
      if (this.acc >= this.ratio) {
        this.acc -= this.ratio;
        this.pushOut(this.sum / this.count);
        this.sum = 0;
        this.count = 0;
      }
    }
    return true;
  }
}

registerProcessor("pcm-processor", PCMProcessor);
