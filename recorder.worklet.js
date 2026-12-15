/**
 * The recorder, running in the audio thread.
 *
 * Plain JavaScript, and in public/ rather than src/, on purpose. An AudioWorklet is loaded by
 * URL and parsed by the audio engine itself, not by the bundler — so when this was a .ts file
 * imported with ?url, Vite inlined it as a base64 data URL containing raw TypeScript, which the
 * engine would have choked on at the first `declare const`. It built cleanly and would have
 * failed only on the device. Served verbatim from public/, what the engine parses is what is
 * written here.
 *
 * It does nothing clever: it posts raw blocks of microphone samples to the main thread, which
 * owns the ring buffer. That split is the point. The audio thread must never stall — a late
 * block is a glitch, not a slow function — so there is no allocation, no analysis and no
 * decision-making here, only a copy and a post.
 *
 * It also reports the frame it started at, which is the only trustworthy position: currentFrame
 * advances with the hardware, so the main thread can line audio time up with sample positions
 * exactly, instead of subtracting from a clock it read some unknown time later.
 */
class Recorder extends AudioWorkletProcessor {
  constructor() {
    super();
    this.started = false;
  }

  process(inputs) {
    const channel = inputs[0] && inputs[0][0];
    if (!channel) return true;
    if (!this.started) {
      this.started = true;
      this.port.postMessage({ type: "start", frame: currentFrame, sampleRate });
    }
    // A copy, not the buffer itself: the engine reuses it for the next block, so posting it
    // would send audio that is overwritten before it is read.
    this.port.postMessage({ type: "block", samples: new Float32Array(channel) });
    return true;
  }
}

registerProcessor("vine-recorder", Recorder);
