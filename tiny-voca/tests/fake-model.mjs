// A tiny-voca "file" with random weights in the real shapes (from config.py), for exact-equivalence tests.
import { SYMBOLS } from "../dizione/symbols.js";
export function fakeFile(seed = 1) {
  const model = { sample_rate: 24000, hop: 256, n_fft: 1024, n_mels: 80, f0_min: 50, f0_max: 600, speakers: ["F2", "M2"],
    vocab_size: SYMBOLS.length, channels: 192, heads: 4, feedforward: 640, kernel: 7, encoder_layers: 4, prosody_layers: 2,
    acoustic_layers: 5, dropout: 0.1, predictor_channels: 128, synth_fft: 512, synth_hop: 128, noise_fft: 256, noise_hop: 64,
    cep_causal: 80, cep_anti: 16, noise_cep: 32, harmonic_limit: 0.47, max_tokens: 512, max_frames: 3000, pitch_reference_hz: 200 };
  let s = seed >>> 0;
  const rnd = () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296 - 0.5; };
  const tensors = {};
  const put = (name, shape, scale = 0.08, base = null) => {
    const n = shape.reduce((a, b) => a * b, 1), data = new Float32Array(n);
    for (let i = 0; i < n; i++) data[i] = rnd() * 2 * scale;
    if (base) base.forEach((v, i) => { data[i] += v; });
    tensors["model/" + name] = { shape, data };
  };
  const C = model.channels, P = model.predictor_channels;
  const lin = (name, out, inp, bias = null) => { put(name + ".weight", [out, inp], 1 / Math.sqrt(inp)); put(name + ".bias", [out], 0.02, bias); };
  const norm = (name, w) => { put(name + ".weight", [w], 0.05, new Array(w).fill(1)); put(name + ".bias", [w], 0.02); };
  const stack = (name, layers) => {
    norm(name + ".norm", C);
    for (let i = 0; i < layers; i++) {
      const at = `${name}.blocks.${i}.`;
      norm(at + "norm1", C); lin(at + "attention.qkv", 3 * C, C); lin(at + "attention.out", C, C); norm(at + "norm2", C);
      put(at + "depthwise.weight", [C, 1, model.kernel], 0.3); put(at + "depthwise.bias", [C], 0.02);
      lin(at + "expand", model.feedforward, C); lin(at + "project", C, model.feedforward);
    }
  };
  put("tokens.weight", [SYMBOLS.length, C], 0.5); put("stress.weight", [3, C], 0.3);
  put("voices.weight", [2, C], 0.3); put("frame_voices.weight", [2, C], 0.3);
  stack("encoder", model.encoder_layers);
  put("duration.conv1.weight", [P, C, 3], 0.1); put("duration.conv1.bias", [P], 0.02); norm("duration.norm1", P);
  put("duration.conv2.weight", [P, P, 3], 0.1); put("duration.conv2.bias", [P], 0.02); norm("duration.norm2", P);
  lin("duration.out", 2, P, [1.7, 0.3]);                 // ~4.5 frames per phoneme, pauses sometimes present
  lin("frame_position", C, 3);
  stack("prosody_stack", model.prosody_layers);
  lin("prosody_head", 3, C, [0.1, 0.5, 0]);             // pitch near 220 Hz, mostly voiced
  lin("prosody_projection", C, 3);
  stack("acoustic_stack", model.acoustic_layers);
  lin("vocoder.harmonic", model.cep_causal + model.cep_anti + model.hop / model.synth_hop, C, [-1.5]);
  lin("vocoder.noise", model.noise_cep + model.hop / model.noise_hop, C, [-2.5]);
  const vocab = Object.fromEntries(SYMBOLS.map((sym, i) => [sym, i]));
  const files = { "config.json": new TextEncoder().encode(JSON.stringify({ model, vocab })) };
  return { meta: {}, tensors, files, keys: {} };
}
