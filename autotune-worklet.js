/**
 * A pitch shifter, small enough to steer note by note.
 *
 * Autotune is two separate jobs and only one of them is interesting. Deciding *where* a note
 * should go needs to know the chord, so it lives in the main thread next to the harmony. Moving
 * the sound there has to happen on every sample without ever being late, so it lives here.
 *
 * The method is overlap-add with two grains. One read pointer sliding through a recording plays
 * it back at a different pitch, but it eventually collides with the writing pointer and clicks.
 * Two pointers half a grain apart, each faded in and out by a Hann window, hand over to each
 * other before that happens. Hann windows offset by half a cycle sum to exactly one, so the
 * handover is silent — not approximately, exactly, which is the whole reason to pick that
 * window over a prettier-looking one.
 *
 * Plain JavaScript in public/ on purpose: a worklet is loaded by URL at runtime, so a TypeScript
 * file imported with ?url compiles to something the browser is asked to run as a module and
 * cannot.
 */

/** About 21 ms at 48 kHz. Long enough to carry a low note, short enough not to smear a pick. */
const GRAIN = 1024;

/** A power of two so the wrap is a mask. Comfortably longer than one grain. */
const BUFFER = 1 << 15;
const MASK = BUFFER - 1;

/** Hann. The one property that matters: w(p) + w(p + 0.5) === 1 for every p. */
function window(phase) {
  return 0.5 - 0.5 * Math.cos(2 * Math.PI * phase);
}

class Autotune extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [
      {
        // How far to move the sound, as a frequency multiplier. 1 is "leave it alone".
        name: "ratio",
        defaultValue: 1,
        minValue: 0.5,
        maxValue: 2,
        automationRate: "a-rate",
      },
    ];
  }

  constructor() {
    super();
    this.buffer = new Float32Array(BUFFER);
    this.write = 0;
    this.phase = 0;
  }

  /** Read `behind` samples back from the write pointer, between samples as well as on them. */
  read(behind) {
    const at = this.write - behind;
    const whole = Math.floor(at);
    const fraction = at - whole;
    const a = this.buffer[whole & MASK];
    const b = this.buffer[(whole + 1) & MASK];
    return a + (b - a) * fraction;
  }

  process(inputs, outputs, parameters) {
    const input = inputs[0]?.[0];
    const output = outputs[0]?.[0];
    if (!output) return true;

    // No input yet is not the same as finished. A microphone that has not delivered its first
    // block would silently kill this node for the rest of the session if we returned false.
    if (!input) {
      output.fill(0);
      return true;
    }

    const ratios = parameters.ratio;
    const steady = ratios.length === 1;

    for (let i = 0; i < output.length; i++) {
      this.buffer[this.write & MASK] = input[i];
      this.write++;

      const ratio = steady ? ratios[0] : ratios[i];

      // Unshifted means no grain machinery at all: read the sample just written. Worth special
      // casing, because it is what happens most of the time and it has to be transparent.
      if (ratio === 1) {
        output[i] = input[i];
        this.phase = 0;
        continue;
      }

      const other = this.phase + 0.5 - Math.floor(this.phase + 0.5);
      output[i] = window(this.phase) * this.read(GRAIN * this.phase)
        + window(other) * this.read(GRAIN * other);

      // Reading faster than writing is a higher pitch, and means the delay has to shrink.
      this.phase += (1 - ratio) / GRAIN;
      this.phase -= Math.floor(this.phase);
    }

    return true;
  }
}

registerProcessor("autotune", Autotune);
