#!/usr/bin/env python3
"""
Export Kokoro-82M (StyleTTS 2 + iSTFTNet) to ONNX as two models that expose its prosody:
per-token durations, and frame-level pitch (F0, in Hz) and energy curves.

  kokoro_prosody.onnx   phonemes + voice -> durations, F0 curve, energy curve
  kokoro_decoder.onnx   phonemes + voice + durations + F0 + energy -> waveform (24 kHz)

Editing pitch or energy only needs the decoder, so a UI can re-render in a fraction of the
full synthesis time. Changing durations re-runs the prosody model, which re-predicts the
curves for the new timing.

PROSODY MODEL
  inputs   input_ids          int64   [1,T]   token ids, wrapped with 0 at both ends (see vocab.json)
           style              float32 [1,256] row of a voice pack (see voices/*.bin)
           speed              float32 [1]     >1 = faster
           duration_scale     float32 [1,T]   per-token multiplier (1 = predicted)
           duration_override  float32 [1,T]   per-token frames; NaN = use predicted
  outputs  durations          int64   [1,T]   frames actually used (min 1, as in Kokoro)
           pred_durations     float32 [1,T]   the model's own durations at speed 1, unrounded
           f0                 float32 [1,F2]  pitch in Hz, F2 = f0_per_frame * sum(durations); ~0 = unvoiced
           energy             float32 [1,F2]  the "N" (noise/energy) curve, model units

DECODER MODEL
  inputs   input_ids, style, durations [1,T] int64, f0 [1,F2], energy [1,F2]
  outputs  waveform           float32 [1,N]

ALSO WRITTEN: vocab.json, voices/<name>.bin (float32 [510,256]; use row min(len(phonemes)-1, 509)),
manifest.json (sample rate, samples per frame, F0 rate, voices, verification and timings).

OPTIMISATIONS: complex STFT replaced by Kokoro's conv-based STFT (disable_complex), loop-free
alignment (CumSum + compare instead of repeat_interleave/ScatterND), LSTM packing removed (batch 1,
no padding, so it is a no-op), onnxsim + ORT basic offline optimisation, optional int8 prosody model
(CPU/WASM) and fp16 decoder (WebGPU). Every file is checked against PyTorch.

USAGE
  pip install kokoro torch onnx onnxruntime onnxsim onnxconverter-common huggingface_hub
  python export_kokoro.py --int8 --fp16                # American + British voices
  python export_kokoro.py --voices "af_*,am_*"         # pick voices with glob patterns
"""

import argparse
import contextlib
import fnmatch
import json
import shutil
import sys
import time
from pathlib import Path

import numpy as np
import torch
from torch import nn

REPO = "hexgrad/Kokoro-82M"
NAN = float("nan")
# Phoneme strings for verification (IPA as produced by Kokoro's phonemizer, en-us)
TEST_PHONEMES = [
    "həlˈoʊ wˈɜːld.",
    "ðə kwˈɪk bɹˈaʊn fˈɑːks dʒˈʌmps ˌoʊvɚ ðə lˈeɪzi dˈɑːɡ, ænd ðˈɛn ɪt ɹˈæn ɐwˈeɪ "
    "ɪntʊ ðə dˈiːp ɡɹˈiːn fˈɔːɹəst bɪfˌoːɹ ˈɛnɪwˌʌn kʊd sˈiː ɪt.",
]


def log(*a):
    print(*a, flush=True)


@contextlib.contextmanager
def no_packing():
    """Batch is 1 with no padding, so packing is a no-op; removing it keeps the ONNX graph simple."""
    rnn = torch.nn.utils.rnn
    old = rnn.pack_padded_sequence, rnn.pad_packed_sequence
    rnn.pack_padded_sequence = (
        lambda x, lengths, batch_first=False, enforce_sorted=True: x
    )
    rnn.pad_packed_sequence = (
        lambda x, batch_first=False, padding_value=0.0, total_length=None: (x, None)
    )
    try:
        yield
    finally:
        rnn.pack_padded_sequence, rnn.pad_packed_sequence = old


def alignment(frames):
    """[1,T] int64 durations -> [1,T,F] one-hot alignment, same as Kokoro's pred_aln_trg."""
    d = frames[0]
    ends = torch.cumsum(d, 0)
    starts = ends - d
    f = torch.arange(ends[-1], dtype=d.dtype, device=d.device).unsqueeze(0)
    aln = (f >= starts.unsqueeze(1)) & (f < ends.unsqueeze(1))
    return aln.float().unsqueeze(0)


def no_mask(input_ids):
    lengths = torch.ones_like(input_ids).sum(-1)
    mask = torch.zeros_like(input_ids, dtype=torch.bool)
    return lengths, mask


class NearestUp(nn.Module):
    """Nearest-neighbour upsampling by an integer factor, as repeat + reshape (no Resize op)."""

    def __init__(self, r):
        super().__init__()
        self.r = int(r)

    def forward(self, x):
        return (
            x.unsqueeze(-1).expand(*x.shape, self.r).reshape(x.shape[0], x.shape[1], -1)
        )


class DepthwiseUp2(nn.Module):
    """Exact replacement for ConvTranspose1d(C, C, 3, stride=2, padding=1, output_padding=1, groups=C):
    interleave zeros, pad 1 each side, depthwise conv with the kernel flipped. Avoids WebGPU's
    grouped ConvTranspose, which produces a wrong length there."""

    def __init__(self, ct):
        super().__init__()
        self.register_buffer("w", ct.weight.detach().flip(-1).clone())
        self.register_buffer(
            "b",
            (
                ct.bias.detach().clone()
                if ct.bias is not None
                else torch.zeros(ct.out_channels)
            ),
        )
        self.groups = ct.groups

    def forward(self, x):
        z = torch.stack([x, torch.zeros_like(x)], dim=-1).reshape(
            x.shape[0], x.shape[1], -1
        )
        return nn.functional.conv1d(
            nn.functional.pad(z, (1, 1)), self.w, self.b, groups=self.groups
        )


def webgpu_safe(km):
    """Remove weight norm (bakes the weights) and swap the ops WebGPU gets wrong for exact equivalents."""
    n_wn = n_ct = n_up = 0
    for mod in km.modules():
        try:
            torch.nn.utils.remove_weight_norm(mod)
            n_wn += 1
        except (ValueError, AttributeError):
            pass
    for parent in list(km.modules()):
        for name, child in list(parent.named_children()):
            if (
                isinstance(child, nn.ConvTranspose1d)
                and child.groups == child.in_channels == child.out_channels
                and child.stride == (2,)
                and child.kernel_size == (3,)
                and child.padding == (1,)
                and child.output_padding == (1,)
                and child.dilation == (1,)
            ):
                setattr(parent, name, DepthwiseUp2(child))
                n_ct += 1
            elif (
                isinstance(child, nn.Upsample)
                and child.mode == "nearest"
                and child.scale_factor is not None
            ):
                sf = (
                    child.scale_factor[0]
                    if isinstance(child.scale_factor, (tuple, list))
                    else child.scale_factor
                )
                if float(sf).is_integer():
                    setattr(parent, name, NearestUp(sf))
                    n_up += 1
            elif (
                type(child).__name__ == "UpSample1d"
                and getattr(child, "layer_type", "none") != "none"
            ):
                setattr(parent, name, NearestUp(2))
                n_up += 1
    return n_wn, n_ct, n_up


class Prosody(nn.Module):
    def __init__(self, km):
        super().__init__()
        self.km = km

    def forward(self, input_ids, style, speed, duration_scale, duration_override):
        km = self.km
        lengths, mask = no_mask(input_ids)
        bert_dur = km.bert(input_ids, attention_mask=(~mask).int())
        d_en = km.bert_encoder(bert_dur).transpose(-1, -2)
        s = style[:, 128:]
        d = km.predictor.text_encoder(d_en, s, lengths, mask)
        x, _ = km.predictor.lstm(d)
        dur = torch.sigmoid(km.predictor.duration_proj(x)).sum(-1)  # [1,T], speed 1
        d_fin = torch.where(
            torch.isnan(duration_override),
            dur * duration_scale / speed,
            duration_override,
        )
        frames = torch.round(d_fin).clamp(min=1).long()
        en = d.transpose(-1, -2) @ alignment(frames)
        f0, n = km.predictor.F0Ntrain(en, s)
        return frames, dur, f0, n


class Decoder(nn.Module):
    def __init__(self, km):
        super().__init__()
        self.km = km

    def forward(self, input_ids, style, durations, f0, energy):
        km = self.km
        lengths, mask = no_mask(input_ids)
        t_en = km.text_encoder(input_ids, lengths, mask)
        asr = t_en @ alignment(durations)
        return km.decoder(asr, f0, energy, style[:, :128]).reshape(1, -1)


PROSODY_IN = ["input_ids", "style", "speed", "duration_scale", "duration_override"]
PROSODY_OUT = ["durations", "pred_durations", "f0", "energy"]
DECODER_IN = ["input_ids", "style", "durations", "f0", "energy"]


# --------------------------------------------------------------------------------------
def onnx_export(module, args, path, ins, outs, dyn, opset):
    kw = dict(
        input_names=ins,
        output_names=outs,
        dynamic_axes=dyn,
        opset_version=opset,
        do_constant_folding=True,
    )
    with torch.no_grad(), no_packing():
        try:
            torch.onnx.export(module, args, str(path), dynamo=False, **kw)
        except TypeError:
            torch.onnx.export(module, args, str(path), **kw)


def optimise(path):
    import onnx
    import onnxruntime as ort

    steps = []
    try:
        import onnxsim

        m, ok = onnxsim.simplify(onnx.load(str(path)))
        if ok:
            onnx.save(m, str(path))
            steps.append("onnxsim")
    except ImportError:
        steps.append("onnxsim not installed (skipped)")
    except Exception as e:
        steps.append(f"onnxsim failed ({type(e).__name__}), kept original")
    tmp = path.with_suffix(".opt.onnx")
    so = ort.SessionOptions()
    so.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_BASIC
    so.optimized_model_filepath = str(tmp)
    ort.InferenceSession(str(path), so, providers=["CPUExecutionProvider"])
    shutil.move(str(tmp), str(path))
    steps.append("ort-basic")
    return steps


FP16_MAX = 65504.0
FP16_SAFE = 1e4  # keep a step in fp32 if anything it reads or writes exceeds this
# The harmonic source turns F0 into a sine wave by accumulating phase over every sample at 24 kHz;
# fp16 there drifts the pitch, so that whole block and the F0 upsampler stay fp32.
FP16_KEEP_PREFIXES = ("/decoder/generator/m_source", "/decoder/generator/f0_upsamp")
FP16_KEEP_OPS = {
    "CumSum",
    "Sin",
    "Cos",
    "Atan",
    "Pow",
    "Exp",
    "Log",
    "Range",
    "Resize",
    "RandomNormalLike",
    "RandomUniformLike",
    "RandomNormal",
    "RandomUniform",
}


def activation_peaks(model_path, feeds_list):
    """Largest |value| of every float tensor in the fp32 model over the given feeds."""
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
    so.graph_optimization_level = ort.GraphOptimizationLevel.ORT_DISABLE_ALL
    s = ort.InferenceSession(
        m.SerializeToString(), so, providers=["CPUExecutionProvider"]
    )
    names = [o.name for o in s.get_outputs()]
    peaks = {}
    for f in feeds_list:
        for name, v in zip(names, s.run(None, f)):
            if isinstance(v, np.ndarray) and v.dtype == np.float32 and v.size:
                peaks[name] = max(peaks.get(name, 0.0), float(np.abs(v).max()))
    return peaks


def to_fp16(src, dst, feeds_list):
    import onnx
    from onnxconverter_common import float16

    model = onnx.load(str(src))
    for i, n in enumerate(model.graph.node):  # node_block_list matches by name
        if not n.name:
            n.name = f"node_{i}_{n.op_type}"
    peaks = activation_peaks(src, feeds_list)
    big = {k for k, v in peaks.items() if v > FP16_SAFE}
    block = {
        n.name
        for n in model.graph.node
        if n.op_type in FP16_KEEP_OPS
        or n.name.startswith(FP16_KEEP_PREFIXES)
        or any(t in big for t in list(n.input) + list(n.output))
    }
    # constants that feed a kept node stay fp32 too (e.g. Resize scales must be float32)
    producers = {o: n for n in model.graph.node for o in n.output}
    for n in model.graph.node:
        if n.name in block:
            for t in n.input:
                p = producers.get(t)
                if p is not None and p.op_type == "Constant":
                    block.add(p.name)
    ops = sorted(set(float16.DEFAULT_OP_BLOCK_LIST) | FP16_KEEP_OPS)
    import warnings

    with warnings.catch_warnings():  # "will be truncated" for tiny weights is expected and harmless
        warnings.simplefilter("ignore", UserWarning)
        m16 = float16.convert_float_to_float16(
            model,
            keep_io_types=True,
            op_block_list=ops,
            node_block_list=sorted(block),
            max_finite_val=FP16_MAX,
        )
    onnx.save(m16, str(dst))
    onnx.checker.check_model(str(dst))
    info = {
        "nodes_kept_fp32": len(block),
        "nodes_total": len(model.graph.node),
        "max_activation": round(max(peaks.values()), 1) if peaks else None,
    }
    log(
        f"  fp16: kept {len(block)}/{len(model.graph.node)} nodes in fp32 (largest activation {info['max_activation']})"
    )
    return info


def to_int8(src, dst):
    from onnxruntime.quantization import QuantType, quantize_dynamic

    quantize_dynamic(
        str(src),
        str(dst),
        weight_type=QuantType.QInt8,
        op_types_to_quantize=["MatMul", "Gemm"],
    )


def session(path):
    import onnxruntime as ort

    so = ort.SessionOptions()
    so.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
    return ort.InferenceSession(str(path), so, providers=["CPUExecutionProvider"])


def run(sess, feeds):
    return dict(zip([o.name for o in sess.get_outputs()], sess.run(None, feeds)))


def bench(sess, feeds, n=5):
    sess.run(None, feeds)
    ts = []
    for _ in range(n):
        t0 = time.perf_counter()
        sess.run(None, feeds)
        ts.append(time.perf_counter() - t0)
    return float(np.median(ts))


def corr(a, b):
    a, b = np.asarray(a, np.float64).ravel(), np.asarray(b, np.float64).ravel()
    n = min(a.size, b.size)
    return float(np.corrcoef(a[:n], b[:n])[0, 1]) if n > 1 else float("nan")


def logspec(w, n=1024, hop=256):
    w = np.asarray(w, np.float64).ravel()
    if w.size < n:
        w = np.pad(w, (0, n - w.size))
    frames = np.lib.stride_tricks.sliding_window_view(w, n)[::hop] * np.hanning(n)
    return np.log(np.abs(np.fft.rfft(frames, axis=-1)) + 1e-5)


def spec_corr(a, b):
    """The decoder's harmonic source adds random noise, so compare spectra, not samples."""
    A, B = logspec(a), logspec(b)
    k = min(len(A), len(B))
    return corr(A[:k], B[:k])


# --------------------------------------------------------------------------------------
def main():
    ap = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    ap.add_argument("--out", default="kokoro_onnx")
    ap.add_argument(
        "--voices",
        default="af_*,am_*,bf_*,bm_*",
        help="comma-separated glob patterns (English voices by default; the page phonemizes English)",
    )
    ap.add_argument("--opset", type=int, default=17)
    ap.add_argument(
        "--int8", action="store_true", help="also write kokoro_prosody.int8.onnx"
    )
    ap.add_argument(
        "--fp16", action="store_true", help="also write kokoro_decoder.fp16.onnx"
    )
    ap.add_argument("--no-optimise", action="store_true")
    ap.add_argument("--no-verify", action="store_true")
    a = ap.parse_args()

    from huggingface_hub import hf_hub_download, list_repo_files
    from kokoro import KModel

    out = Path(a.out)
    (out / "voices").mkdir(parents=True, exist_ok=True)
    torch.set_grad_enabled(False)

    log(f"Loading {REPO} (disable_complex=True for an ONNX-friendly STFT) …")
    km = KModel(repo_id=REPO, disable_complex=True).eval()
    vocab = dict(km.vocab)

    # ---- voices ----
    pats = [p.strip() for p in a.voices.split(",") if p.strip()]
    vfiles = sorted(
        f
        for f in list_repo_files(REPO)
        if f.startswith("voices/") and f.endswith(".pt")
    )
    voices = []
    for f in vfiles:
        name = Path(f).stem
        if not any(fnmatch.fnmatch(name, p) for p in pats):
            continue
        pack = torch.load(
            hf_hub_download(REPO, f), map_location="cpu", weights_only=True
        )
        arr = pack.reshape(pack.shape[0], -1).float().numpy().astype("<f4")  # [510,256]
        arr.tofile(out / "voices" / f"{name}.bin")
        voices.append(
            {
                "name": name,
                "lang": name[0],
                "gender": name[1],
                "rows": int(arr.shape[0]),
            }
        )
    if not voices:
        sys.exit(f"No voices matched {a.voices}")
    log(f"Wrote {len(voices)} voices")

    def ids_for(ps):
        return [0] + [vocab[c] for c in ps if c in vocab] + [0]

    def style_for(name, n_phon):
        arr = np.fromfile(out / "voices" / f"{name}.bin", dtype="<f4").reshape(-1, 256)
        return arr[min(max(n_phon - 1, 0), arr.shape[0] - 1)][None, :]

    def p_feeds(ids, style, **over):
        T = len(ids)
        f = {
            "input_ids": np.array([ids], np.int64),
            "style": style.astype(np.float32),
            "speed": np.array([1.0], np.float32),
            "duration_scale": np.ones((1, T), np.float32),
            "duration_override": np.full((1, T), NAN, np.float32),
        }
        f.update(over)
        return f

    tv = next((v["name"] for v in voices if v["name"] == "af_heart"), voices[0]["name"])
    ids0 = ids_for(TEST_PHONEMES[0])
    st0 = style_for(tv, len(TEST_PHONEMES[0]))
    pf0 = p_feeds(ids0, st0)
    pro, dec = Prosody(km).eval(), Decoder(km).eval()

    # ---- the wrapper must reproduce Kokoro's own forward exactly (same seed => same noise) ----
    t_ids, t_st = torch.tensor([ids0]), torch.from_numpy(st0)
    torch.manual_seed(0)
    ref_audio, ref_dur = km.forward_with_tokens(t_ids, t_st, 1.0)

    def ours(simplified):
        ctx = no_packing() if simplified else contextlib.nullcontext()
        with ctx:
            fr, _, f, nn_ = pro(*[torch.from_numpy(pf0[k]) for k in PROSODY_IN])
            torch.manual_seed(0)
            return fr, f, nn_, dec(t_ids, t_st, fr, f, nn_)

    # 1) same maths, original LSTM packing: must match Kokoro (checks the wrapper's logic)
    frames_o, f0_o, n_o, audio_o = ours(False)
    if not torch.equal(frames_o.reshape(-1), ref_dur.reshape(-1).long()):
        sys.exit("Durations differ from Kokoro's forward; aborting.")
    peak = float(ref_audio.abs().max())
    err_o = float((audio_o.reshape(-1) - ref_audio.reshape(-1)).abs().max())
    log(
        f"Wrapper (original packing) vs Kokoro: durations identical, max |Δaudio| = {err_o:.2e} "
        f"({100 * err_o / peak:.3f}% of peak)"
    )
    # 2) export path: LSTM packing removed and WebGPU-safe rewrites applied; tiny float differences
    #    are expected and must stay inaudible
    n_wn, n_ct, n_up = webgpu_safe(km)
    log(
        f"WebGPU-safe rewrites: weight norm removed from {n_wn} layers, {n_ct} grouped ConvTranspose "
        f"and {n_up} nearest-upsample layers replaced with exact equivalents"
    )
    frames, f0, n, our_audio = ours(True)
    if not torch.equal(frames.reshape(-1), ref_dur.reshape(-1).long()):
        sys.exit("Durations change on the export path; aborting.")
    err = float((our_audio.reshape(-1) - ref_audio.reshape(-1)).abs().max())
    sc = spec_corr(our_audio.numpy(), ref_audio.numpy())
    f0_err = float((f0 - f0_o).abs().max())
    n_err = float((n - n_o).abs().max())
    log(
        f"Export path vs Kokoro: max |Δaudio| = {err:.2e} ({100 * err / peak:.2f}% of peak), "
        f"spectral corr {sc:.5f}, max |ΔF0| = {f0_err:.3f} Hz, max |Δenergy| = {n_err:.2e}"
    )
    if err_o / peak > 0.01:
        sys.exit("The wrapper's logic does not reproduce Kokoro's audio; aborting.")
    if sc < 0.999 or f0_err > 1.0 or err / peak > 0.05:
        sys.exit(
            "The export path (packing removed, WebGPU-safe rewrites) changes the output audibly; aborting."
        )
    f0_per_frame = f0.shape[-1] / int(frames.sum())
    samples_per_frame = our_audio.shape[-1] / int(frames.sum())
    log(
        f"F0 values per frame: {f0_per_frame:g}, samples per frame: {samples_per_frame:g}"
    )

    # ---- export ----
    files = {}
    log("Exporting kokoro_prosody.onnx …")
    files["prosody"] = out / "kokoro_prosody.onnx"
    onnx_export(
        pro,
        tuple(torch.from_numpy(pf0[k]) for k in PROSODY_IN),
        files["prosody"],
        PROSODY_IN,
        PROSODY_OUT,
        {
            "input_ids": {1: "T"},
            "duration_scale": {1: "T"},
            "duration_override": {1: "T"},
            "durations": {1: "T"},
            "pred_durations": {1: "T"},
            "f0": {1: "F2"},
            "energy": {1: "F2"},
        },
        a.opset,
    )
    log("Exporting kokoro_decoder.onnx …")
    files["decoder"] = out / "kokoro_decoder.onnx"
    onnx_export(
        dec,
        (t_ids, t_st, frames, f0, n),
        files["decoder"],
        DECODER_IN,
        ["waveform"],
        {
            "input_ids": {1: "T"},
            "durations": {1: "T"},
            "f0": {1: "F2"},
            "energy": {1: "F2"},
            "waveform": {1: "N"},
        },
        a.opset,
    )

    opt = {}
    if not a.no_optimise:
        for p in list(files.values()):
            log(f"Optimising {p.name} …")
            opt[p.name] = optimise(p)
    if a.int8:
        log("Writing kokoro_prosody.int8.onnx …")
        files["prosody_int8"] = out / "kokoro_prosody.int8.onnx"
        to_int8(files["prosody"], files["prosody_int8"])
    fp16_info = None
    if a.fp16:
        log("Writing kokoro_decoder.fp16.onnx …")
        files["decoder_fp16"] = out / "kokoro_decoder.fp16.onnx"
        sp = session(files["prosody"])
        scan = []
        for ps in TEST_PHONEMES:  # normal plus extreme edits: octave up/down, loud
            ids, st = ids_for(ps), style_for(tv, len(ps))
            o = run(sp, p_feeds(ids, st))
            base = {
                "input_ids": np.array([ids], np.int64),
                "style": st.astype(np.float32),
                "durations": o["durations"],
                "f0": o["f0"],
                "energy": o["energy"],
            }
            e_sd = float(o["energy"].std()) or 1.0
            scan += [
                base,
                dict(base, f0=o["f0"] * 2),
                dict(base, f0=o["f0"] * 0.5),
                dict(base, energy=o["energy"] + 2 * e_sd),
            ]
        try:
            fp16_info = to_fp16(files["decoder"], files["decoder_fp16"], scan)
        except Exception as e:
            log(
                f"  fp16 conversion failed ({type(e).__name__}: {e}); skipping the fp16 decoder"
            )
            files.pop("decoder_fp16").unlink(missing_ok=True)

    # ---- verification ----
    report = {}
    if not a.no_verify:
        log("\nVerifying against PyTorch …")
        for i, ps in enumerate(TEST_PHONEMES):
            ids, st = ids_for(ps), style_for(tv, len(ps))
            pf = p_feeds(ids, st)
            with no_packing():
                tf, _, tf0, tn = pro(*[torch.from_numpy(pf[k]) for k in PROSODY_IN])
                torch.manual_seed(0)
                tw = dec(torch.tensor([ids]), torch.from_numpy(st), tf, tf0, tn).numpy()
            r = report.setdefault(
                f"sentence_{i}",
                {"tokens": len(ids), "audio_s": round(tw.size / 24000, 2)},
            )
            for key in ("prosody", "prosody_int8"):
                if key not in files:
                    continue
                try:
                    s = session(files[key])
                    o = run(s, pf)
                except Exception as e:
                    r[key] = {"error": f"{type(e).__name__}: {e}"}
                    log(f"  {files[key].name} failed: {e}")
                    continue
                same = np.array_equal(o["durations"], tf.numpy())
                if not same:  # compare curves on identical timing
                    o = run(
                        s, dict(pf, duration_override=tf.numpy().astype(np.float32))
                    )
                r[key] = {
                    "durations_identical": bool(same),
                    "f0_corr": round(corr(o["f0"], tf0.numpy()), 6),
                    "f0_max_abs_hz": round(
                        float(np.abs(o["f0"] - tf0.numpy()).max()), 3
                    ),
                    "energy_corr": round(corr(o["energy"], tn.numpy()), 6),
                    "cpu_s": round(bench(s, pf), 4),
                }
            dfeeds = {
                "input_ids": np.array([ids], np.int64),
                "style": st,
                "durations": tf.numpy(),
                "f0": tf0.numpy(),
                "energy": tn.numpy(),
            }
            for key in ("decoder", "decoder_fp16"):
                if key not in files:
                    continue
                try:
                    s = session(files[key])
                    w = run(s, dfeeds)["waveform"]
                except Exception as e:
                    r[key] = {"error": f"{type(e).__name__}: {e}"}
                    log(f"  {files[key].name} failed: {e}")
                    continue
                r[key] = {
                    "same_length": bool(w.size == tw.size),
                    "spectral_corr": round(spec_corr(w, tw), 5),
                    "cpu_s": round(bench(s, dfeeds), 4),
                }

        # controls do what they say
        s = session(files["prosody"])
        ids, st = ids_for(TEST_PHONEMES[1]), style_for(tv, len(TEST_PHONEMES[1]))
        base = run(s, p_feeds(ids, st))
        fast = run(s, p_feeds(ids, st, speed=np.array([1.5], np.float32)))
        ov = np.full((1, len(ids)), NAN, np.float32)
        ov[0, 5] = 30
        lng = run(s, p_feeds(ids, st, duration_override=ov))
        report["controls"] = {
            "frames_default": int(base["durations"].sum()),
            "frames_speed_1.5": int(fast["durations"].sum()),
            "duration_override_applied": bool(lng["durations"][0, 5] == 30),
            "f0_length_follows_durations": bool(
                lng["f0"].shape[-1] == round(f0_per_frame * lng["durations"].sum())
            ),
        }
        log(json.dumps(report, indent=2))
        bad = [
            f"{k}/{m}"
            for k, v in report.items()
            if k.startswith("sentence")
            for m, res in v.items()
            if isinstance(res, dict)
            and m in ("prosody", "decoder")
            and (
                "error" in res
                or res.get("f0_corr", 1) < 0.999
                or res.get("spectral_corr", 1) < 0.97
                or not res.get("durations_identical", True)
            )
        ]
        warn = [
            f"{k}/{m}"
            for k, v in report.items()
            if k.startswith("sentence")
            for m, res in v.items()
            if isinstance(res, dict)
            and (res.get("f0_corr", 1) < 0.99 or res.get("spectral_corr", 1) < 0.95)
        ]
        if warn:
            log("WARNING, listen before using: " + ", ".join(warn))
        if bad:
            sys.exit("fp32 export does not match PyTorch: " + ", ".join(bad))
        # optional variants that failed to load or run are removed, so the page never picks them
        for key in ("prosody_int8", "decoder_fp16"):
            if key in files and any(
                "error" in v.get(key, {})
                for k, v in report.items()
                if k.startswith("sentence")
            ):
                log(f"Removing {files[key].name}: it failed verification")
                files.pop(key).unlink(missing_ok=True)

    (out / "vocab.json").write_text(json.dumps(vocab, ensure_ascii=False, indent=1))
    manifest = {
        "source": REPO,
        "sample_rate": 24000,
        "samples_per_frame": samples_per_frame,
        "f0_per_frame": f0_per_frame,
        "context_length": int(getattr(km, "context_length", 512)),
        "pad_id": 0,
        "style_dim": 256,
        "style_row": "min(number_of_phoneme_chars - 1, rows - 1)",
        "vocab_file": "vocab.json",
        "voices": voices,
        "phonemizer": "eSpeak NG IPA with Kokoro post-processing (en-us for voices a*, en-gb for b*)",
        "models": {
            "prosody": {
                "file": files["prosody"].name,
                "inputs": PROSODY_IN,
                "outputs": PROSODY_OUT,
            },
            "decoder": {
                "file": files["decoder"].name,
                "inputs": DECODER_IN,
                "outputs": ["waveform"],
            },
        },
        "variants": {
            k: {"file": p.name, "mb": round(p.stat().st_size / 1e6, 1)}
            for k, p in files.items()
        },
        "optimisation": opt,
        "fp16_decoder": fp16_info,
        "verification": report,
        "suggested_backends": {
            "prosody": "wasm (int8 if present)",
            "decoder": "webgpu, fp32 unless fp16 verified",
        },
    }
    (out / "manifest.json").write_text(
        json.dumps(manifest, indent=2, ensure_ascii=False)
    )
    log(f"\nDone. Files in {out.resolve()}:")
    for k, v in manifest["variants"].items():
        log(f"  {v['file']:<30} {v['mb']:>7} MB")


if __name__ == "__main__":
    main()
