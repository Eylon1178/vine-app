/**
 * The finishing stage on the whole mix: three bands of slow compression driven by the middle of
 * the picture, a little extra width in the top, a touch of saturation, and a ceiling.
 *
 * Every number comes from src/master.json, fitted by tools/master_fit.mjs to measurements of a
 * commercial mastering chain taken from the outside (audio in, audio out). Nothing here is
 * anyone else's code.
 *
 * The same class is what the fit and the checks run in Node, so what was measured is what plays.
 * Its only delay is the limiter's look-ahead, `latency`, which the clock is told about.
 */

const LIN = Math.LN10 / 20;

/** Biquads, direct form II transposed, on one channel. */
class Biquad {
  constructor([b0, b1, b2, a1, a2]) {
    this.b0 = b0; this.b1 = b1; this.b2 = b2; this.a1 = a1; this.a2 = a2;
    this.z1 = 0; this.z2 = 0;
  }
  run(x) {
    const y = this.b0 * x + this.z1;
    this.z1 = this.b1 * x - this.a1 * y + this.z2;
    this.z2 = this.b2 * x - this.a2 * y;
    return y;
  }
}

function design(kind, hz, q, gain, rate) {
  const w = (2 * Math.PI * Math.min(hz, rate * 0.45)) / rate;
  const cos = Math.cos(w), sin = Math.sin(w), alpha = sin / (2 * q), A = Math.pow(10, gain / 40);
  let b0, b1, b2, a0, a1, a2;
  if (kind === "lowpass" || kind === "highpass") {
    const s = kind === "lowpass" ? 1 - cos : 1 + cos;
    b0 = s / 2; b1 = kind === "lowpass" ? s : -s; b2 = s / 2;
    a0 = 1 + alpha; a1 = -2 * cos; a2 = 1 - alpha;
  } else if (kind === "peaking") {
    b0 = 1 + alpha * A; b1 = -2 * cos; b2 = 1 - alpha * A;
    a0 = 1 + alpha / A; a1 = -2 * cos; a2 = 1 - alpha / A;
  } else { // highshelf
    const r = 2 * Math.sqrt(A) * alpha;
    b0 = A * ((A + 1) + (A - 1) * cos + r);
    b1 = -2 * A * ((A - 1) + (A + 1) * cos);
    b2 = A * ((A + 1) + (A - 1) * cos - r);
    a0 = (A + 1) - (A - 1) * cos + r;
    a1 = 2 * ((A - 1) - (A + 1) * cos);
    a2 = (A + 1) - (A - 1) * cos - r;
  }
  return [b0 / a0, b1 / a0, b2 / a0, a1 / a0, a2 / a0];
}

/**
 * Three bands whose sum is flat: 12 dB/octave Linkwitz-Riley, the upper half inverted at each
 * crossing, and the low band passed through the second crossing's all-pass so it stays in step.
 */
class Split {
  constructor([f1, f2], rate) {
    const make = (kind, f) => new Biquad(design(kind, f, 0.5, 0, rate));
    this.lp1 = make("lowpass", f1); this.hp1 = make("highpass", f1);
    this.lp2 = make("lowpass", f2); this.hp2 = make("highpass", f2);
    this.lpA = make("lowpass", f2); this.hpA = make("highpass", f2);
    this.low = 0; this.mid = 0; this.high = 0;
  }
  run(x) {
    const low = this.lp1.run(x), rest = -this.hp1.run(x);
    this.low = this.lpA.run(low) - this.hpA.run(low);
    this.mid = this.lp2.run(rest);
    this.high = -this.hp2.run(rest);
  }
}

/**
 * One band's gain, from the level of the middle: its power over a short window, through the
 * curve, and the cut that asks for followed twice — once quickly, once slowly — and mixed.
 */
class Band {
  constructor(p, rate) {
    const k = (seconds, every) => 1 - Math.exp(-every / (Math.max(seconds, 1e-5) * rate));
    this.p = p;
    this.window = k(p.window, 1);
    // The cut is worked out every 8 samples; the power runs on every one.
    this.a1 = k(p.attack, 8); this.r1 = k(p.release, 8);
    this.a2 = k(p.slowAttack, 8); this.r2 = k(p.slowRelease, 8);
    this.power = 0; this.fast = 0; this.slow = 0;
    this.gain = Math.exp(p.makeup * LIN); this.n = 0;
  }
  run(m) {
    this.power += (m * m - this.power) * this.window;
    if ((this.n++ & 7) === 0) {
      const { threshold, ratio, knee, mix, makeup } = this.p;
      // Twice the power, so a steady tone reads as its peak.
      const over = 10 * Math.log10(2 * this.power + 1e-12) - threshold, slope = 1 / ratio - 1;
      let want = 0;
      if (2 * Math.abs(over) < knee) want = (slope * (over + knee / 2) ** 2) / (2 * knee);
      else if (over > 0) want = slope * over;
      this.fast += (want - this.fast) * (want < this.fast ? this.a1 : this.r1);
      this.slow += (want - this.slow) * (want < this.slow ? this.a2 : this.r2);
      this.gain = Math.exp((mix * this.fast + (1 - mix) * this.slow + makeup) * LIN);
    }
    return this.gain;
  }
}

/** Points between the samples, so the ceiling holds for the waveform and not only its dots. */
const TAPS = 12;
const PHASES = [1, 2, 3].map((p) => Float64Array.from({ length: TAPS }, (_, i) => {
  const t = i - (TAPS / 2 - 1) - p / 4;
  return (Math.sin(Math.PI * t) / (Math.PI * t)) * (0.5 + 0.5 * Math.cos((Math.PI * t) / (TAPS / 2)));
}));

class Limiter {
  constructor(p, rate) {
    this.gainIn = Math.exp(p.gain * LIN);
    this.ceiling = Math.exp(p.ceiling * LIN);
    this.release = 1 - Math.exp(-1 / (p.release * rate));
    /** Peaks are first rounded off this far over the ceiling; the gain below deals with the rest. */
    this.over = Math.exp(p.clip * LIN);
    /** How far ahead it looks, samples: the only delay in the whole chain. */
    this.ahead = Math.max(16, Math.round(p.lookahead * rate));
    this.latency = this.ahead + TAPS / 2;
    this.l = new Float64Array(this.latency); this.r = new Float64Array(this.latency);
    this.hl = new Float64Array(TAPS); this.hr = new Float64Array(TAPS);
    // The smallest gain wanted in the window (a queue kept in rising order), then averaged
    // over the same length, so it arrives at the peak exactly and never steps.
    this.qv = new Float64Array(this.ahead + 2); this.qt = new Float64Array(this.ahead + 2);
    this.head = 0; this.tail = 0;
    this.avg = new Float64Array(this.ahead).fill(1); this.sum = this.ahead;
    this.held = 1; this.t = 0; this.at = 0; this.outL = 0; this.outR = 0; this.gain = 1;
  }

  peak(history, x) {
    history.copyWithin(0, 1);
    history[TAPS - 1] = x;
    let top = Math.abs(history[TAPS / 2 - 1]);
    for (const h of PHASES) {
      let s = 0;
      for (let i = 0; i < TAPS; i++) s += history[i] * h[i];
      if (s > top) top = s; else if (-s > top) top = -s;
    }
    return top;
  }

  run(l, r) {
    // Shaving the very tips keeps the loudness that pulling the whole mix down would lose.
    // Done before the peak is measured, so the ceiling holds for what comes out of it too.
    const most = this.ceiling * this.over;
    l = this.round(l * this.gainIn, most); r = this.round(r * this.gainIn, most);
    const top = Math.max(this.peak(this.hl, l), this.peak(this.hr, r));
    const want = top > this.ceiling ? this.ceiling / top : 1;
    const size = this.qv.length, t = this.t++;
    while (this.tail !== this.head && this.qv[(this.tail - 1 + size) % size] >= want) {
      this.tail = (this.tail - 1 + size) % size;
    }
    this.qv[this.tail] = want; this.qt[this.tail] = t; this.tail = (this.tail + 1) % size;
    while (this.qt[this.head] <= t - this.ahead - 1) this.head = (this.head + 1) % size;
    const low = this.qv[this.head];
    this.held = low < this.held ? low : this.held + (low - this.held) * this.release;
    const a = t % this.ahead;
    this.sum += this.held - this.avg[a];
    this.avg[a] = this.held;
    const gain = Math.min(1, this.sum / this.ahead);
    this.gain = gain;
    const i = this.at;
    this.outL = this.l[i] * gain; this.outR = this.r[i] * gain;
    this.l[i] = l; this.r[i] = r;
    this.at = (i + 1) % this.latency;
    // Only rounding error ever reaches this.
    const c = this.ceiling;
    if (this.outL > c) this.outL = c; else if (this.outL < -c) this.outL = -c;
    if (this.outR > c) this.outR = c; else if (this.outR < -c) this.outR = -c;
  }

  /** Untouched up to 80% of `most`, then bending into it. Never past it. */
  round(v, most) {
    const a = v < 0 ? -v : v, knee = most * 0.8;
    if (a <= knee) return v;
    const room = most - knee, out = knee + room * Math.tanh((a - knee) / room);
    return v < 0 ? -out : out;
  }
}

class MasterChain {
  constructor(params, rate) {
    this.mid = new Split(params.crossovers, rate);
    this.side = new Split(params.crossovers, rate);
    this.bands = params.bands.map((p) => new Band(p, rate));
    this.sideShelf = new Biquad(design("highshelf", params.side.hz, Math.SQRT1_2, params.side.gain, rate));
    const tone = () => params.tone.map((t) => new Biquad(design(t.kind, t.hz, t.q, t.gain, rate)));
    this.toneL = tone(); this.toneR = tone();
    this.drive = params.drive;
    this.limiter = params.limiter ? new Limiter(params.limiter, rate) : null;
    this.latency = this.limiter ? this.limiter.latency : 0;
    this.outL = 0; this.outR = 0;
  }

  run(l, r) {
    const m = (l + r) / 2, s = (l - r) / 2;
    const M = this.mid, S = this.side;
    M.run(m); S.run(s);
    const g0 = this.bands[0].run(M.low), g1 = this.bands[1].run(M.mid), g2 = this.bands[2].run(M.high);
    const mid = M.low * g0 + M.mid * g1 + M.high * g2;
    const side = this.sideShelf.run(S.low * g0 + S.mid * g1 + S.high * g2);
    let a = mid + side, b = mid - side;
    for (const f of this.toneL) a = f.run(a);
    for (const f of this.toneR) b = f.run(b);
    // Odd harmonics only, unity for quiet signals.
    const d = this.drive;
    if (d > 0) { a = Math.tanh(a * d) / d; b = Math.tanh(b * d) / d; }
    if (this.limiter) {
      this.limiter.run(a, b);
      this.outL = this.limiter.outL; this.outR = this.limiter.outR;
    } else {
      this.outL = a; this.outR = b;
    }
  }

  process(inL, inR, outL, outR) {
    for (let i = 0; i < outL.length; i++) {
      // A whisper of noise far below hearing keeps the filters out of denormals in silence.
      const dust = i & 1 ? 1e-20 : -1e-20;
      this.run((inL ? inL[i] : 0) + dust, (inR ? inR[i] : 0) + dust);
      outL[i] = this.outL; outR[i] = this.outR;
    }
  }
}

if (typeof registerProcessor === "function") {
  registerProcessor("master", class extends AudioWorkletProcessor {
    constructor(options) {
      super();
      this.chain = new MasterChain(options.processorOptions.params, sampleRate);
      this.alive = true;
      this.port.onmessage = () => { this.alive = false; };
    }

    process(inputs, outputs) {
      const input = inputs[0], output = outputs[0];
      this.chain.process(input[0], input[1] ?? input[0], output[0], output[1]);
      return this.alive;
    }
  });
}
