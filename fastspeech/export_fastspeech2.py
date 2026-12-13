#!/usr/bin/env python3
"""
Export FastSpeech 2 (ESPnet FastSpeech2Conformer, LJSpeech) + HiFi-GAN to ONNX for
fast in-browser inference, exposing every control the architecture has.

WHAT YOU GET (in --out, default ./fs2_onnx):
  fastspeech2.onnx          text -> mel + prosody, with full prosody controls   (fp32)
  fastspeech2.int8.onnx     same, MatMul weights int8 (fast on WASM/CPU)        (--int8)
  hifigan.onnx              mel -> waveform                                       (fp32)
  hifigan.fp16.onnx         same in fp16 (fast on WebGPU with shader-f16)         (--fp16)
  fastspeech2_hifigan.onnx  both in one graph, for the simplest integration       (--combined)
  vocab.json                phoneme token -> id
  manifest.json             sample rate, hop length, inputs + defaults, parity and timing results

WHY IT IS FASTER THAN A NAIVE EXPORT
  * Acoustic model and vocoder are separate, so you can run the small, dynamic-shaped
    acoustic model on WASM and the convolution-heavy vocoder on WebGPU, and re-run only
    what changed when editing prosody.
  * The length regulator is rewritten as CumSum + compare + Gather (no Loop / repeat_interleave),
    which every ONNX Runtime Web backend runs natively.
  * Weight norm removed, constants folded, graph simplified (onnxsim if installed) and
    ORT "basic" offline optimisation applied (only standard ONNX ops, so it is safe for WebGPU).
  * Optional fp16 vocoder and int8 acoustic model. Every variant is checked against PyTorch.

ACOUSTIC MODEL INPUTS (batch size is fixed to 1; T = number of phoneme tokens)
  input_ids          int64   [1,T]  phoneme ids from vocab.json (end with the eos id, see manifest)
  speed              float32 [1]    global speaking rate, >1 = faster (divides durations)
  duration_scale     float32 [1,T]  per-phoneme duration multiplier (1 = predicted)
  duration_override  float32 [1,T]  per-phoneme duration in frames; NaN = use predicted
  pitch_shift        float32 [1]    added to every phoneme's pitch (normalised log-F0 units)
  pitch_range        float32 [1]    scales pitch around the utterance mean (0 = monotone, 1 = as predicted)
  pitch_override     float32 [1,T]  absolute per-phoneme pitch; NaN = use (adjusted) prediction
  energy_shift       float32 [1]    same as pitch, for loudness/energy
  energy_range       float32 [1]
  energy_override    float32 [1,T]
  speaker_ids        int64   [1]    only if the model was trained multi-speaker
  lang_ids           int64   [1]    only if multi-lingual
  speaker_embedding  float32 [1,D]  only if the model takes x-vectors / speaker embeddings

ACOUSTIC MODEL OUTPUTS
  mel [1,F,80], durations int64 [1,T] (frames actually used), pitch [1,T], energy [1,T] (values used),
  pred_durations / pred_pitch / pred_energy [1,T] (the model's own predictions, before your edits).
  One frame = hop_length / sample_rate seconds (see manifest; 256/22050 = 11.6 ms for this model).
  Pitch and energy are in the model's normalised units (roughly z-scores of token-averaged log-F0
  and energy for the LJSpeech speaker), so use pred_* as the reference when editing.

Typical editing loop: run once with defaults, show pred_* in a UI, then send overrides/scales back.

USAGE
  pip install torch transformers g2p-en onnx onnxruntime onnxsim onnxconverter-common
  python export_fastspeech2.py --fp16 --int8 --combined
  python export_fastspeech2.py --fp16-only fs2_onnx      # just rebuild the fp16 vocoder in an existing folder
"""

import argparse
import json
import math
import shutil
import sys
import time
from pathlib import Path

import numpy as np
import torch
from torch import nn

NAN = float("nan")
TEST_SENTENCES = [
    "Hello world.",
    "Printing, in the only sense with which we are at present concerned, differs from most "
    "if not from all the arts and crafts represented in the exhibition.",
]


def log(*a):
    print(*a, flush=True)


# --------------------------------------------------------------------------------------
# Wrappers
# --------------------------------------------------------------------------------------
class Acoustic(nn.Module):
    """Re-implements FastSpeech2ConformerModel inference with every variance input exposed."""

    def __init__(self, model):
        super().__init__()
        self.m = model
        self.has_spk_id = getattr(model, "speaker_id_embedding", None) is not None
        self.has_lang = getattr(model, "language_id_embedding", None) is not None
        self.has_spk_emb = getattr(model, "projection", None) is not None
        self.offset = float(getattr(model.duration_predictor, "log_domain_offset", 1.0))

    def extra_input_names(self):
        n = []
        if self.has_spk_id:
            n.append("speaker_ids")
        if self.has_lang:
            n.append("lang_ids")
        if self.has_spk_emb:
            n.append("speaker_embedding")
        return n

    def encode(self, input_ids, spk=None, lang=None, semb=None):
        m = self.m
        attn = torch.ones_like(input_ids, dtype=torch.float32)
        out = m.encoder(input_ids, attn.unsqueeze(-2), return_dict=False)
        hs = out[0]
        if spk is not None:
            hs = hs + m.speaker_id_embedding(spk.view(-1)).unsqueeze(1)
        if lang is not None:
            hs = hs + m.language_id_embedding(lang.view(-1)).unsqueeze(1)
        if semb is not None:
            e = nn.functional.normalize(semb).unsqueeze(1).expand(-1, hs.size(1), -1)
            hs = m.projection(torch.cat([hs, e], dim=-1))
        return hs, attn

    def predict(self, hs, attn):
        m = self.m
        dmask = ~attn.bool()
        pitch = m.pitch_predictor(hs, dmask.unsqueeze(-1)).squeeze(-1)
        energy = m.energy_predictor(hs, dmask.unsqueeze(-1)).squeeze(-1)
        dp = m.duration_predictor
        # Setting only the parent's flag makes it return continuous log-durations instead of
        # rounded ints; its dropout children stay in eval mode, so the maths is unchanged.
        prev = dp.training
        dp.training = True
        logd = dp(hs)
        dp.training = prev
        logd = logd.masked_fill(dmask, 0.0)
        dur = torch.clamp(torch.exp(logd) - self.offset, min=0.0)
        return dur, pitch, energy

    @staticmethod
    def regulate(hs, frames):
        # Length regulator without loops: frame t takes token idx = #(token ends <= t)
        d = frames[0]
        d = torch.where(d.sum() == 0, torch.ones_like(d), d)
        ends = torch.cumsum(d, 0)
        t = torch.arange(ends[-1], device=hs.device, dtype=ends.dtype)
        idx = (t.unsqueeze(1) >= ends.unsqueeze(0)).sum(1)
        return hs[0].index_select(0, idx).unsqueeze(0)

    def decode(self, hs):
        m = self.m
        dec = m.decoder(hs, None, return_dict=False)[0]
        out = m.speech_decoder_postnet(dec)
        return out[1] if isinstance(out, (tuple, list)) else out

    def forward(
        self,
        input_ids,
        speed,
        duration_scale,
        duration_override,
        pitch_shift,
        pitch_range,
        pitch_override,
        energy_shift,
        energy_range,
        energy_override,
        *extra,
    ):
        extra = list(extra)
        spk = extra.pop(0) if self.has_spk_id else None
        lang = extra.pop(0) if self.has_lang else None
        semb = extra.pop(0) if self.has_spk_emb else None

        hs, attn = self.encode(input_ids, spk, lang, semb)
        dur, pitch, energy = self.predict(hs, attn)

        pm = pitch.mean(1, keepdim=True)
        p_fin = torch.where(
            torch.isnan(pitch_override),
            (pitch - pm) * pitch_range + pm + pitch_shift,
            pitch_override,
        )
        em = energy.mean(1, keepdim=True)
        e_fin = torch.where(
            torch.isnan(energy_override),
            (energy - em) * energy_range + em + energy_shift,
            energy_override,
        )
        d_fin = torch.where(
            torch.isnan(duration_override),
            dur * duration_scale / speed,
            duration_override,
        )
        frames = torch.clamp(torch.round(d_fin), min=0).long()

        m = self.m
        hs = (
            hs
            + m.energy_embed(e_fin.unsqueeze(-1))
            + m.pitch_embed(p_fin.unsqueeze(-1))
        )
        mel = self.decode(self.regulate(hs, frames))
        return mel, frames, p_fin, e_fin, dur, pitch, energy


class Vocoder(nn.Module):
    def __init__(self, v):
        super().__init__()
        self.v = v

    def forward(self, mel):
        return self.v(mel)


class Combined(nn.Module):
    def __init__(self, ac, voc):
        super().__init__()
        self.ac, self.voc = ac, voc

    def forward(self, *args):
        mel, frames, p, e, pd, pp, pe = self.ac(*args)
        return self.voc(mel), frames, p, e, pd, pp, pe


ACOUSTIC_INPUTS = [
    "input_ids",
    "speed",
    "duration_scale",
    "duration_override",
    "pitch_shift",
    "pitch_range",
    "pitch_override",
    "energy_shift",
    "energy_range",
    "energy_override",
]
PROSODY_OUTPUTS = [
    "durations",
    "pitch",
    "energy",
    "pred_durations",
    "pred_pitch",
    "pred_energy",
]
PER_TOKEN = {
    "input_ids",
    "duration_scale",
    "duration_override",
    "pitch_override",
    "energy_override",
}


def default_feeds(ids, ac, spk_dim=0, **over):
    T = len(ids)
    f = {
        "input_ids": np.array([ids], dtype=np.int64),
        "speed": np.array([1.0], np.float32),
        "duration_scale": np.ones((1, T), np.float32),
        "duration_override": np.full((1, T), NAN, np.float32),
        "pitch_shift": np.array([0.0], np.float32),
        "pitch_range": np.array([1.0], np.float32),
        "pitch_override": np.full((1, T), NAN, np.float32),
        "energy_shift": np.array([0.0], np.float32),
        "energy_range": np.array([1.0], np.float32),
        "energy_override": np.full((1, T), NAN, np.float32),
    }
    if ac.has_spk_id:
        f["speaker_ids"] = np.array([0], np.int64)
    if ac.has_lang:
        f["lang_ids"] = np.array([0], np.int64)
    if ac.has_spk_emb:
        f["speaker_embedding"] = np.zeros((1, spk_dim), np.float32)
    f.update(over)
    return f


def torch_args(feeds, names):
    return tuple(torch.from_numpy(feeds[n]) for n in names)


# --------------------------------------------------------------------------------------
# Export + optimisation
# --------------------------------------------------------------------------------------
def onnx_export(module, args, path, in_names, out_names, dyn, opset):
    kw = dict(
        input_names=in_names,
        output_names=out_names,
        dynamic_axes=dyn,
        opset_version=opset,
        do_constant_folding=True,
    )
    with torch.no_grad():
        try:
            torch.onnx.export(module, args, str(path), dynamo=False, **kw)
        except TypeError:  # torch < 2.5 has no 'dynamo' kwarg
            torch.onnx.export(module, args, str(path), **kw)


def optimise(path):
    import onnx
    import onnxruntime as ort

    steps = []
    try:
        import onnxsim

        model, ok = onnxsim.simplify(onnx.load(str(path)))
        if ok:
            onnx.save(model, str(path))
            steps.append("onnxsim")
    except ImportError:
        steps.append("onnxsim not installed (skipped)")
    except (
        Exception
    ) as e:  # onnxsim sometimes chokes on dynamic shapes; keep the original
        steps.append(f"onnxsim failed ({type(e).__name__}), kept original")
    tmp = path.with_suffix(".opt.onnx")
    so = ort.SessionOptions()
    so.graph_optimization_level = (
        ort.GraphOptimizationLevel.ORT_ENABLE_BASIC
    )  # web-safe ops only
    so.optimized_model_filepath = str(tmp)
    ort.InferenceSession(str(path), so, providers=["CPUExecutionProvider"])
    shutil.move(str(tmp), str(path))
    steps.append("ort-basic")
    onnx.checker.check_model(str(path))
    return steps


FP16_SAFE = 1e4  # keep a step in fp32 if anything it reads or writes exceeds this (fp16 max is 65504)


def generic_feeds(sess, ids, **over):
    """Feeds for the exported acoustic model built from its own input list (works without the PyTorch wrapper)."""
    T = len(ids)
    known = {
        "input_ids": np.array([ids], np.int64),
        "speed": np.array([1.0], np.float32),
        "duration_scale": np.ones((1, T), np.float32),
        "duration_override": np.full((1, T), NAN, np.float32),
        "pitch_shift": np.array([0.0], np.float32),
        "pitch_range": np.array([1.0], np.float32),
        "pitch_override": np.full((1, T), NAN, np.float32),
        "energy_shift": np.array([0.0], np.float32),
        "energy_range": np.array([1.0], np.float32),
        "energy_override": np.full((1, T), NAN, np.float32),
    }
    f = {}
    for i in sess.get_inputs():
        if i.name in known:
            f[i.name] = known[i.name]
        else:  # speaker / language inputs
            shape = [d if isinstance(d, int) else 1 for d in i.shape]
            f[i.name] = np.zeros(shape, np.int64 if "int64" in i.type else np.float32)
    f.update({k: v for k, v in over.items() if k in f})
    return f


def stress_mels(acoustic_path, id_lists):
    """Mels from normal and extreme slider settings, so the fp16 scan sees the largest values the editor can produce."""
    s = ort_session(acoustic_path)
    settings = [
        {},
        {"pitch_range": np.array([2.5], np.float32)},
        {"pitch_shift": np.array([2.0], np.float32)},
        {"pitch_shift": np.array([-2.0], np.float32)},
        {"energy_shift": np.array([2.0], np.float32)},
        {"energy_range": np.array([2.5], np.float32)},
        {"speed": np.array([0.5], np.float32)},
    ]
    return [
        run_named(s, generic_feeds(s, ids, **o))["mel"]
        for ids in id_lists
        for o in settings
    ]


def run_named(sess, feeds):
    return dict(zip([o.name for o in sess.get_outputs()], sess.run(None, feeds)))


def activation_peaks(model_path, mels):
    """Largest |value| of every float tensor in the fp32 vocoder over the given mels."""
    import onnx
    import onnxruntime as ort

    m = onnx.shape_inference.infer_shapes(onnx.load(str(model_path)))
    ftype = {
        vi.name
        for vi in m.graph.value_info
        if vi.type.tensor_type.elem_type == onnx.TensorProto.FLOAT
    }
    have = {o.name for o in m.graph.output}
    for n in m.graph.node:
        for o in n.output:
            if o in ftype and o not in have:
                m.graph.output.append(
                    onnx.helper.make_tensor_value_info(o, onnx.TensorProto.FLOAT, None)
                )
                have.add(o)
    so = ort.SessionOptions()
    so.graph_optimization_level = (
        ort.GraphOptimizationLevel.ORT_DISABLE_ALL
    )  # keep tensor names intact
    s = ort.InferenceSession(
        m.SerializeToString(), so, providers=["CPUExecutionProvider"]
    )
    names = [o.name for o in s.get_outputs()]
    inp = s.get_inputs()[0].name
    peaks = {inp: 0.0}
    for mel in mels:
        peaks[inp] = max(peaks[inp], float(np.abs(mel).max()))
        for name, v in zip(names, s.run(None, {inp: mel})):
            if isinstance(v, np.ndarray) and v.dtype == np.float32 and v.size:
                peaks[name] = max(peaks.get(name, 0.0), float(np.abs(v).max()))
    return peaks, len(ftype)


def to_fp16(src, dst, mels=None):
    """Mixed precision: fp16 everywhere except steps whose values could overflow fp16, plus the final Tanh.
    Without mels it falls back to blocking only the final Tanh."""
    import onnx
    from onnxconverter_common import float16

    model = onnx.load(str(src))
    peaks, n_typed = activation_peaks(src, mels) if mels else ({}, 0)
    big = {k for k, v in peaks.items() if v > FP16_SAFE}
    unnamed = [n for n in model.graph.node if not n.name]
    for i, n in enumerate(unnamed):  # node_block_list matches by name
        n.name = f"node_{i}_{n.op_type}"
    block = [
        n.name
        for n in model.graph.node
        if n.op_type == "Tanh" or any(t in big for t in list(n.input) + list(n.output))
    ]
    m16 = float16.convert_float_to_float16(
        model, keep_io_types=True, node_block_list=block
    )
    onnx.save(m16, str(dst))
    info = {
        "nodes_kept_fp32": len(block),
        "nodes_total": len(model.graph.node),
        "max_activation": round(max(peaks.values()), 1) if peaks else None,
        "tensors_scanned": len(peaks),
        "tensors_typed": n_typed,
        "threshold": FP16_SAFE,
    }
    log(
        f"  fp16: kept {len(block)}/{len(model.graph.node)} nodes in fp32 "
        f"(largest activation {info['max_activation']}, threshold {FP16_SAFE:g})"
    )
    return info


def fp16_only(folder):
    """Regenerate hifigan.fp16.onnx for an existing export folder and record the result in manifest.json."""
    from transformers import FastSpeech2ConformerTokenizer

    out = Path(folder)
    man = json.loads((out / "manifest.json").read_text())
    tok = FastSpeech2ConformerTokenizer.from_pretrained(man["source"]["acoustic"])
    id_lists = [tok(t)["input_ids"] for t in TEST_SENTENCES]
    acoustic = out / man["files"]["acoustic"]["file"]
    voc = out / man["files"]["vocoder"]["file"]
    log("Generating test mels (normal and extreme slider settings) …")
    mels = stress_mels(acoustic, id_lists)
    dst = out / "hifigan.fp16.onnx"
    if dst.exists():
        shutil.copy(dst, out / "hifigan.fp16.old.onnx")
        log("  previous fp16 vocoder saved as hifigan.fp16.old.onnx")
    log("Scanning activations and converting …")
    info = to_fp16(voc, dst, mels)
    s32, s16 = ort_session(voc), ort_session(dst)
    worst = 1.0
    for mel in mels:
        w32, w16 = s32.run(None, {"mel": mel})[0], s16.run(None, {"mel": mel})[0]
        worst = min(worst, corr(w16, w32))
    info["worst_wave_corr_cpu"] = round(worst, 5)
    log(f"  worst correlation with fp32 over {len(mels)} test mels: {worst:.5f}")
    man["files"]["vocoder_fp16"] = {
        "file": dst.name,
        "mb": round(dst.stat().st_size / 1e6, 1),
    }
    man["fp16_vocoder"] = info
    for k, v in man.get(
        "verification", {}
    ).items():  # keep the page's per-sentence entries consistent
        if k.startswith("sentence") and isinstance(v, dict):
            v["vocoder_fp16"] = {
                "wave_corr": round(worst, 6),
                "note": "mixed-precision regeneration",
            }
    (out / "manifest.json").write_text(json.dumps(man, indent=2))
    if worst < 0.99:
        log(
            "WARNING: fp16 still differs from fp32 on CPU; the page's self-test will reject it."
        )
    log(
        "Done. Reload the editor page; its self-test will check the new file on WebGPU."
    )


def to_int8(src, dst):
    from onnxruntime.quantization import QuantType, quantize_dynamic

    # Only MatMul/Gemm (the conformer attention + feed-forward weights). Convolutions and the
    # variance/duration heads stay fp32. Never int8 the vocoder: HiFi-GAN turns to noise.
    quantize_dynamic(
        str(src),
        str(dst),
        weight_type=QuantType.QInt8,
        op_types_to_quantize=["MatMul", "Gemm"],
    )


# --------------------------------------------------------------------------------------
# Verification
# --------------------------------------------------------------------------------------
def corr(a, b):
    a, b = np.asarray(a, np.float64).ravel(), np.asarray(b, np.float64).ravel()
    n = min(a.size, b.size)
    if n < 2:
        return float("nan")
    return float(np.corrcoef(a[:n], b[:n])[0, 1])


def ort_session(path):
    import onnxruntime as ort

    so = ort.SessionOptions()
    so.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
    return ort.InferenceSession(str(path), so, providers=["CPUExecutionProvider"])


def bench(sess, feeds, n=5):
    sess.run(None, feeds)
    ts = []
    for _ in range(n):
        t0 = time.perf_counter()
        sess.run(None, feeds)
        ts.append(time.perf_counter() - t0)
    return float(np.median(ts))


def main():
    ap = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    ap.add_argument("--model", default="espnet/fastspeech2_conformer")
    ap.add_argument("--vocoder", default="espnet/fastspeech2_conformer_hifigan")
    ap.add_argument("--out", default="fs2_onnx")
    ap.add_argument("--opset", type=int, default=17)
    ap.add_argument("--fp16", action="store_true", help="also write hifigan.fp16.onnx")
    ap.add_argument(
        "--int8", action="store_true", help="also write fastspeech2.int8.onnx"
    )
    ap.add_argument(
        "--combined", action="store_true", help="also write fastspeech2_hifigan.onnx"
    )
    ap.add_argument("--no-optimise", action="store_true")
    ap.add_argument("--no-verify", action="store_true")
    ap.add_argument(
        "--fp16-only",
        metavar="FOLDER",
        help="only regenerate the mixed-precision fp16 vocoder for an existing export folder",
    )
    a = ap.parse_args()
    if a.fp16_only:
        fp16_only(a.fp16_only)
        return

    from transformers import (
        FastSpeech2ConformerHifiGan,
        FastSpeech2ConformerModel,
        FastSpeech2ConformerTokenizer,
    )

    out = Path(a.out)
    out.mkdir(parents=True, exist_ok=True)
    torch.set_grad_enabled(False)

    log(f"Loading {a.model} and {a.vocoder} …")
    tok = FastSpeech2ConformerTokenizer.from_pretrained(a.model)
    model = FastSpeech2ConformerModel.from_pretrained(a.model).eval()
    voc = FastSpeech2ConformerHifiGan.from_pretrained(a.vocoder).eval()
    try:
        voc.remove_weight_norm()
    except Exception:
        pass  # already plain weights

    ac = Acoustic(model).eval()
    vw = Vocoder(voc).eval()
    spk_dim = int(getattr(model.config, "speaker_embed_dim", 0) or 0)
    in_names = ACOUSTIC_INPUTS + ac.extra_input_names()
    ac_out_names = ["mel"] + PROSODY_OUTPUTS

    dyn = {n: {1: "T"} for n in PER_TOKEN}
    dyn.update({"mel": {1: "F"}, **{n: {1: "T"} for n in PROSODY_OUTPUTS}})

    ids0 = tok(TEST_SENTENCES[0], return_tensors="pt")["input_ids"][0].tolist()
    feeds0 = default_feeds(ids0, ac, spk_dim)

    # ---- sanity: our re-implementation must match the HF forward exactly ----
    ref = model(torch.tensor([ids0]), return_dict=True)
    ours = ac(*torch_args(feeds0, in_names))
    if ref["spectrogram"].shape != ours[0].shape:
        sys.exit(
            f"Wrapper mismatch: HF mel {tuple(ref['spectrogram'].shape)} vs ours {tuple(ours[0].shape)}"
        )
    werr = float((ref["spectrogram"] - ours[0]).abs().max())
    log(f"Wrapper vs Hugging Face forward: max |Δmel| = {werr:.2e}")
    if werr > 1e-3:
        sys.exit("Wrapper does not reproduce the HF model; aborting.")

    files = {}
    log("Exporting fastspeech2.onnx …")
    p_ac = out / "fastspeech2.onnx"
    onnx_export(
        ac, torch_args(feeds0, in_names), p_ac, in_names, ac_out_names, dyn, a.opset
    )
    files["acoustic"] = p_ac

    log("Exporting hifigan.onnx …")
    p_voc = out / "hifigan.onnx"
    onnx_export(
        vw,
        (ours[0],),
        p_voc,
        ["mel"],
        ["waveform"],
        {"mel": {1: "F"}, "waveform": {1: "N"}},
        a.opset,
    )
    files["vocoder"] = p_voc

    if a.combined:
        log("Exporting fastspeech2_hifigan.onnx …")
        p_comb = out / "fastspeech2_hifigan.onnx"
        cdyn = {k: v for k, v in dyn.items() if k != "mel"}
        cdyn["waveform"] = {1: "N"}
        onnx_export(
            Combined(ac, vw).eval(),
            torch_args(feeds0, in_names),
            p_comb,
            in_names,
            ["waveform"] + PROSODY_OUTPUTS,
            cdyn,
            a.opset,
        )
        files["combined"] = p_comb

    opt_log = {}
    if not a.no_optimise:
        for k, p in files.items():
            log(f"Optimising {p.name} …")
            opt_log[p.name] = optimise(p)

    fp16_info = None
    if a.fp16:
        log("Writing hifigan.fp16.onnx …")
        files["vocoder_fp16"] = out / "hifigan.fp16.onnx"
        ids_list = [tok(t)["input_ids"] for t in TEST_SENTENCES]
        fp16_info = to_fp16(p_voc, files["vocoder_fp16"], stress_mels(p_ac, ids_list))
    if a.int8:
        log("Writing fastspeech2.int8.onnx …")
        files["acoustic_int8"] = out / "fastspeech2.int8.onnx"
        to_int8(p_ac, files["acoustic_int8"])

    # ---- verification + timing ----
    report = {}
    if not a.no_verify:
        log("\nVerifying against PyTorch …")
        sr = int(voc.config.sampling_rate)
        for i, text in enumerate(TEST_SENTENCES):
            ids = tok(text, return_tensors="pt")["input_ids"][0].tolist()
            f = default_feeds(ids, ac, spk_dim)
            t_mel, t_frames, *_ = ac(*torch_args(f, in_names))
            t_wav = vw(t_mel).numpy()
            secs = t_wav.size / sr
            r = report.setdefault(
                f"sentence_{i}", {"tokens": len(ids), "audio_s": round(secs, 2)}
            )

            def acoustic_check(key, path):
                s = ort_session(path)
                o = dict(zip([x.name for x in s.get_outputs()], s.run(None, f)))
                same = np.array_equal(o["durations"], t_frames.numpy())
                if (
                    not same
                ):  # int8 may round a duration differently: compare mels on equal timing
                    g = dict(f, duration_override=t_frames.numpy().astype(np.float32))
                    o = dict(zip([x.name for x in s.get_outputs()], s.run(None, g)))
                r[key] = {
                    "durations_identical": bool(same),
                    "mel_max_abs_err": float(np.abs(o["mel"] - t_mel.numpy()).max()),
                    "mel_corr": round(corr(o["mel"], t_mel.numpy()), 6),
                    "cpu_s": round(bench(s, f), 4),
                }
                return o["mel"]

            def vocoder_check(key, path):
                s = ort_session(path)
                w = s.run(None, {"mel": t_mel.numpy()})[0]
                r[key] = {
                    "wave_corr": round(corr(w, t_wav), 6),
                    "cpu_s": round(bench(s, {"mel": t_mel.numpy()}), 4),
                }

            acoustic_check("acoustic_fp32", files["acoustic"])
            if "acoustic_int8" in files:
                acoustic_check("acoustic_int8", files["acoustic_int8"])
            vocoder_check("vocoder_fp32", files["vocoder"])
            if "vocoder_fp16" in files:
                vocoder_check("vocoder_fp16", files["vocoder_fp16"])
            if "combined" in files:
                s = ort_session(files["combined"])
                w = s.run(None, f)[0]
                r["combined"] = {
                    "wave_corr": round(corr(w, t_wav), 6),
                    "cpu_s": round(bench(s, f), 4),
                }

        # controls actually do something
        s = ort_session(files["acoustic"])
        names = [x.name for x in s.get_outputs()]
        ids = tok(TEST_SENTENCES[1], return_tensors="pt")["input_ids"][0].tolist()
        base = dict(zip(names, s.run(None, default_feeds(ids, ac, spk_dim))))
        fast = dict(
            zip(
                names,
                s.run(
                    None,
                    default_feeds(ids, ac, spk_dim, speed=np.array([1.5], np.float32)),
                ),
            )
        )
        po = np.full((1, len(ids)), NAN, np.float32)
        po[0, 3] = 2.5
        ov = dict(
            zip(names, s.run(None, default_feeds(ids, ac, spk_dim, pitch_override=po)))
        )
        report["controls"] = {
            "frames_default": int(base["durations"].sum()),
            "frames_speed_1.5": int(fast["durations"].sum()),
            "pitch_override_applied": bool(abs(ov["pitch"][0, 3] - 2.5) < 1e-5),
            "pitch_override_changed_mel": bool(
                np.abs(ov["mel"] - base["mel"]).max() > 1e-3
            ),
        }

        log(json.dumps(report, indent=2))
        bad = [
            k
            for k, v in report.items()
            if k.startswith("sentence")
            for m, res in v.items()
            if isinstance(res, dict)
            and m.endswith("fp32")
            and (res.get("mel_corr", 1) < 0.999 or res.get("wave_corr", 1) < 0.999)
        ]
        warn = [
            f"{k}/{m}"
            for k, v in report.items()
            if k.startswith("sentence")
            for m, res in v.items()
            if isinstance(res, dict)
            and min(res.get("mel_corr", 1), res.get("wave_corr", 1)) < 0.99
        ]
        if warn:
            log("WARNING, low correlation (listen before using): " + ", ".join(warn))
        if bad:
            sys.exit("fp32 export does not match PyTorch; do not use these files.")

    # ---- vocab + manifest ----
    vocab = tok.get_vocab()
    (out / "vocab.json").write_text(json.dumps(vocab, indent=1))
    ex_ids = tok("Hello world.")["input_ids"]
    hop = int(np.prod(voc.config.upsample_rates))
    sr = int(voc.config.sampling_rate)
    manifest = {
        "source": {"acoustic": a.model, "vocoder": a.vocoder},
        "sample_rate": sr,
        "hop_length": hop,
        "frame_ms": round(1000 * hop / sr, 3),
        "num_mel_bins": int(model.config.num_mel_bins),
        "vocab_file": "vocab.json",
        "eos_token": tok.eos_token,
        "eos_id": tok.eos_token_id,
        "unk_token": tok.unk_token,
        "unk_id": tok.unk_token_id,
        "example": {
            "text": "Hello world.",
            "ids": ex_ids,
            "tokens": tok.convert_ids_to_tokens(ex_ids),
        },
        "phonemizer": "g2p_en (ARPAbet with stress digits); see example for spacing/eos conventions",
        "batch_size": 1,
        "inputs": {
            "input_ids": {"dtype": "int64", "shape": [1, "T"]},
            "speed": {"dtype": "float32", "shape": [1], "default": 1.0},
            "duration_scale": {"dtype": "float32", "shape": [1, "T"], "default": 1.0},
            "duration_override": {
                "dtype": "float32",
                "shape": [1, "T"],
                "default": "NaN",
                "unit": "frames",
            },
            "pitch_shift": {"dtype": "float32", "shape": [1], "default": 0.0},
            "pitch_range": {"dtype": "float32", "shape": [1], "default": 1.0},
            "pitch_override": {"dtype": "float32", "shape": [1, "T"], "default": "NaN"},
            "energy_shift": {"dtype": "float32", "shape": [1], "default": 0.0},
            "energy_range": {"dtype": "float32", "shape": [1], "default": 1.0},
            "energy_override": {
                "dtype": "float32",
                "shape": [1, "T"],
                "default": "NaN",
            },
            **(
                {"speaker_ids": {"dtype": "int64", "shape": [1], "default": 0}}
                if ac.has_spk_id
                else {}
            ),
            **(
                {"lang_ids": {"dtype": "int64", "shape": [1], "default": 0}}
                if ac.has_lang
                else {}
            ),
            **(
                {"speaker_embedding": {"dtype": "float32", "shape": [1, spk_dim]}}
                if ac.has_spk_emb
                else {}
            ),
        },
        "outputs": ac_out_names,
        "files": {
            k: {"file": p.name, "mb": round(p.stat().st_size / 1e6, 1)}
            for k, p in files.items()
        },
        "optimisation": opt_log,
        "fp16_vocoder": fp16_info,
        "verification": report,
        "suggested_backends": {
            "acoustic": "wasm (int8 if present)",
            "vocoder": "webgpu (fp16 if supported)",
        },
    }
    (out / "manifest.json").write_text(json.dumps(manifest, indent=2))
    log(f"\nDone. Files in {out.resolve()}:")
    for k, v in manifest["files"].items():
        log(f"  {v['file']:<28} {v['mb']:>7} MB")
    if not (ac.has_spk_id or ac.has_spk_emb):
        log(
            "Note: this checkpoint is single-speaker, so no speaker input was exported."
        )


if __name__ == "__main__":
    main()
