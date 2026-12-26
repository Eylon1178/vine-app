/**
 * A compressor with no look-ahead, so no delay.
 *
 * The browser's own DynamicsCompressorNode delays everything through it by a fixed 6 ms in
 * Chrome and Safari alike — measured, tools/latency_check.mjs — to look ahead at peaks. The
 * player's own sound went through three of them (the mic, its channel, the master glue) and a
 * limiter, which is 24 ms of the 31 ms the app added between the guitar and the ears. A
 * monitor that late is felt before it is heard. This one reacts to what has already arrived,
 * like an analogue compressor does, and adds nothing.
 *
 * Same five parameters as the native node, same names and units, so the code driving it does
 * not change; and the native node's automatic make-up gain, so swapping it does not move any
 * level anyone set. Stereo-linked: one gain for every channel, or the image wanders.
 *
 * processorOptions.limit adds a soft ceiling after the gain. Without look-ahead a 1 ms attack
 * lets the very front of a transient past; the ceiling catches that instead of the speaker.
 */

const DB = 20 / Math.LN10;          // natural log to dB
const BLOCK = 8;                    // samples per gain computation; the envelope runs per sample

class Dynamics extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [
      { name: "threshold", defaultValue: -24, minValue: -100, maxValue: 0, automationRate: "k-rate" },
      { name: "knee", defaultValue: 30, minValue: 0, maxValue: 40, automationRate: "k-rate" },
      { name: "ratio", defaultValue: 12, minValue: 1, maxValue: 20, automationRate: "k-rate" },
      { name: "attack", defaultValue: 0.003, minValue: 0, maxValue: 1, automationRate: "k-rate" },
      { name: "release", defaultValue: 0.25, minValue: 0, maxValue: 1, automationRate: "k-rate" },
    ];
  }

  constructor(options) {
    super();
    this.limit = Boolean(options?.processorOptions?.limit);
    this.env = 0;              // gain reduction, dB, <= 0
    this.deepest = 0;          // for the meter
    this.sinceReport = 0;
  }

  /** Static curve: the reduction, in dB, for a level in dB. Quadratic soft knee. */
  curve(level, threshold, knee, ratio) {
    const over = level - threshold;
    const slope = 1 / ratio - 1;
    if (knee > 0 && Math.abs(over) <= knee / 2) {
      const x = over + knee / 2;
      return (slope * x * x) / (2 * knee);
    }
    return over > 0 ? slope * over : 0;
  }

  process(inputs, outputs, parameters) {
    const input = inputs[0];
    const output = outputs[0];
    if (!output || output.length === 0) return true;
    if (!input || input.length === 0) {
      for (const ch of output) ch.fill(0);
      return true;
    }
    const threshold = parameters.threshold[0];
    const knee = parameters.knee[0];
    const ratio = parameters.ratio[0];
    const frames = output[0].length;
    const channels = Math.min(input.length, output.length);

    // Ratio 1 is a straight wire, exactly — a compressor at zero must not colour anything.
    if (ratio <= 1.0001 && !this.limit) {
      for (let c = 0; c < output.length; c++) output[c].set(input[Math.min(c, input.length - 1)]);
      this.env = 0;
      return true;
    }

    const attack = Math.max(parameters.attack[0], 1e-4);
    const release = Math.max(parameters.release[0], 1e-3);
    const down = Math.exp(-1 / (attack * sampleRate));
    const up = Math.exp(-1 / (release * sampleRate));
    // The native node's make-up: (1 / gain at 0 dBFS) ^ 0.6. The limiter takes none.
    const makeup = this.limit ? 0 : -0.6 * this.curve(0, threshold, knee, ratio);
    const ceiling = Math.pow(10, Math.min(threshold, -0.1) / 20) * 1.05;

    for (let start = 0; start < frames; start += BLOCK) {
      const end = Math.min(frames, start + BLOCK);
      let peak = 0;
      for (let i = start; i < end; i++) {
        for (let c = 0; c < channels; c++) {
          const v = Math.abs(input[c][i]);
          if (v > peak) peak = v;
        }
      }
      const level = peak > 1e-6 ? Math.log(peak) * DB : -120;
      const want = this.curve(level, threshold, knee, ratio);
      // Toward more reduction at the attack rate, back at the release rate.
      const coeff = Math.pow(want < this.env ? down : up, end - start);
      this.env = want + (this.env - want) * coeff;
      if (this.env < this.deepest) this.deepest = this.env;
      const gain = Math.pow(10, (this.env + makeup) / 20);
      for (let c = 0; c < output.length; c++) {
        const from = input[Math.min(c, input.length - 1)];
        const to = output[c];
        for (let i = start; i < end; i++) {
          let v = from[i] * gain;
          if (this.limit) {
            // Soft above the ceiling: tanh shape, never past it.
            const a = Math.abs(v);
            if (a > ceiling * 0.9) {
              const knee0 = ceiling * 0.9;
              const room = ceiling - knee0;
              v = Math.sign(v) * (knee0 + room * Math.tanh((a - knee0) / room));
            }
          }
          to[i] = v;
        }
      }
    }

    this.sinceReport += frames;
    if (this.sinceReport >= 2048) {
      this.port.postMessage(this.deepest);
      this.deepest = this.env;
      this.sinceReport = 0;
    }
    return true;
  }
}

registerProcessor("dynamics", Dynamics);
