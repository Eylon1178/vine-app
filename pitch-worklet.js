/**
 * Hands the microphone to the note tracker in blocks of 1024 samples. Plain JavaScript in
 * public/ for the reason recorder.worklet.js is. Nothing is analysed here: the audio thread
 * only copies and posts, and its output is silent.
 */
class PitchFeed extends AudioWorkletProcessor {
  constructor() {
    super();
    this.block = new Float32Array(1024);
    this.filled = 0;
  }

  process(inputs) {
    const channel = inputs[0] && inputs[0][0];
    if (!channel) return true;
    this.block.set(channel, this.filled);
    this.filled += channel.length;
    if (this.filled >= this.block.length) {
      this.port.postMessage({ end: currentFrame + channel.length, samples: this.block },
        [this.block.buffer]);
      this.block = new Float32Array(1024);
      this.filled = 0;
    }
    return true;
  }
}

registerProcessor("vine-pitch", PitchFeed);
