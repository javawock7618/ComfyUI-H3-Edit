import asyncio
import base64
import copy
import gc
import hashlib
import io
import json
import math
import os
import re
import traceback
import uuid

import numpy as np
import torch
import torch.nn.functional as F
from PIL import Image, ImageOps

import inspect

import folder_paths
import comfy.model_management
import comfy.nested_tensor
import comfy.samplers
import comfy.sd
import comfy.utils
import nodes as comfy_nodes

try:
    import cv2
except Exception:
    cv2 = None

try:
    import av
except Exception:
    av = None

try:
    from server import PromptServer
    from aiohttp import web
except Exception:
    PromptServer = None
    web = None


LOG_PREFIX = "[ComfyUI-H3-Edit]"
_REFINE_MAX_SHIFT = 5.0

_SAM3_MODEL_CACHE = {}
_TRACK_CACHE = {}
_MANUAL_TRACK_CACHE = {}
_TRACK_JOBS = {}


def _send_progress(node_id, stage, progress):
    if PromptServer is None or node_id is None:
        return
    try:
        srv = getattr(PromptServer, "instance", None)
        if srv is None:
            return
        prompt_id = getattr(srv, "last_prompt_id", None)
        payload = {
            "node_id": str(node_id),
            "stage": str(stage),
            "progress": float(max(0.0, min(1.0, progress))),
        }
        if prompt_id:
            payload["prompt_id"] = str(prompt_id)
        srv.send_sync("h3_edit_progress", payload)
    except Exception:
        pass


def _send_track_progress(node_id, stage, progress):
    """Send live tracking progress to the node's own top bar & SAM status via a dedicated event
    that does NOT interfere with ComfyUI Queue execution recovery."""
    if PromptServer is None or node_id is None:
        return
    try:
        srv = getattr(PromptServer, "instance", None)
        if srv is None:
            return
        payload = {
            "node_id": str(node_id),
            "stage": str(stage),
            "progress": float(max(0.0, min(1.0, progress))),
        }
        srv.send_sync("h3_edit_track_progress", payload)
    except Exception:
        pass


def _resolve_video_path(video_name: str) -> str:
    if not video_name:
        return ""
    v = str(video_name).strip()
    if os.path.isfile(v):
        return v
    for getter in (
        folder_paths.get_input_directory,
        folder_paths.get_temp_directory,
        folder_paths.get_output_directory,
    ):
        try:
            d = getter()
            cand = os.path.join(d, v)
            if os.path.isfile(cand):
                return cand
        except Exception:
            pass
    try:
        cand = folder_paths.get_annotated_filepath(v)
        if cand and os.path.isfile(cand):
            return cand
    except Exception:
        pass
    return ""


def _load_ref_image_file(rel_path: str):
    """Loads a built-in reference image file into a float32 [1, H, W, 3] tensor in [0, 1].
    Applies EXIF orientation transpose so rotated photos stay upright."""
    if not rel_path or not isinstance(rel_path, str):
        return None
    full_path = _resolve_video_path(rel_path)
    if not full_path or not os.path.isfile(full_path):
        print(f"{LOG_PREFIX} Reference image not found (skipped): {rel_path}")
        return None
    try:
        with Image.open(full_path) as im:
            im = ImageOps.exif_transpose(im).convert("RGB")
            arr = np.asarray(im, dtype=np.float32) / 255.0
        return torch.from_numpy(arr).unsqueeze(0).contiguous()
    except Exception as e:
        print(f"{LOG_PREFIX} Reference image load warning ({rel_path}): {e}")
        return None


def _normalize_ref_images_arg(ref_images):
    """Normalizes ref_images (list/tuple of tensors or single tensor or None) into a clean list of tensors."""
    if ref_images is None:
        return []
    if isinstance(ref_images, torch.Tensor):
        return [ref_images]
    if isinstance(ref_images, (list, tuple)):
        return [im for im in ref_images if isinstance(im, torch.Tensor)]
    return []


def _inject_ref_images_into_r2v_kwargs(r2v_kwargs: dict, param_names: set, ref_images_list: list):
    """Populates V3 Autogrow `ref_images` dict (or legacy flat `ref_image_N` kwargs) for MiniMaxH3ReferenceToVideo.
    Returns list of injected ref labels (e.g. ['ref_image_0', 'ref_image_1'])."""
    valid = _normalize_ref_images_arg(ref_images_list)
    if not valid:
        return []
    labels = [f"ref_image_{i}" for i in range(len(valid))]
    if not param_names or "ref_images" in param_names:
        r2v_kwargs["ref_images"] = {f"ref_image_{i}": img for i, img in enumerate(valid)}
        return labels

    injected = []
    for i, img in enumerate(valid):
        rk = f"ref_image_{i}"
        if rk in param_names:
            r2v_kwargs[rk] = img
            injected.append(rk)
        elif i == 0:
            for alt in ("ref_image_1", "reference_image", "image"):
                if alt in param_names:
                    r2v_kwargs[alt] = img
                    injected.append(alt)
                    break
    return injected


def _u8_frames_to_f32_tensor(frames_u8, chunk_size: int = 64, release_list: bool = False) -> torch.Tensor:
    """Stream-convert a list/array of uint8 RGB [H, W, 3] frames into a single float32 [N, H, W, 3] tensor
    in 64-frame chunks using in-place scaling (avoids 3-4x RAM spikes from np.stack().astype(f32) / 255.0)."""
    n = len(frames_u8)
    if n <= 0:
        return torch.empty((0, 0, 0, 3), dtype=torch.float32)
    h, w = int(frames_u8[0].shape[0]), int(frames_u8[0].shape[1])
    out = torch.empty((n, h, w, 3), dtype=torch.float32)
    step = max(1, int(chunk_size))
    is_list = isinstance(frames_u8, list)
    with torch.inference_mode():
        for pos in range(0, n, step):
            end = min(n, pos + step)
            chunk_np = np.stack(frames_u8[pos:end], axis=0) if is_list else np.ascontiguousarray(frames_u8[pos:end])
            if release_list and is_list:
                for k in range(pos, end):
                    frames_u8[k] = None
            sub = torch.from_numpy(chunk_np).to(dtype=torch.float32)
            sub.mul_(1.0 / 255.0)
            out[pos:end].copy_(sub)
            del sub, chunk_np
    if release_list and is_list:
        frames_u8.clear()
    return out


def _u8_masks_to_f32_tensor(masks_u8, chunk_size: int = 64) -> torch.Tensor:
    """Stream-convert a list/array of uint8 [H, W] masks into float32 [N, H, W] in 64-frame chunks."""
    n = len(masks_u8)
    if n <= 0:
        return torch.empty((0, 0, 0), dtype=torch.float32)
    h, w = int(masks_u8[0].shape[0]), int(masks_u8[0].shape[1])
    out = torch.empty((n, h, w), dtype=torch.float32)
    step = max(1, int(chunk_size))
    is_list = isinstance(masks_u8, list)
    with torch.inference_mode():
        for pos in range(0, n, step):
            end = min(n, pos + step)
            chunk_np = np.stack(masks_u8[pos:end], axis=0) if is_list else np.ascontiguousarray(masks_u8[pos:end])
            sub = torch.from_numpy(chunk_np).to(dtype=torch.float32)
            sub.mul_(1.0 / 255.0)
            out[pos:end].copy_(sub)
            del sub, chunk_np
    return out


def _read_video_frames(video_path: str, max_frames: int = 0):
    if not video_path or not os.path.isfile(video_path):
        raise FileNotFoundError(f"Video file not found: {video_path}")

    frames = []
    fps = 24.0

    if av is not None:
        container = None
        try:
            container = av.open(video_path)
            vstream = container.streams.video[0]
            if vstream.average_rate is not None:
                fps = float(vstream.average_rate)
            elif vstream.base_rate is not None:
                fps = float(vstream.base_rate)
            for i, frame in enumerate(container.decode(vstream)):
                if max_frames > 0 and i >= max_frames:
                    break
                frames.append(frame.to_ndarray(format="rgb24"))
        except Exception as e:
            print(f"{LOG_PREFIX} PyAV decode fallback to OpenCV: {e}")
            frames = []
        finally:
            if container is not None:
                try:
                    container.close()
                except Exception:
                    pass

    if not frames:
        if cv2 is None:
            raise RuntimeError("Neither PyAV nor OpenCV is available to read video.")
        cap = cv2.VideoCapture(video_path)
        try:
            if not cap.isOpened():
                raise RuntimeError(f"Failed to open video: {video_path}")
            cap_fps = cap.get(cv2.CAP_PROP_FPS)
            if cap_fps and cap_fps > 0.1:
                fps = float(cap_fps)
            idx = 0
            while True:
                ret, bgr = cap.read()
                if not ret:
                    break
                frames.append(cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB))
                idx += 1
                if max_frames > 0 and idx >= max_frames:
                    break
        finally:
            cap.release()

    if not frames:
        raise RuntimeError(f"Video contains 0 readable frames: {video_path}")

    out_tensor = _u8_frames_to_f32_tensor(frames, chunk_size=64, release_list=True)
    h, w = int(out_tensor.shape[1]), int(out_tensor.shape[2])
    return out_tensor, float(fps), w, h


def _read_single_frame_at_time(video_path: str, time_sec: float):
    if not video_path or not os.path.isfile(video_path):
        raise FileNotFoundError(f"Video not found: {video_path}")

    if cv2 is not None:
        cap = cv2.VideoCapture(video_path)
        try:
            if cap.isOpened():
                fps = cap.get(cv2.CAP_PROP_FPS) or 24.0
                total = int(cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0)
                target_idx = max(0, int(round(max(0.0, time_sec) * fps)))
                if total > 0:
                    target_idx = min(target_idx, total - 1)
                cap.set(cv2.CAP_PROP_POS_FRAMES, target_idx)
                ret, bgr = cap.read()
                if ret and bgr is not None:
                    return cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB), target_idx, float(fps)
        finally:
            cap.release()

    frames, fps, _, _ = _read_video_frames(video_path)
    target_idx = max(0, min(frames.shape[0] - 1, int(round(max(0.0, time_sec) * fps))))
    rgb = (frames[target_idx].numpy() * 255.0).clip(0, 255).astype(np.uint8)
    return rgb, target_idx, fps


def _extract_audio(video_path: str):
    if av is None or not video_path or not os.path.isfile(video_path):
        return None
    container = None
    try:
        container = av.open(video_path)
        if not container.streams.audio:
            return None
        astream = container.streams.audio[0]
        sr = int(astream.rate or 44100)
        resampler = av.AudioResampler(format="fltp", layout="stereo", rate=sr)
        chunks = []
        for frame in container.decode(astream):
            out_frames = resampler.resample(frame)
            if not isinstance(out_frames, list):
                out_frames = [out_frames]
            for of in out_frames:
                if of is None:
                    continue
                arr = of.to_ndarray()
                if arr.ndim == 1:
                    arr = np.stack([arr, arr], axis=0)
                elif arr.shape[0] == 1:
                    arr = np.repeat(arr, 2, axis=0)
                chunks.append(arr.astype(np.float32))
        if not chunks:
            return None
        wav = np.concatenate(chunks, axis=1)
        return {"waveform": torch.from_numpy(wav).unsqueeze(0), "sample_rate": sr}
    except Exception as e:
        print(f"{LOG_PREFIX} Audio extract skipped: {e}")
        return None
    finally:
        if container is not None:
            try:
                container.close()
            except Exception:
                pass


def _slice_audio(audio_dict, start_sec: float, end_sec: float):
    if audio_dict is None or not isinstance(audio_dict, dict):
        return None
    wav = audio_dict.get("waveform")
    sr = int(audio_dict.get("sample_rate", 44100))
    if wav is None or wav.ndim != 3:
        return None
    total_samples = wav.shape[-1]
    s0 = max(0, min(total_samples, int(round(start_sec * sr))))
    s1 = max(s0 + 1, min(total_samples, int(round(end_sec * sr))))
    return {"waveform": wav[:, :, s0:s1].clone(), "sample_rate": sr}


def _safe_float(val, default: float = 0.50, lo: float = 0.0, hi: float = 1.0) -> float:
    if val is None or val == "":
        return float(default)
    try:
        v = float(val)
        if not math.isfinite(v):
            return float(default)
        return max(float(lo), min(float(hi), v))
    except Exception:
        return float(default)


def _snap_dim(val: int, multiple: int = 32, min_val: int = 64) -> int:
    return max(min_val, int(round(val / multiple)) * multiple)


def _snap_h3_frames(n: int) -> int:
    """MiniMax-H3 native frame grid: 17k + 5 (5, 22, 39, 56, 73, 90, 107, 124, ...)."""
    if n <= 5:
        return 5
    k = int(math.ceil((n - 5) / 17.0))
    return max(5, 17 * k + 5)


def _h3_video_latent_t(aligned_frames: int) -> int:
    """MiniMax-H3 native latent temporal length: 5k + 2 where aligned_frames = 17k + 5."""
    k = max(0, int(round((aligned_frames - 5) / 17.0)))
    return 5 * k + 2


def _resize_images(images: torch.Tensor, target_w: int, target_h: int) -> torch.Tensor:
    if images.shape[1] == target_h and images.shape[2] == target_w:
        return images
    x = images.permute(0, 3, 1, 2)
    x = F.interpolate(x, size=(target_h, target_w), mode="bilinear", align_corners=False)
    return x.permute(0, 2, 3, 1).contiguous()


def _resize_masks(masks: torch.Tensor, target_w: int, target_h: int) -> torch.Tensor:
    if masks.shape[1] == target_h and masks.shape[2] == target_w:
        return masks
    x = masks.unsqueeze(1)
    x = F.interpolate(x, size=(target_h, target_w), mode="bilinear", align_corners=False)
    return x.squeeze(1).contiguous()


def _postprocess_mask_tensor(masks: torch.Tensor, grow: int = 0, blur: float = 0.0, invert: bool = False) -> torch.Tensor:
    out = masks.detach().float().clamp(0.0, 1.0)
    orig_dev = out.device
    orig_dtype = out.dtype
    do_grow = int(grow) != 0
    do_blur = bool(blur and float(blur) > 0.05)

    if cv2 is not None and (do_grow or do_blur):
        np_m = out.cpu().numpy()
        if do_grow:
            r = abs(int(grow))
            k = r * 2 + 1
            kern = np.ones((k, k), dtype=np.uint8)
            morph_fn = cv2.dilate if int(grow) > 0 else cv2.erode
            np_m = np.stack([morph_fn(np_m[i], kern, borderType=cv2.BORDER_REPLICATE) for i in range(np_m.shape[0])], axis=0)
        if do_blur:
            ksize = max(3, (int(round(float(blur))) * 2 + 1) | 1)
            sig = float(blur) * 0.5
            np_m = np.stack([cv2.GaussianBlur(np_m[i], (ksize, ksize), sigmaX=sig) for i in range(np_m.shape[0])], axis=0)
        out = torch.from_numpy(np_m).to(device=orig_dev, dtype=orig_dtype)
    else:
        if do_grow:
            r = abs(int(grow))
            k = r * 2 + 1
            x = out.unsqueeze(1)
            if int(grow) > 0:
                x = F.max_pool2d(x, kernel_size=(1, k), stride=1, padding=(0, r))
                x = F.max_pool2d(x, kernel_size=(k, 1), stride=1, padding=(r, 0))
            else:
                x = -F.max_pool2d(-x, kernel_size=(1, k), stride=1, padding=(0, r))
                x = -F.max_pool2d(-x, kernel_size=(k, 1), stride=1, padding=(r, 0))
            out = x.squeeze(1)

        if do_blur:
            r = max(1, int(round(float(blur))))
            k = r * 2 + 1
            x = out.unsqueeze(1)
            x = F.avg_pool2d(x, kernel_size=(1, k), stride=1, padding=(0, r))
            x = F.avg_pool2d(x, kernel_size=(k, 1), stride=1, padding=(r, 0))
            out = x.squeeze(1)

    if invert:
        out = 1.0 - out
    return out.clamp(0.0, 1.0)


def _parse_fg_targets(prompt_str: str):
    """Splits a comma/semicolon-separated target list (ASCII or CJK commas) into unique target prompts."""
    if not prompt_str or not isinstance(prompt_str, str):
        return []
    raw_parts = prompt_str.replace("、", ",").replace("，", ",").replace(";", ",").split(",")
    seen = set()
    targets = []
    for part in raw_parts:
        t = part.strip()
        if not t:
            continue
        key = t.lower()
        if key not in seen:
            seen.add(key)
            targets.append(t)
    return targets


def _compute_lowfreq_diff_map(seg_orig: torch.Tensor, edited_seg: torch.Tensor) -> torch.Tensor:
    """Computes a smooth low-frequency RMS color difference map [F, H, W] in [0, 1].
    Strong spatial downsampling + box filtering cancels out 1-3px VAE Japanese font / high-frequency
    artifacts on static signs & posters while preserving real foreground object silhouettes."""
    f, h, w, _ = edited_seg.shape
    a = seg_orig[:, :, :, :3].detach().cpu().float().permute(0, 3, 1, 2)
    b = edited_seg[:, :, :, :3].detach().cpu().float().permute(0, 3, 1, 2)

    short_side = max(1, min(h, w))
    scale = min(1.0, 48.0 / float(short_side))
    lh = max(8, min(h, int(round(h * scale))))
    lw = max(8, min(w, int(round(w * scale))))

    a_lo = F.interpolate(a, size=(lh, lw), mode="bilinear", align_corners=False)
    b_lo = F.interpolate(b, size=(lh, lw), mode="bilinear", align_corners=False)

    # Two 3x3 average-pool passes approximate a smooth Gaussian low-pass filter
    for _ in range(2):
        a_lo = F.avg_pool2d(a_lo, kernel_size=3, stride=1, padding=1)
        b_lo = F.avg_pool2d(b_lo, kernel_size=3, stride=1, padding=1)

    diff_lo = torch.sqrt(((b_lo - a_lo) ** 2).mean(dim=1, keepdim=True) + 1e-8)
    diff_full = F.interpolate(diff_lo, size=(h, w), mode="bilinear", align_corners=False).squeeze(1)
    return diff_full.clamp(0.0, 1.0)


def _connected_components_u8(bin_u8: np.ndarray):
    """Returns (num_labels, labels_int32) for a 2D binary uint8 mask using cv2 (or pure NumPy fallback)."""
    if cv2 is not None:
        return cv2.connectedComponents(bin_u8, connectivity=8)
    try:
        from scipy import ndimage
        labels, num_feat = ndimage.label(bin_u8 > 0, structure=np.ones((3, 3), dtype=np.int32))
        return int(num_feat) + 1, labels.astype(np.int32)
    except Exception:
        # Pure-Python 8-connected BFS fallback on downsampled grid if neither cv2 nor scipy exists
        h, w = bin_u8.shape
        labels = np.zeros((h, w), dtype=np.int32)
        cur_lbl = 0
        ys, xs = np.nonzero(bin_u8)
        for idx in range(len(ys)):
            sy, sx = int(ys[idx]), int(xs[idx])
            if labels[sy, sx] != 0:
                continue
            cur_lbl += 1
            stack = [(sy, sx)]
            labels[sy, sx] = cur_lbl
            while stack:
                cy, cx = stack.pop()
                for dy in (-1, 0, 1):
                    ny = cy + dy
                    if ny < 0 or ny >= h:
                        continue
                    for dx in (-1, 0, 1):
                        nx = cx + dx
                        if nx < 0 or nx >= w:
                            continue
                        if bin_u8[ny, nx] and labels[ny, nx] == 0:
                            labels[ny, nx] = cur_lbl
                            stack.append((ny, nx))
        return cur_lbl + 1, labels


def _apply_blob_lowfreq_diff_gate(
    fg_mask_bhw: torch.Tensor,
    lowfreq_diff_bhw: torch.Tensor,
    diff_gate: float,
):
    """Filters a SAM 3.1 foreground mask [F, H, W] at the connected-component (blob) level using
    the 85th-percentile low-frequency diff inside each blob.
    - Static printed objects on posters/signs (entire blob has tiny low-freq diff) -> rejected.
    - Moving/added objects (even white-shirt-over-white-sign where head/hair/limbs/shadow carry diff) -> full blob kept.
    Returns (gated_mask_bhw, kept_blobs, total_blobs)."""
    gate = float(max(0.0, diff_gate))
    fg_cpu = fg_mask_bhw.detach().cpu().float().clamp(0.0, 1.0)
    if gate <= 1e-4:
        return fg_cpu, 0, 0

    diff_np = lowfreq_diff_bhw.detach().cpu().float().numpy()
    fg_np = fg_cpu.numpy()
    f_count, h, w = fg_np.shape
    out_np = np.zeros_like(fg_np, dtype=np.float32)

    kept_blobs = 0
    total_blobs = 0
    dil_kernel = np.ones((5, 5), dtype=np.uint8) if cv2 is not None else None

    for fi in range(f_count):
        m_f = fg_np[fi]
        if float(m_f.max()) <= 0.10:
            continue
        bin_u8 = (m_f >= 0.35).astype(np.uint8)
        if not bin_u8.any():
            continue

        num_labels, labels = _connected_components_u8(bin_u8)
        n_comp = max(0, int(num_labels) - 1)
        if n_comp == 0:
            continue

        diff_f = diff_np[fi]
        frame_keep = np.zeros((h, w), dtype=np.uint8)
        frame_kept_count = 0

        for lbl in range(1, int(num_labels)):
            comp = labels == lbl
            total_blobs += 1
            vals = diff_f[comp]
            if vals.size == 0:
                continue
            blob_score = float(np.percentile(vals, 85)) if vals.size >= 4 else float(vals.max())
            if blob_score >= gate:
                frame_keep[comp] = 1
                frame_kept_count += 1
                kept_blobs += 1

        if frame_kept_count == 0:
            continue
        if frame_kept_count == n_comp:
            out_np[fi] = m_f
        else:
            if cv2 is not None and dil_kernel is not None:
                keep_soft = cv2.dilate(frame_keep, dil_kernel, iterations=1).astype(np.float32)
            else:
                keep_t = torch.from_numpy(frame_keep.astype(np.float32)).unsqueeze(0).unsqueeze(0)
                keep_soft = F.max_pool2d(keep_t, kernel_size=5, stride=1, padding=2).squeeze(0).squeeze(0).numpy()
            out_np[fi] = m_f * keep_soft

    return torch.from_numpy(out_np), kept_blobs, total_blobs


def _find_node_class(candidate_names):
    mappings = getattr(comfy_nodes, "NODE_CLASS_MAPPINGS", {}) or {}
    for name in candidate_names:
        if name in mappings:
            return name, mappings[name]
    lower_map = {k.lower(): (k, v) for k, v in mappings.items()}
    for name in candidate_names:
        hit = lower_map.get(name.lower())
        if hit:
            return hit
    return None, None


def _unwrap_node_output(res):
    if hasattr(res, "args"):
        res = res.args
    elif hasattr(res, "result"):
        res = res.result
    if isinstance(res, dict) and "result" in res:
        res = res["result"]
    if not isinstance(res, (tuple, list)):
        return (res,)
    return res


def _get_callable_param_names(node_cls):
    if hasattr(node_cls, "execute") and callable(getattr(node_cls, "execute")):
        try:
            sig = inspect.signature(node_cls.execute)
            has_varkw = any(p.kind == inspect.Parameter.VAR_KEYWORD for p in sig.parameters.values())
            if not has_varkw:
                return set(sig.parameters.keys())
        except Exception:
            pass
    try:
        itypes = node_cls.INPUT_TYPES()
        all_keys = set()
        for sec in ("required", "optional", "hidden"):
            if isinstance(itypes.get(sec), dict):
                all_keys.update(itypes[sec].keys())
        return all_keys
    except Exception:
        return set()


def _call_comfy_node(node_cls, **kwargs):
    # ComfyUI V3 io.ComfyNode exposes classmethod execute(...)
    if hasattr(node_cls, "execute") and callable(getattr(node_cls, "execute")):
        exec_fn = getattr(node_cls, "execute")
        valid_kwargs = dict(kwargs)
        try:
            sig = inspect.signature(exec_fn)
            has_varkw = any(p.kind == inspect.Parameter.VAR_KEYWORD for p in sig.parameters.values())
            if not has_varkw:
                valid_kwargs = {k: v for k, v in kwargs.items() if k in sig.parameters}
        except Exception:
            pass
        return _unwrap_node_output(exec_fn(**valid_kwargs))

    inst = node_cls()
    fn_name = getattr(node_cls, "FUNCTION", "execute")
    fn = getattr(inst, fn_name)
    valid_kwargs = dict(kwargs)
    try:
        sig = inspect.signature(fn)
        has_varkw = any(p.kind == inspect.Parameter.VAR_KEYWORD for p in sig.parameters.values())
        if not has_varkw:
            valid_kwargs = {k: v for k, v in kwargs.items() if k in sig.parameters}
        else:
            keys = _get_callable_param_names(node_cls)
            if keys:
                valid_kwargs = {k: v for k, v in kwargs.items() if k in keys}
    except Exception:
        pass
    return _unwrap_node_output(fn(**valid_kwargs))


def _load_sam3_checkpoint(ckpt_name: str):
    if not ckpt_name or ckpt_name == "None":
        return None, None
    if ckpt_name in _SAM3_MODEL_CACHE:
        return _SAM3_MODEL_CACHE[ckpt_name]

    _, loader_cls = _find_node_class(["CheckpointLoaderSimple"])
    if loader_cls is None:
        raise RuntimeError("CheckpointLoaderSimple not found in ComfyUI.")
    with torch.inference_mode():
        res = _call_comfy_node(loader_cls, ckpt_name=ckpt_name)
    sam_model, sam_clip = res[0], res[1]
    _SAM3_MODEL_CACHE[ckpt_name] = (sam_model, sam_clip)
    return sam_model, sam_clip


def _ensure_prompt_server_progress_attrs():
    """Ensure PromptServer.instance has progress hook attributes when called from HTTP routes before any prompt runs."""
    if PromptServer is None:
        return
    srv = getattr(PromptServer, "instance", None)
    if srv is None:
        return
    for attr in ("last_prompt_id", "last_node_id", "client_id"):
        if not hasattr(srv, attr):
            try:
                setattr(srv, attr, None)
            except Exception:
                pass


def _run_native_sam3_track(images_bhwc: torch.Tensor, sam3_prompt: str, sam3_checkpoint: str = "None", sam3_threshold: float = 0.50, from_http: bool = False) -> torch.Tensor:
    _ensure_prompt_server_progress_attrs()
    srv = getattr(PromptServer, "instance", None) if PromptServer is not None else None
    saved_last_node_id = None
    hid_node_progress = False
    if from_http and srv is not None and hasattr(srv, "last_node_id"):
        saved_last_node_id = getattr(srv, "last_node_id", None)
        try:
            srv.last_node_id = None
            hid_node_progress = True
        except Exception:
            pass
    try:
        with torch.inference_mode():
            res_mask = _run_native_sam3_track_impl(
                images_bhwc,
                sam3_prompt=sam3_prompt,
                sam3_checkpoint=sam3_checkpoint,
                sam3_threshold=sam3_threshold,
            )
        if isinstance(res_mask, torch.Tensor):
            return torch.from_numpy(res_mask.detach().cpu().float().numpy().copy())
        return res_mask
    finally:
        if hid_node_progress and srv is not None:
            try:
                srv.last_node_id = saved_last_node_id
            except Exception:
                pass


def _run_native_sam3_track_impl(images_bhwc: torch.Tensor, sam3_prompt: str, sam3_checkpoint: str = "None", sam3_threshold: float = 0.50) -> torch.Tensor:
    b, h, w, _ = images_bhwc.shape
    if not sam3_prompt or not sam3_prompt.strip():
        return torch.ones((b, h, w), dtype=torch.float32)

    if not sam3_checkpoint or sam3_checkpoint == "None":
        raise RuntimeError("SAM 3.1 checkpoint is required for SAM 3.1 segmentation.")
    sam3_model, sam3_clip = _load_sam3_checkpoint(sam3_checkpoint)

    _, clip_enc_cls = _find_node_class(["CLIPTextEncode"])
    if clip_enc_cls is None:
        raise RuntimeError("CLIPTextEncode node not found.")
    cond_res = _call_comfy_node(clip_enc_cls, clip=sam3_clip, text=sam3_prompt.strip())
    conditioning = cond_res[0]

    _, track_cls = _find_node_class([
        "SAM3_VideoTrack",
        "SAM3VideoTrack",
        "RunSAM3VideoTrack",
        "SAM3_VideoSegmentation",
        "SAM3Track",
    ])
    if track_cls is None:
        raise RuntimeError("Native SAM 3.1 tracking node (SAM3_VideoTrack) not found in NODE_CLASS_MAPPINGS.")

    thr = _safe_float(sam3_threshold, default=0.50, lo=0.0, hi=1.0)
    track_res = _call_comfy_node(
        track_cls,
        model=sam3_model,
        sam3_model=sam3_model,
        images=images_bhwc,
        image=images_bhwc,
        video=images_bhwc,
        conditioning=conditioning,
        positive=conditioning,
        prompt=sam3_prompt.strip(),
        text=sam3_prompt.strip(),
        score_threshold=thr,
        confidence_threshold=thr,
        detection_threshold=thr,
        threshold=thr,
    )

    mask_tensor = None
    track_obj = track_res[0] if isinstance(track_res, (tuple, list)) else track_res
    if isinstance(track_obj, torch.Tensor) and track_obj.ndim in (3, 4):
        mask_tensor = track_obj
    else:
        _, to_mask_cls = _find_node_class(["SAM3_TrackToMask", "SAM3TrackToMask", "SAM3MaskFromTrack"])
        if to_mask_cls is None:
            if isinstance(track_res, (tuple, list)):
                for item in track_res:
                    if isinstance(item, torch.Tensor) and item.ndim in (3, 4):
                        mask_tensor = item
                        break
            if mask_tensor is None:
                raise RuntimeError("SAM3_TrackToMask node not found.")
        else:
            m_res = _call_comfy_node(
                to_mask_cls,
                track_data=track_obj,
                track=track_obj,
                tracks=track_obj,
                sam3_track=track_obj,
                video_track=track_obj,
                images=images_bhwc,
            )
            mask_tensor = m_res[0] if isinstance(m_res, (tuple, list)) else m_res

    if mask_tensor is None:
        return torch.zeros((b, h, w), dtype=torch.float32)

    if mask_tensor.ndim == 4:
        if mask_tensor.shape[-1] == 1:
            mask_tensor = mask_tensor.squeeze(-1)
        elif mask_tensor.shape[1] == 1:
            mask_tensor = mask_tensor.squeeze(1)
        else:
            mask_tensor = mask_tensor.max(dim=1).values
    elif mask_tensor.ndim == 2:
        mask_tensor = mask_tensor.unsqueeze(0)

    mask_tensor = mask_tensor.detach().cpu().float().clamp(0.0, 1.0)
    if mask_tensor.shape[0] != b:
        if mask_tensor.shape[0] > b:
            mask_tensor = mask_tensor[:b]
        else:
            pad = mask_tensor[-1:].repeat(b - mask_tensor.shape[0], 1, 1)
            mask_tensor = torch.cat([mask_tensor, pad], dim=0)
    if mask_tensor.shape[1] != h or mask_tensor.shape[2] != w:
        mask_tensor = _resize_masks(mask_tensor, w, h)
    return mask_tensor


def _mask_to_png_b64(mask_hw_u8: np.ndarray) -> str:
    pil = Image.fromarray(mask_hw_u8, mode="L")
    buf = io.BytesIO()
    pil.save(buf, format="PNG", optimize=True)
    return "data:image/png;base64," + base64.b64encode(buf.getvalue()).decode("ascii")


def _decode_manual_mask_rgba(data_url: str, target_h: int, target_w: int):
    """Decode manual paint overlay PNG (RGBA data URL) into (val_hw, alpha_hw) float32 tensors in [0, 1].
    White (R=1, A=1) adds mask, Black (R=0, A=1) erases mask (even over SAM 3.1), Transparent (A=0) leaves base untouched.
    Returns (None, None) when empty or invalid."""
    if not data_url or not isinstance(data_url, str):
        return None, None
    s = data_url.strip()
    if not s:
        return None, None
    try:
        if "," in s:
            s = s.split(",", 1)[1]
        raw = base64.b64decode(s)
        img = Image.open(io.BytesIO(raw)).convert("RGBA")
        if img.size != (int(target_w), int(target_h)):
            img = img.resize((int(target_w), int(target_h)), Image.Resampling.BILINEAR)
        arr = np.asarray(img, dtype=np.float32) / 255.0
        alpha = np.clip(arr[:, :, 3], 0.0, 1.0)
        if float(alpha.max()) <= 1e-4:
            return None, None
        val = np.clip(arr[:, :, 0], 0.0, 1.0)
        return torch.from_numpy(val), torch.from_numpy(alpha)
    except Exception as e:
        print(f"{LOG_PREFIX} Manual mask decode warning: {e}")
        return None, None




def _is_valid_step_homography(H: np.ndarray, w: int, h: int, max_persp: float = 1.2e-3) -> bool:
    if H is None or H.shape != (3, 3) or not np.all(np.isfinite(H)):
        return False
    if abs(float(H[2, 2])) < 1e-6:
        return False
    Hn = H / float(H[2, 2])
    if abs(float(Hn[2, 0])) > max_persp or abs(float(Hn[2, 1])) > max_persp:
        return False
    corners = np.array([[[0.0, 0.0]], [[float(w), 0.0]], [[float(w), float(h)]], [[0.0, float(h)]]], dtype=np.float32)
    warped = cv2.perspectiveTransform(corners, Hn).reshape(4, 2)
    if not np.all(np.isfinite(warped)):
        return False
    x = warped[:, 0]
    y = warped[:, 1]
    area = 0.5 * float(np.sum(x * np.roll(y, -1) - np.roll(x, -1) * y))
    orig_area = float(max(1, w * h))
    ratio = area / orig_area
    if ratio < 0.55 or ratio > 1.80:
        return False
    for k in range(4):
        p0 = warped[k]
        p1 = warped[(k + 1) % 4]
        p2 = warped[(k + 2) % 4]
        cross = float((p1[0] - p0[0]) * (p2[1] - p1[1]) - (p1[1] - p0[1]) * (p2[0] - p1[0]))
        if cross <= 0.0:
            return False
    return True


def _is_valid_cum_homography(H: np.ndarray, w: int, h: int) -> bool:
    if H is None or H.shape != (3, 3) or not np.all(np.isfinite(H)):
        return False
    if abs(float(H[2, 2])) < 1e-6:
        return False
    Hn = H / float(H[2, 2])
    corners = np.array([[[0.0, 0.0]], [[float(w), 0.0]], [[float(w), float(h)]], [[0.0, float(h)]]], dtype=np.float32)
    warped = cv2.perspectiveTransform(corners, Hn).reshape(4, 2)
    if not np.all(np.isfinite(warped)):
        return False
    x = warped[:, 0]
    y = warped[:, 1]
    area = 0.5 * float(np.sum(x * np.roll(y, -1) - np.roll(x, -1) * y))
    orig_area = float(max(1, w * h))
    ratio = area / orig_area
    if ratio < 0.12 or ratio > 8.0:
        return False
    for k in range(4):
        p0 = warped[k]
        p1 = warped[(k + 1) % 4]
        p2 = warped[(k + 2) % 4]
        cross = float((p1[0] - p0[0]) * (p2[1] - p1[1]) - (p1[1] - p0[1]) * (p2[0] - p1[0]))
        if cross <= 0.0:
            return False
    return True


def _run_fb_lk(prev_gray: np.ndarray, curr_gray: np.ndarray, pts0: np.ndarray, init_shift=None):
    """Forward-backward checked pyramidal LK optical flow with optional initial translation flow."""
    lk_base = dict(
        winSize=(31, 31),
        maxLevel=4,
        criteria=(cv2.TERM_CRITERIA_EPS | cv2.TERM_CRITERIA_COUNT, 30, 0.01),
    )
    if init_shift is not None:
        dx0, dy0 = float(init_shift[0]), float(init_shift[1])
        pts1_init = pts0.copy()
        pts1_init[:, 0, 0] += dx0
        pts1_init[:, 0, 1] += dy0
        pts1, st1, _ = cv2.calcOpticalFlowPyrLK(
            prev_gray, curr_gray, pts0, pts1_init, flags=cv2.OPTFLOW_USE_INITIAL_FLOW, **lk_base
        )
    else:
        pts1, st1, _ = cv2.calcOpticalFlowPyrLK(prev_gray, curr_gray, pts0, None, **lk_base)

    if pts1 is None or st1 is None:
        return np.empty((0, 2), dtype=np.float32), np.empty((0, 2), dtype=np.float32)

    if init_shift is not None:
        dx0, dy0 = float(init_shift[0]), float(init_shift[1])
        pts0_init = pts1.copy()
        pts0_init[:, 0, 0] -= dx0
        pts0_init[:, 0, 1] -= dy0
        pts0_back, st2, _ = cv2.calcOpticalFlowPyrLK(
            curr_gray, prev_gray, pts1, pts0_init, flags=cv2.OPTFLOW_USE_INITIAL_FLOW, **lk_base
        )
    else:
        pts0_back, st2, _ = cv2.calcOpticalFlowPyrLK(curr_gray, prev_gray, pts1, None, **lk_base)

    if pts0_back is None or st2 is None:
        return np.empty((0, 2), dtype=np.float32), np.empty((0, 2), dtype=np.float32)

    fb_err = np.linalg.norm((pts0 - pts0_back).reshape(-1, 2), axis=1)
    good = (st1.reshape(-1) == 1) & (st2.reshape(-1) == 1) & (fb_err < 3.0)
    return pts0.reshape(-1, 2)[good], pts1.reshape(-1, 2)[good]


def _estimate_frame_motion_h(prev_gray: np.ndarray, curr_gray: np.ndarray, hann: np.ndarray = None) -> np.ndarray:
    """Estimate dominant camera motion 3x3 homography (prev -> curr) robustly across fast pans,
    motion blur, and dark indoor scenes with foreground subjects:
      1. Coarse translation via Hanning-windowed phaseCorrelate
      2. Pyramidal LK optical flow seeded with coarse shift (and compared with zero-init LK)
      3. Safe Homography (mild perspective only) -> Partial Affine (RANSAC) -> PhaseCorrelate fallback."""
    eye = np.eye(3, dtype=np.float64)
    if cv2 is None:
        return eye
    h, w = prev_gray.shape[:2]

    # Step 1: Coarse translation via Hanning-windowed phaseCorrelate (immune to fast pan + motion blur)
    pc_shift = None
    pc_resp = 0.0
    try:
        if hann is None:
            hann = cv2.createHanningWindow((w, h), cv2.CV_32F)
        shift, response = cv2.phaseCorrelate(prev_gray.astype(np.float32), curr_gray.astype(np.float32), hann)
        if np.isfinite(shift[0]) and np.isfinite(shift[1]):
            dx0, dy0 = float(shift[0]), float(shift[1])
            if abs(dx0) < w * 0.38 and abs(dy0) < h * 0.38:
                pc_shift = (dx0, dy0)
                pc_resp = float(response)
    except Exception:
        pass

    # Step 2: Detect features & run FB-checked LK (seeded with coarse shift if significant)
    pts0 = cv2.goodFeaturesToTrack(
        prev_gray,
        maxCorners=500,
        qualityLevel=0.008,
        minDistance=max(6, min(w, h) // 42),
        blockSize=7,
    )
    if pts0 is not None and len(pts0) >= 6:
        p0_a, p1_a = _run_fb_lk(prev_gray, curr_gray, pts0, init_shift=None)
        if pc_shift is not None and pc_resp >= 0.08 and math.hypot(pc_shift[0], pc_shift[1]) >= 2.0:
            p0_b, p1_b = _run_fb_lk(prev_gray, curr_gray, pts0, init_shift=pc_shift)
            if len(p0_b) >= len(p0_a):
                p0, p1 = p0_b, p1_b
            else:
                p0, p1 = p0_a, p1_a
        else:
            p0, p1 = p0_a, p1_a

        if len(p0) >= 6:
            # Deadzone for static cameras to avoid micro-jitter
            med_disp = float(np.median(np.linalg.norm(p1 - p0, axis=1)))
            if med_disp < 0.25 and (pc_shift is None or pc_resp < 0.20 or math.hypot(pc_shift[0], pc_shift[1]) < 0.5):
                return eye

            # 2a. Try full homography only when strongly supported with mild perspective (prevents bowtie/drift)
            if len(p0) >= 16:
                H, inliers = cv2.findHomography(p0, p1, cv2.RANSAC, 4.0)
                if H is not None and inliers is not None:
                    inlier_cnt = int(inliers.sum())
                    inlier_ratio = float(inlier_cnt) / float(len(p0))
                    if inlier_cnt >= 14 and inlier_ratio >= 0.35 and _is_valid_step_homography(H, w, h, max_persp=6.0e-4):
                        return H.astype(np.float64) / float(H[2, 2])

            # 2b. Partial affine (translation + rotation + uniform scale): very stable on fast pans / foreground subjects
            M, inliers = cv2.estimateAffinePartial2D(p0, p1, method=cv2.RANSAC, ransacReprojThreshold=4.0)
            if M is not None and np.all(np.isfinite(M)):
                inlier_cnt = int(inliers.sum()) if inliers is not None else len(p0)
                if inlier_cnt >= 5:
                    H_aff = np.eye(3, dtype=np.float64)
                    H_aff[:2, :] = M
                    if _is_valid_step_homography(H_aff, w, h):
                        return H_aff

    # Step 3: Fallback to Hanning-windowed phaseCorrelate translation (never drops fast blurry pans to identity)
    if pc_shift is not None and pc_resp >= 0.08:
        dx, dy = pc_shift
        if (dx * dx + dy * dy) >= 0.0625:
            H_tr = np.eye(3, dtype=np.float64)
            H_tr[0, 2] = dx
            H_tr[1, 2] = dy
            return H_tr

    return eye


def _track_manual_mask_camera_motion(
    seg_frames_bhwc: torch.Tensor,
    manual_val_hw: torch.Tensor,
    manual_alpha_hw: torch.Tensor,
    ref_idx: int = 0,
    progress_cb=None,
):
    """Warps a manually painted RGBA mask (val_hw, alpha_hw) drawn on frame `ref_idx` across all frames
    of `seg_frames_bhwc` [F, H, W, C] by tracking camera pan/tilt/zoom/perspective bidirectionally.
    Uses CLAHE-enhanced grayscale + coarse-to-fine LK/RANSAC + premultiplied alpha warping so edges
    stay crisp and fast blurry pans remain locked.
    Returns (val_bhw, alpha_bhw, max_disp_px)."""
    f_count, orig_h, orig_w = int(seg_frames_bhwc.shape[0]), int(seg_frames_bhwc.shape[1]), int(seg_frames_bhwc.shape[2])
    ref_i = max(0, min(f_count - 1, int(ref_idx)))

    if f_count <= 1 or cv2 is None:
        return (
            manual_val_hw.unsqueeze(0).repeat(f_count, 1, 1).contiguous(),
            manual_alpha_hw.unsqueeze(0).repeat(f_count, 1, 1).contiguous(),
            0.0,
        )

    # Downscale frames to max side 480px grayscale + CLAHE for dark indoor scenes
    long_side = max(orig_w, orig_h)
    scale = min(1.0, 480.0 / float(max(1, long_side)))
    sw = max(64, int(round(orig_w * scale)))
    sh = max(64, int(round(orig_h * scale)))

    clahe = cv2.createCLAHE(clipLimit=2.5, tileGridSize=(8, 8))
    hann = cv2.createHanningWindow((sw, sh), cv2.CV_32F)

    def _emit_cb(stage_txt: str, frac: float):
        if callable(progress_cb):
            try:
                progress_cb(stage_txt, float(max(0.0, min(1.0, frac))))
            except Exception:
                pass

    grays = []
    frames_np = seg_frames_bhwc[:, :, :, :3].detach().cpu().numpy()
    prep_step = max(1, f_count // 6)
    for i in range(f_count):
        rgb_u8 = (frames_np[i] * 255.0).clip(0, 255).astype(np.uint8)
        g = cv2.cvtColor(rgb_u8, cv2.COLOR_RGB2GRAY)
        if sw != orig_w or sh != orig_h:
            g = cv2.resize(g, (sw, sh), interpolation=cv2.INTER_AREA)
        g = clahe.apply(g)
        grays.append(g)
        if (i + 1) % prep_step == 0 or i == f_count - 1:
            _emit_cb(f"Preparing frames ({i + 1}/{f_count})...", 0.20 * ((i + 1) / float(f_count)))
    del frames_np

    H_cum = [None] * f_count
    H_cum[ref_i] = np.eye(3, dtype=np.float64)

    total_motion_steps = max(1, f_count - 1)
    motion_done = 0
    motion_report_step = max(1, total_motion_steps // 16)

    # Forward propagation: ref_i -> f_count - 1
    for i in range(ref_i + 1, f_count):
        H_step = _estimate_frame_motion_h(grays[i - 1], grays[i], hann=hann)
        H_next = H_step @ H_cum[i - 1]
        if abs(float(H_next[2, 2])) > 1e-6:
            H_next = H_next / float(H_next[2, 2])
        if _is_valid_cum_homography(H_next, sw, sh):
            H_cum[i] = H_next
        else:
            H_cum[i] = H_cum[i - 1].copy()
        motion_done += 1
        if motion_done % motion_report_step == 0 or motion_done == total_motion_steps:
            _emit_cb(
                f"Camera tracking ({motion_done}/{total_motion_steps}f)...",
                0.20 + 0.55 * (motion_done / float(total_motion_steps)),
            )

    # Backward propagation: ref_i -> 0
    for i in range(ref_i - 1, -1, -1):
        H_step = _estimate_frame_motion_h(grays[i + 1], grays[i], hann=hann)
        H_prev = H_step @ H_cum[i + 1]
        if abs(float(H_prev[2, 2])) > 1e-6:
            H_prev = H_prev / float(H_prev[2, 2])
        if _is_valid_cum_homography(H_prev, sw, sh):
            H_cum[i] = H_prev
        else:
            H_cum[i] = H_cum[i + 1].copy()
        motion_done += 1
        if motion_done % motion_report_step == 0 or motion_done == total_motion_steps:
            _emit_cb(
                f"Camera tracking ({motion_done}/{total_motion_steps}f)...",
                0.20 + 0.55 * (motion_done / float(total_motion_steps)),
            )

    # Scale matrices from tracking resolution (sw, sh) back to full mask resolution (orig_w, orig_h)
    sx = float(sw) / float(max(1, orig_w))
    sy = float(sh) / float(max(1, orig_h))
    S = np.diag([sx, sy, 1.0])
    S_inv = np.diag([1.0 / sx, 1.0 / sy, 1.0])

    val_ref_np = manual_val_hw.detach().cpu().numpy().astype(np.float32)
    alpha_ref_np = manual_alpha_hw.detach().cpu().numpy().astype(np.float32)
    premul_ref_np = (val_ref_np * alpha_ref_np).astype(np.float32)

    out_val = np.zeros((f_count, orig_h, orig_w), dtype=np.float32)
    out_alpha = np.zeros((f_count, orig_h, orig_w), dtype=np.float32)

    center_pt = np.array([[[orig_w * 0.5, orig_h * 0.5]]], dtype=np.float32)
    max_disp_px = 0.0

    warp_report_step = max(1, f_count // 8)
    for i in range(f_count):
        if i == ref_i:
            out_val[i] = val_ref_np
            out_alpha[i] = alpha_ref_np
            if (i + 1) % warp_report_step == 0 or i == f_count - 1:
                _emit_cb(f"Warping mask ({i + 1}/{f_count}f)...", 0.75 + 0.25 * ((i + 1) / float(f_count)))
            continue
        H_full = S_inv @ H_cum[i] @ S
        if abs(float(H_full[2, 2])) > 1e-6:
            H_full = H_full / float(H_full[2, 2])
        try:
            moved_c = cv2.perspectiveTransform(center_pt, H_full.astype(np.float64))[0, 0]
            disp = float(math.hypot(float(moved_c[0]) - orig_w * 0.5, float(moved_c[1]) - orig_h * 0.5))
            if disp > max_disp_px:
                max_disp_px = disp
        except Exception:
            pass

        w_premul = cv2.warpPerspective(
            premul_ref_np,
            H_full,
            (orig_w, orig_h),
            flags=cv2.INTER_LINEAR,
            borderMode=cv2.BORDER_CONSTANT,
            borderValue=0.0,
        )
        w_alpha = cv2.warpPerspective(
            alpha_ref_np,
            H_full,
            (orig_w, orig_h),
            flags=cv2.INTER_LINEAR,
            borderMode=cv2.BORDER_CONSTANT,
            borderValue=0.0,
        )
        w_alpha_c = np.clip(w_alpha, 0.0, 1.0)
        w_val_c = np.where(w_alpha_c > 1e-4, np.clip(w_premul / np.maximum(w_alpha_c, 1e-4), 0.0, 1.0), 0.0)
        out_val[i] = w_val_c
        out_alpha[i] = w_alpha_c
        if (i + 1) % warp_report_step == 0 or i == f_count - 1:
            _emit_cb(f"Warping mask ({i + 1}/{f_count}f)...", 0.75 + 0.25 * ((i + 1) / float(f_count)))

    return (
        torch.from_numpy(out_val),
        torch.from_numpy(out_alpha),
        max_disp_px,
    )


def _clamp_h3_refine_shift(model, max_shift: float = _REFINE_MAX_SHIFT):
    """Automatically clamp high video sigma shift (e.g. 12.0 used for full generation)
    down to a refine-safe value on a cloned model so low-denoise / few-step refinement
    (such as Pass 2 Latent Upscale or low-denoise Pass 1) does not suffer from excessive
    initial noise or large final sigma jumps. Does not mutate the upstream workflow model."""
    ms = None
    try:
        if hasattr(model, "get_model_object"):
            ms = model.get_model_object("model_sampling")
    except Exception:
        ms = None
    if ms is None:
        ms = getattr(getattr(model, "model", None), "model_sampling", None)

    cur_shift = getattr(ms, "shift", None)
    if cur_shift is None:
        return model, None, None
    try:
        cur_shift_f = float(cur_shift)
    except Exception:
        return model, None, None

    if cur_shift_f <= float(max_shift) + 1e-6:
        return model, cur_shift_f, cur_shift_f

    cur_audio_shift = getattr(ms, "audio_shift", 3.0)
    try:
        cur_audio_shift_f = float(cur_audio_shift) if cur_audio_shift is not None else 3.0
    except Exception:
        cur_audio_shift_f = 3.0

    # Prefer ComfyUI's native MiniMaxH3SigmaShift node when available
    _, shift_cls = _find_node_class(["MiniMaxH3SigmaShift"])
    if shift_cls is not None:
        try:
            shifted = _call_comfy_node(
                shift_cls,
                model=model,
                shift_video=float(max_shift),
                shift_audio=cur_audio_shift_f,
            )[0]
            chk_ms = shifted.get_model_object("model_sampling") if hasattr(shifted, "get_model_object") else None
            chk_sh = getattr(chk_ms, "shift", None)
            if chk_sh is not None and float(chk_sh) <= float(max_shift) + 1e-4:
                return shifted, float(chk_sh), cur_shift_f
            print(f"{LOG_PREFIX} MiniMaxH3SigmaShift did not lower shift ({chk_sh}); patching model_sampling directly.")
        except Exception as exc:
            print(f"{LOG_PREFIX} MiniMaxH3SigmaShift fallback ({exc}); patching model_sampling directly.")

    # Direct safe fallback: clone model and patch a deep-copied model_sampling
    try:
        m = model.clone()
        ms_copy = copy.deepcopy(ms)
        if hasattr(ms_copy, "set_parameters"):
            try:
                sig = inspect.signature(ms_copy.set_parameters)
                kw = {"shift": float(max_shift)}
                if "audio_shift" in sig.parameters:
                    kw["audio_shift"] = cur_audio_shift_f
                ms_copy.set_parameters(**kw)
            except Exception:
                ms_copy.shift = float(max_shift)
        else:
            ms_copy.shift = float(max_shift)
        m.add_object_patch("model_sampling", ms_copy)
        return m, float(max_shift), cur_shift_f
    except Exception as exc:
        print(f"{LOG_PREFIX} Auto shift clamp skipped: {exc}")
        return model, cur_shift_f, cur_shift_f


def _strip_existing_context_wrappers(model):
    """Returns a cloned ModelPatcher with any upstream context_handler or h3_context_chain_ccw removed."""
    m = model.clone()
    try:
        if isinstance(getattr(m, "model_options", None), dict):
            m.model_options.pop("context_handler", None)
        wrappers_attr = getattr(m, "wrappers", None)
        if isinstance(wrappers_attr, dict):
            for wk in list(wrappers_attr.keys()):
                if str(wk).lower().endswith("outer_sample") or "outer_sample" in str(wk).lower():
                    wmap = wrappers_attr.get(wk)
                    if isinstance(wmap, dict):
                        wmap.pop("h3_context_chain_ccw", None)
    except Exception:
        pass
    return m


def _get_total_vram_gb() -> float:
    """Return total dedicated VRAM in GiB for the active CUDA device (0.0 if unavailable)."""
    try:
        if torch.cuda.is_available():
            dev = comfy.model_management.get_torch_device()
            props = torch.cuda.get_device_properties(dev)
            return float(props.total_memory) / float(1024 ** 3)
    except Exception:
        pass
    return 0.0


def _calc_pass2_safe_context_length(context_length: int, target_w: int, target_h: int) -> int:
    """Cap Pass 2 context_length on <=25GB GPUs (including 16GB and 24GB RTX 3090/4090)
    at high resolution (>=1.2MP) to prevent spilling into slow shared system GPU memory."""
    req_len = _snap_h3_frames(max(22, int(context_length)))
    vram_gb = _get_total_vram_gb()
    if vram_gb <= 0.0 or vram_gb > 25.0:
        return req_len
    mp = (float(target_w) * float(target_h)) / 1_000_000.0
    if vram_gb <= 18.0:
        if mp >= 1.80:
            cap = 73
        elif mp >= 1.20:
            cap = 90
        else:
            return req_len
    else:
        # 24GB class (e.g. RTX 3090 / 4090)
        if mp >= 1.80:
            cap = 90
        elif mp >= 1.20:
            cap = 107
        else:
            return req_len
    return min(req_len, cap)


def _calc_pass2_guard_overlap(ctx_len_frames: int, orig_ov_frames: int) -> int:
    """Compute a safe H3-grid overlap when Pass 2 VRAM guard shrinks window length.
    Caps overlap to ~1/3 of ctx_len (e.g. 73f->22f, 90f->22f, 107f->39f, 124f->39f)
    so stride stays >= 15-20 latents and prevents excessive window fragmentation."""
    aligned_len = _snap_h3_frames(max(22, int(ctx_len_frames)))
    k_len = max(1, (aligned_len - 5) // 17)
    max_ov_k = max(1, k_len // 3)
    if max_ov_k >= k_len:
        max_ov_k = max(0, k_len - 1)
    max_ov_frames = max_ov_k * 17 + 5
    return min(_snap_h3_frames(max(5, int(orig_ov_frames))), max_ov_frames)


def _unload_models_for_phase(phase_label: str):
    """Unload staged models (e.g. Qwen3-VL after conditioning, or DiT before FHD VAE decode)
    to prevent Dynamic VRAM staging from spilling into shared GPU memory / system RAM."""
    try:
        unload_fn = getattr(comfy.model_management, "unload_all_models", None)
        if callable(unload_fn):
            unload_fn()
            print(f"{LOG_PREFIX} Unloaded staged models at phase boundary ({phase_label}).")
    except Exception as e:
        print(f"{LOG_PREFIX} Model unload skipped ({phase_label}): {e}")
    gc.collect()
    try:
        comfy.model_management.soft_empty_cache()
    except Exception:
        pass


def _apply_native_context_windows(model, enabled: bool, context_length: int, context_overlap: int, fuse_method: str, freenoise: bool):
    """Applies MiniMax-H3 native Context Windows (17k+5 -> 5k+2 latent_t, STATIC_STANDARD) — NOT CCW."""
    if not enabled:
        return model
    try:
        from comfy import context_windows as cw
    except Exception as e:
        print(f"{LOG_PREFIX} Native comfy.context_windows unavailable, skipping: {e}")
        return model

    aligned_len = _snap_h3_frames(max(22, int(context_length)))
    aligned_ov = _snap_h3_frames(max(5, int(context_overlap)))
    ctx_len_lat = _h3_video_latent_t(aligned_len)
    ctx_ov_lat = min(_h3_video_latent_t(aligned_ov), max(2, ctx_len_lat - 5))

    m = _strip_existing_context_wrappers(model)
    try:
        schedule = cw.get_matching_context_schedule(cw.ContextSchedules.STATIC_STANDARD)
        fuse = cw.get_matching_fuse_method(fuse_method)
        handler_kwargs = {
            "context_schedule": schedule,
            "fuse_method": fuse,
            "context_length": ctx_len_lat,
            "context_overlap": ctx_ov_lat,
            "context_stride": 1,
            "closed_loop": False,
            "dim": 2,
            "freenoise": bool(freenoise),
        }
        optional_handler_kwargs = {
            "cond_retain_index_list": [],
            "split_conds_to_windows": False,
            "latent_retain_index_list": [],
            "causal_window_fix": False,
        }
        try:
            sig = inspect.signature(cw.IndexListContextHandler.__init__)
            has_varkw = any(p.kind == inspect.Parameter.VAR_KEYWORD for p in sig.parameters.values())
            for k, v in optional_handler_kwargs.items():
                if has_varkw or k in sig.parameters:
                    handler_kwargs[k] = v
        except Exception:
            pass

        m.model_options["context_handler"] = cw.IndexListContextHandler(**handler_kwargs)
        cw.create_prepare_sampling_wrapper(m)
        if bool(freenoise):
            cw.create_sampler_sample_wrapper(m)
        print(
            f"{LOG_PREFIX} Native Context Windows applied: "
            f"len={aligned_len}f ({ctx_len_lat} lat), ov={aligned_ov}f ({ctx_ov_lat} lat), "
            f"dim=2, fuse={fuse_method}, freenoise={bool(freenoise)}"
        )
        return m
    except Exception as e:
        print(f"{LOG_PREFIX} Native context window patch warning: {e}")
        return model


def _release_cloned_patcher(patcher, original_patcher):
    """Cleanly unload & remove temporary cloned ModelPatchers from ComfyUI's current_loaded_models
    and break circular references without stripping keys required by ModelPatcher.__del__."""
    if patcher is None or patcher is original_patcher:
        return
    unloaded = False
    try:
        loaded_list = getattr(comfy.model_management, "current_loaded_models", None)
        if isinstance(loaded_list, list):
            for i in range(len(loaded_list) - 1, -1, -1):
                lm = loaded_list[i]
                if getattr(lm, "model", None) is patcher:
                    try:
                        lm.model_unload()
                    except Exception:
                        pass
                    loaded_list.pop(i)
                    unloaded = True
    except Exception:
        pass
    try:
        opts = getattr(patcher, "model_options", None)
        if isinstance(opts, dict):
            opts.pop("context_handler", None)
            opts["transformer_options"] = {}
            for k in list(opts.keys()):
                if k != "transformer_options":
                    opts.pop(k, None)
    except Exception:
        pass
    try:
        wrappers_attr = getattr(patcher, "wrappers", None)
        if isinstance(wrappers_attr, dict):
            wrappers_attr.clear()
        callbacks_attr = getattr(patcher, "callbacks", None)
        if isinstance(callbacks_attr, dict):
            callbacks_attr.clear()
    except Exception:
        pass
    if unloaded:
        try:
            comfy.model_management.soft_empty_cache()
        except Exception:
            pass


# =========================================================================
# Optional CodecOPSD Bridge (refvideo_no_lora mode only — dynamic lookup)
# =========================================================================

def _is_interrupt_exc(exc: BaseException) -> bool:
    int_cls = getattr(comfy.model_management, "InterruptProcessingException", None)
    if isinstance(int_cls, type) and isinstance(exc, int_cls):
        return True
    return type(exc).__name__ == "InterruptProcessingException"


def _find_codecopsd_nodes():
    """Dynamically locate official ComfyUI-CodecOPSD Ref2VA nodes (ignoring Save & Image nodes)."""
    mappings = getattr(comfy_nodes, "NODE_CLASS_MAPPINGS", {}) or {}
    disp = getattr(comfy_nodes, "NODE_DISPLAY_NAME_MAPPINGS", {}) or {}
    cond_key = "CodecOPSDRef2VAEncode" if "CodecOPSDRef2VAEncode" in mappings else None
    lora_key = "CodecOPSDLoRA" if "CodecOPSDLoRA" in mappings else None
    if cond_key and lora_key:
        return cond_key, lora_key

    for k in mappings.keys():
        kl = str(k).lower()
        dl = str(disp.get(k, "")).lower()
        if "codecopsd" not in kl and "codecopsd" not in dl:
            continue
        if any(skip in kl or skip in dl for skip in ("save", "image")):
            continue
        if "lora" in kl or "lora" in dl:
            lora_key = lora_key or k
        elif any(tok in kl or tok in dl for tok in ("ref2va", "reference to video", "encode")):
            cond_key = cond_key or k
    return cond_key, lora_key


def _codecopsd_lora_sort_key(name: str):
    """Prioritize CodecOPSD Ref2VA LoRAs (newest version such as v1.5 first)."""
    sl = str(name or "").lower()
    is_opsd = "codecopsd" in sl
    is_img = "image" in sl and "ref2va" not in sl and "video" not in sl
    is_ref2va = is_opsd and not is_img
    m = re.search(r"v(\d+)(?:\.(\d+))?", sl)
    ver_rank = (-int(m.group(1)), -int(m.group(2) or 0)) if m else (0, 0)
    tier = 0 if is_ref2va else (1 if is_opsd else 2)
    return (tier, ver_rank, sl)


def _get_available_codecopsd_loras():
    try:
        loras = list(folder_paths.get_filename_list("loras") or [])
        loras.sort(key=_codecopsd_lora_sort_key)
        return loras
    except Exception:
        return []


def _extract_node_input_schema(cls):
    """Read input names, defaults, V3 Autogrow prefixes, and combo options from define_schema() / INPUT_TYPES()."""
    defaults = {}
    all_keys = set()
    autogrow_prefixes = {}
    combo_options = {}
    if cls is None:
        return all_keys, defaults, autogrow_prefixes, combo_options
    try:
        if hasattr(cls, "define_schema") and callable(cls.define_schema):
            schema = cls.define_schema()
            for inp in (getattr(schema, "inputs", None) or []):
                k = getattr(inp, "id", None) or getattr(inp, "name", None)
                if not k:
                    continue
                all_keys.add(k)
                if hasattr(inp, "default") and getattr(inp, "default") is not None:
                    defaults[k] = getattr(inp, "default")
                opts = getattr(inp, "options", None)
                if isinstance(opts, (list, tuple)) and len(opts) > 0:
                    combo_options[k] = list(opts)
                tpl = getattr(inp, "template", None)
                if tpl is not None:
                    pref = getattr(tpl, "prefix", None)
                    if isinstance(pref, str) and pref:
                        autogrow_prefixes[k] = pref
    except Exception:
        pass
    try:
        if hasattr(cls, "INPUT_TYPES") and callable(cls.INPUT_TYPES):
            spec = cls.INPUT_TYPES()
            if isinstance(spec, dict):
                for section in ("required", "optional"):
                    sec = spec.get(section)
                    if not isinstance(sec, dict):
                        continue
                    for k, v in sec.items():
                        all_keys.add(k)
                        if isinstance(v, (list, tuple)) and len(v) >= 1:
                            if len(v) >= 2 and isinstance(v[1], dict) and "default" in v[1]:
                                defaults[k] = v[1]["default"]
                            if isinstance(v[0], (list, tuple)) and len(v[0]) > 0:
                                combo_options[k] = list(v[0])
                                if k not in defaults:
                                    defaults[k] = v[0][0]
    except Exception:
        pass
    return all_keys, defaults, autogrow_prefixes, combo_options


def _invoke_node_flex(node_name: str, candidate_kwargs: dict):
    """Invoke a third-party ComfyUI node flexibly by matching its V3 schema / INPUT_TYPES / signature."""
    cls = comfy_nodes.NODE_CLASS_MAPPINGS.get(node_name)
    if cls is None:
        raise RuntimeError(f"ComfyUI node '{node_name}' is not registered.")
    all_keys, defaults, _, _ = _extract_node_input_schema(cls)

    if hasattr(cls, "execute") and callable(getattr(cls, "execute")):
        fn = cls.execute
    else:
        inst = cls()
        fn = getattr(inst, getattr(cls, "FUNCTION", "execute"))

    sig_params = set()
    accepts_varkw = False
    try:
        sig = inspect.signature(fn)
        for pname, p in sig.parameters.items():
            if p.kind == inspect.Parameter.VAR_KEYWORD:
                accepts_varkw = True
            elif pname not in ("cls", "self"):
                sig_params.add(pname)
    except Exception:
        pass

    known_keys = all_keys | sig_params
    call_kw = {}
    for k, dv in defaults.items():
        if accepts_varkw or not sig_params or k in sig_params:
            call_kw[k] = dv
    for k, v in candidate_kwargs.items():
        if v is None:
            continue
        if (k in sig_params) or (k in all_keys and (accepts_varkw or not sig_params)):
            call_kw[k] = v
        elif not known_keys and accepts_varkw:
            call_kw[k] = v

    return _unwrap_node_output(fn(**call_kw))


def _apply_codecopsd_lora_patch(model, lora_name: str):
    """Apply official CodecOPSD LoRA node to a Pass 1 model (refvideo_no_lora mode only)."""
    _, lora_key = _find_codecopsd_nodes()
    if not lora_key:
        raise RuntimeError("Official ComfyUI-CodecOPSD LoRA node is not installed.")
    lora_sel = str(lora_name or "").strip()
    if not lora_sel or lora_sel.lower() == "none":
        loras = _get_available_codecopsd_loras()
        opsd = [x for x in loras if _codecopsd_lora_sort_key(x)[0] == 0]
        if not opsd:
            opsd = [x for x in loras if "codecopsd" in str(x).lower()]
        if opsd:
            lora_sel = opsd[0]
        else:
            raise ValueError("No CodecOPSD LoRA selected or found in models/loras.")

    cands = {
        "model": model,
        "lora_name": lora_sel,
        "lora": lora_sel,
        "lora_path": lora_sel,
        "strength": 1.0,
        "strength_model": 1.0,
        "sage_attention": False,
        "lora_scope": "auto",
    }
    res = _invoke_node_flex(lora_key, cands)
    patched = res[0] if isinstance(res, (list, tuple)) and len(res) > 0 else res
    print(f"{LOG_PREFIX} Applied optional CodecOPSD LoRA '{lora_sel}' (lora_scope=auto) for refvideo_no_lora Pass 1.")
    return patched


def _encode_refvideo_with_codecopsd(
    cond_key: str,
    clip,
    vae_video,
    vae_audio,
    prompt: str,
    width: int,
    height: int,
    frame_count: int,
    draft_video: torch.Tensor,
    ref_images: list,
):
    """Invoke official MiniMax H3 Reference to Video with CodecOPSD node for refvideo_no_lora.
    Supports both ComfyUI V3 io.Autogrow dicts and V1 flat inputs."""
    cls = comfy_nodes.NODE_CLASS_MAPPINGS.get(cond_key)
    all_keys, _, ag_prefixes, combo_options = _extract_node_input_schema(cls)
    fn = getattr(cls, "execute", None) if (cls is not None and callable(getattr(cls, "execute", None))) else None
    sig_names = set()
    if fn is not None:
        try:
            sig_names = set(inspect.signature(fn).parameters.keys())
        except Exception:
            sig_names = set()
    known = all_keys | sig_names

    uses_autogrow_dicts = any(k in known for k in ("ref_images", "ref_videos", "ref_video_audios", "ref_audios"))

    cands = {
        "clip": clip,
        "vae": vae_video,
        "vae_video": vae_video,
        "video_vae": vae_video,
        "audio_vae": vae_audio,
        "vae_audio": vae_audio,
        "prompt": str(prompt or ""),
        "text": str(prompt or ""),
        "width": int(width),
        "height": int(height),
        "length": int(frame_count),
        "frame_count": int(frame_count),
        "num_frames": int(frame_count),
        "ref_image_size": "match",
    }

    pic_opts = combo_options.get("picture_size") or []
    if pic_opts:
        official_opt = next((o for o in pic_opts if "official" in str(o).lower()), None)
        cands["picture_size"] = official_opt if official_opt is not None else pic_opts[0]

    valid_imgs = _normalize_ref_images_arg(ref_images)
    if uses_autogrow_dicts:
        img_pref = ag_prefixes.get("ref_images", "ref_image_")
        vid_pref = ag_prefixes.get("ref_videos", "ref_video_")
        vaud_pref = ag_prefixes.get("ref_video_audios", "ref_video_audio_")
        aud_pref = ag_prefixes.get("ref_audios", "ref_audio_")
        cands["ref_images"] = {f"{img_pref}{i}": img for i, img in enumerate(valid_imgs)}
        cands["ref_videos"] = {f"{vid_pref}0": draft_video}
        cands["ref_video_audios"] = {}
        cands["ref_audios"] = {}
    else:
        zero_based = any(k in known for k in ("ref_image_0", "ref_video_0", "ref_audio_0"))
        offset = 0 if zero_based else 1
        cands[f"ref_video_{offset}"] = draft_video
        for i, img in enumerate(valid_imgs):
            cands[f"ref_image_{i + offset}"] = img

    res = _invoke_node_flex(cond_key, cands)
    pos_out = None
    neg_out = None
    av_lat_out = None
    if isinstance(res, (list, tuple)):
        if len(res) >= 3:
            pos_out, neg_out, av_lat_out = res[0], res[1], res[2]
        elif len(res) == 2:
            pos_out = res[0]
            if _is_nested_av_latent(res[1]):
                av_lat_out = res[1]
            else:
                neg_out = res[1]
        elif len(res) == 1:
            pos_out = res[0]
    else:
        pos_out = res

    has_refs = isinstance(pos_out, (list, tuple)) and any(
        isinstance(item, (list, tuple))
        and len(item) >= 2
        and isinstance(item[1], dict)
        and bool(item[1].get("minimax_refs"))
        for item in pos_out
    )
    if not has_refs:
        print(
            f"{LOG_PREFIX} Warning: CodecOPSD conditioning returned no 'minimax_refs' "
            f"(images={len(valid_imgs)}, videos=1, autogrow={uses_autogrow_dicts})."
        )
    else:
        print(
            f"{LOG_PREFIX} CodecOPSD encoded refs OK (images={len(valid_imgs)}, videos=1, autogrow={uses_autogrow_dicts})."
        )
    return pos_out, neg_out, av_lat_out


def _run_deflicker(images: torch.Tensor, optical_flow_model, strength: float, direction: str = "bidirectional", threshold: float = 0.1) -> torch.Tensor:
    if strength <= 0.001 or images.shape[0] < 3 or optical_flow_model is None:
        return images
    _, df_cls = _find_node_class(["VideoDeflicker", "MiniMaxH3Deflicker", "OpticalFlowDeflicker"])
    if df_cls is not None:
        try:
            res = _call_comfy_node(
                df_cls,
                images=images,
                image=images,
                optical_flow=optical_flow_model,
                optical_flow_model=optical_flow_model,
                flow_model=optical_flow_model,
                strength=float(strength),
                blending_strength=float(strength),
                direction=str(direction),
                threshold=float(threshold),
            )
            out_df = res[0]
            if isinstance(out_df, torch.Tensor):
                return out_df.detach().cpu().float().clamp(0.0, 1.0)
            return out_df
        except Exception as e:
            print(f"{LOG_PREFIX} VideoDeflicker skipped: {e}")
    return images


def _encode_prompt(clip, text: str):
    tokens = clip.tokenize(text or "")
    return clip.encode_from_tokens_scheduled(tokens)


def _is_nested_av_latent(latent) -> bool:
    if not isinstance(latent, dict):
        return False
    samples = latent.get("samples")
    if samples is None:
        return False
    return isinstance(samples, comfy.nested_tensor.NestedTensor) or bool(getattr(samples, "is_nested", False))


def _create_empty_h3_av_latent(width: int, height: int, length: int, batch_size: int = 1):
    """Creates a valid MiniMax-H3 NestedTensor AV latent."""
    _, empty_cls = _find_node_class(["EmptyMiniMaxH3LatentAV"])
    if empty_cls is not None:
        try:
            res = _call_comfy_node(
                empty_cls,
                width=int(width),
                height=int(height),
                length=int(length),
                batch_size=int(batch_size),
            )
            if res and _is_nested_av_latent(res[0]):
                return res[0]
        except Exception as e:
            print(f"{LOG_PREFIX} EmptyMiniMaxH3LatentAV call warning: {e}")

    try:
        from comfy_extras.nodes_minimax_h3 import _empty_av_latent
        av_lat, _ = _empty_av_latent(int(width), int(height), int(length), int(batch_size))
        if _is_nested_av_latent(av_lat):
            return av_lat
    except Exception as e:
        print(f"{LOG_PREFIX} _empty_av_latent fallback warning: {e}")

    # Manual MiniMax-H3 NestedTensor fallback
    aligned_f = _snap_h3_frames(int(length))
    latent_t = _h3_video_latent_t(aligned_f)
    audio_t = max(1, int(round((aligned_f / 24.0) * 40.0)))
    dev = comfy.model_management.intermediate_device()
    video = torch.zeros([int(batch_size), 24, latent_t, int(height) // 16, int(width) // 16], device=dev)
    audio = torch.zeros([int(batch_size), 32, 2, audio_t], device=dev)
    return {"samples": comfy.nested_tensor.NestedTensor((video, audio))}


def _build_h3_latent_binary_mask(sam_mask_bhw: torch.Tensor, tgt_t: int, lh: int, lw: int, threshold: float = 0.25) -> torch.Tensor:
    """Downsamples pixel-space mask [F, H, W] to H3 video latent grid [1, 1, tgt_t, lh, lw]
    using 3D max pooling + hard binary 0/1 thresholding.
    Prevents trilinear downsampling from turning narrow/moving masks into fractional (0.2~0.8) values
    that cause KSamplerX0Inpaint to repeatedly mix original latent into the regenerating region."""
    m = sam_mask_bhw.detach().float().clamp(0.0, 1.0).unsqueeze(0).unsqueeze(0)  # [1, 1, F, H, W]
    if m.shape[2] >= tgt_t and m.shape[3] >= lh and m.shape[4] >= lw:
        m_lat = F.adaptive_max_pool3d(m, output_size=(tgt_t, lh, lw))
    else:
        m_lat = F.interpolate(m, size=(tgt_t, lh, lw), mode="nearest-exact")
    return (m_lat >= float(threshold)).float()


def _apply_h3_av_noise_mask(av_latent, sam_mask_bhw: torch.Tensor):
    """Applies a hard binary spatial-temporal mask [F, H, W] to the video stream of an H3 AV NestedTensor latent."""
    if sam_mask_bhw is None or not isinstance(av_latent, dict):
        return av_latent
    if not _is_nested_av_latent(av_latent):
        out = dict(av_latent)
        out["noise_mask"] = sam_mask_bhw
        return out

    members = list(av_latent["samples"].unbind())
    video_tmpl = members[0]  # [B, C, T, LH, LW]
    b, c, tgt_t, lh, lw = video_tmpl.shape

    m_bin = _build_h3_latent_binary_mask(sam_mask_bhw, tgt_t, lh, lw, threshold=0.25)
    vmask = m_bin.to(device=video_tmpl.device, dtype=video_tmpl.dtype).expand(b, c, tgt_t, lh, lw).contiguous()

    mask_members = [vmask]
    for extra in members[1:]:
        mask_members.append(torch.zeros_like(extra))

    out = dict(av_latent)
    out["noise_mask"] = comfy.nested_tensor.NestedTensor(tuple(mask_members))
    return out


def _encode_video_to_h3_latent(vae_video, video_bhwc: torch.Tensor, target_shape) -> torch.Tensor:
    """Encodes video_bhwc [F, H, W, C] with H3 Video VAE and aligns temporal/spatial dimensions
    to target_shape (B, C, T, LH, LW) using edge-frame repetition instead of zero padding."""
    _, _, tgt_t, tgt_h, tgt_w = target_shape
    encoded = vae_video.encode(video_bhwc[:, :, :, :3])
    if encoded.ndim == 4:
        encoded = encoded.unsqueeze(0).movedim(1, 2)
    if encoded.shape[-3] > tgt_t:
        encoded = encoded[..., :tgt_t, :, :]
    elif encoded.shape[-3] < tgt_t:
        pad_t = encoded[..., -1:, :, :].repeat(1, 1, tgt_t - encoded.shape[-3], 1, 1)
        encoded = torch.cat([encoded, pad_t], dim=-3)
    if encoded.shape[-2] != tgt_h or encoded.shape[-1] != tgt_w:
        b, c, t, eh, ew = encoded.shape
        x = encoded.permute(0, 2, 1, 3, 4).reshape(b * t, c, eh, ew)
        x = F.interpolate(x, size=(tgt_h, tgt_w), mode="bilinear", align_corners=False)
        encoded = x.reshape(b, t, c, tgt_h, tgt_w).permute(0, 2, 1, 3, 4).contiguous()
    return encoded


def _inject_video_into_av_latent(av_latent, vae_video, video_bhwc: torch.Tensor, keep_inside_mask_bhw: torch.Tensor = None):
    """Encodes source video_bhwc [F, H, W, C] into the video stream of an H3 AV NestedTensor latent
    so denoise < 1.0 and latent_mask preserve real source video structure instead of zeros.
    When keep_inside_mask_bhw is provided, only the unmasked (outside) region is replaced with
    the clean encoded source latent while preserving the existing latent inside the mask."""
    if vae_video is None or video_bhwc is None or not _is_nested_av_latent(av_latent):
        return av_latent
    try:
        members = list(av_latent["samples"].unbind())
        video_tmpl = members[0]
        encoded = _encode_video_to_h3_latent(vae_video, video_bhwc, video_tmpl.shape).to(
            device=video_tmpl.device, dtype=video_tmpl.dtype
        )
        if keep_inside_mask_bhw is not None:
            _, _, tgt_t, lh, lw = video_tmpl.shape
            m_bin = _build_h3_latent_binary_mask(keep_inside_mask_bhw, tgt_t, lh, lw, threshold=0.25).to(
                device=video_tmpl.device, dtype=video_tmpl.dtype
            )
            members[0] = (video_tmpl * m_bin + encoded * (1.0 - m_bin)).contiguous()
        else:
            members[0] = encoded
        out = dict(av_latent)
        out["samples"] = comfy.nested_tensor.NestedTensor(tuple(members))
        return out
    except Exception as e:
        print(f"{LOG_PREFIX} Source video latent injection warning: {e}")
        return av_latent


def _compute_h3_window_schedule(total_frames: int, context_length: int, context_overlap: int):
    """Computes exact MiniMax-H3 17k+5 (pixel) / 5k+2 (latent) aligned sliding windows.
    Returns (padded_total_frames, total_lat_t, aligned_len, win_lat_t, windows)
    where each window is (f0, f1, l0, l1)."""
    aligned_len = _snap_h3_frames(max(22, int(context_length)))
    k_w = max(1, (aligned_len - 5) // 17)
    aligned_len = 17 * k_w + 5
    win_lat_t = 5 * k_w + 2

    aligned_ov = _snap_h3_frames(max(5, int(context_overlap)))
    k_ov = min(max(0, (aligned_ov - 5) // 17), max(0, k_w - 1))
    step_k = max(1, k_w - k_ov)

    padded_total = _snap_h3_frames(max(aligned_len, int(total_frames)))
    total_k = max(k_w, (padded_total - 5) // 17)
    padded_total = 17 * total_k + 5
    total_lat_t = 5 * total_k + 2

    starts_k = []
    cur = 0
    while cur + k_w < total_k:
        starts_k.append(cur)
        cur += step_k
    last_start = max(0, total_k - k_w)
    if not starts_k or starts_k[-1] != last_start:
        starts_k.append(last_start)

    windows = []
    for sk in starts_k:
        f0 = 17 * sk
        f1 = f0 + aligned_len
        l0 = 5 * sk
        l1 = l0 + win_lat_t
        windows.append((f0, f1, l0, l1))

    return padded_total, total_lat_t, aligned_len, win_lat_t, windows


def _make_window_weights(length: int, left_ov: int, right_ov: int, fuse_method: str = "pyramid") -> torch.Tensor:
    """Generates 1D fusion weights in (0, 1] for seamless overlap blending."""
    length = max(1, int(length))
    w = torch.ones(length, dtype=torch.float32)
    if fuse_method == "flat" or length <= 1:
        return w

    def _ramp(n: int, ascending: bool) -> torch.Tensor:
        t = torch.linspace(0.0, 1.0, n + 2, dtype=torch.float32)[1:-1]
        if fuse_method == "pyramid":
            r = 0.5 - 0.5 * torch.cos(math.pi * t)
        else:
            r = t
        return r if ascending else r.flip(0)

    lo = max(0, min(int(left_ov), length))
    ro = max(0, min(int(right_ov), length))
    if lo > 0:
        w[:lo] = torch.minimum(w[:lo], _ramp(lo, ascending=True))
    if ro > 0:
        w[length - ro :] = torch.minimum(w[length - ro :], _ramp(ro, ascending=False))
    return w.clamp(min=1e-3)


def _build_h3_conditioning_and_latent(
    edit_mode: str,
    clip,
    prompt_text: str,
    positive_base,
    negative_base,
    vae_video,
    vae_audio,
    draft_video: torch.Tensor,
    fps: float,
    ref_images=None,
    sam_mask_draft=None,
    mask_apply_mode: str = "post_composite",
    codecopsd_cond_key: str = None,
):
    """
    Constructs MiniMax-H3 V3 conditioning & AV NestedTensor latent for Pass 1.
    Always returns a valid MiniMax H3 AV latent so MiniMaxH3AddGuide and H3 DiT never fail.
    """
    num_frames, h, w, _ = draft_video.shape
    pos = None
    neg = negative_base
    av_latent = None
    ref_list = _normalize_ref_images_arg(ref_images)

    if edit_mode in ("addguide_edit", "addguide_vfx_edit"):
        # 1. Build base conditioning & AV latent via V3 MiniMaxH3ReferenceToVideo
        _, r2v_cls = _find_node_class(["MiniMaxH3ReferenceToVideo"])
        if r2v_cls is not None:
            param_names = _get_callable_param_names(r2v_cls)
            r2v_kwargs = {
                "clip": clip,
                "prompt": str(prompt_text or ""),
                "vae": vae_video,
                "vae_video": vae_video,
                "audio_vae": vae_audio,
                "vae_audio": vae_audio,
                "width": int(w),
                "height": int(h),
                "length": int(num_frames),
                "batch_size": 1,
                "ref_image_size": "match",
            }
            _inject_ref_images_into_r2v_kwargs(r2v_kwargs, param_names, ref_list)
            try:
                res = _call_comfy_node(r2v_cls, **r2v_kwargs)
                if len(res) >= 3:
                    pos, neg, av_latent = res[0], res[1], res[2]
                elif len(res) == 2:
                    pos, av_latent = res[0], res[1]
                elif len(res) == 1:
                    pos = res[0]
            except Exception as e:
                print(f"{LOG_PREFIX} MiniMaxH3ReferenceToVideo init warning: {e}")

        if pos is None:
            pos = positive_base
        if not _is_nested_av_latent(av_latent):
            av_latent = _create_empty_h3_av_latent(w, h, num_frames, batch_size=1)

        # 2. Inject source video into V3 MiniMaxH3AddGuide at frame_idx=0
        _, addguide_cls = _find_node_class(["MiniMaxH3AddGuide"])
        if addguide_cls is None:
            raise RuntimeError("MiniMaxH3AddGuide node not found in ComfyUI.")

        ag_res = _call_comfy_node(
            addguide_cls,
            positive=pos,
            latent=av_latent,
            vae=vae_video,
            audio_vae=vae_audio,
            image=draft_video,
            frame_idx=0,
            strength=1.0,
        )
        if len(ag_res) >= 3:
            pos, neg, av_latent = ag_res[0], ag_res[1], ag_res[2]
        elif len(ag_res) == 2:
            pos = ag_res[0]
            if _is_nested_av_latent(ag_res[1]):
                av_latent = ag_res[1]
            else:
                neg = ag_res[1]
        elif len(ag_res) == 1:
            pos = ag_res[0]

    elif edit_mode == "refvideo_no_lora":
        used_opsd_cond = False
        if codecopsd_cond_key:
            pos_o, neg_o, av_o = _encode_refvideo_with_codecopsd(
                cond_key=codecopsd_cond_key,
                clip=clip,
                vae_video=vae_video,
                vae_audio=vae_audio,
                prompt=str(prompt_text or ""),
                width=int(w),
                height=int(h),
                frame_count=int(num_frames),
                draft_video=draft_video,
                ref_images=ref_list,
            )
            if pos_o is not None:
                pos = pos_o
                if neg_o is not None:
                    neg = neg_o
                if _is_nested_av_latent(av_o):
                    av_latent = av_o
                used_opsd_cond = True

        if not used_opsd_cond:
            _, r2v_cls = _find_node_class(["MiniMaxH3ReferenceToVideo"])
            if r2v_cls is None:
                raise RuntimeError("MiniMaxH3ReferenceToVideo node not found for refvideo_no_lora mode.")
            param_names = _get_callable_param_names(r2v_cls)
            r2v_kwargs = {
                "clip": clip,
                "prompt": str(prompt_text or ""),
                "vae": vae_video,
                "vae_video": vae_video,
                "audio_vae": vae_audio,
                "vae_audio": vae_audio,
                "width": int(w),
                "height": int(h),
                "length": int(num_frames),
                "batch_size": 1,
                "ref_image_size": "match",
            }
            if not param_names or "ref_videos" in param_names:
                r2v_kwargs["ref_videos"] = {"ref_video_0": draft_video}
            else:
                r2v_kwargs["ref_video_0"] = draft_video
            _inject_ref_images_into_r2v_kwargs(r2v_kwargs, param_names, ref_list)

            res = _call_comfy_node(r2v_cls, **r2v_kwargs)
            if len(res) >= 3:
                pos, neg, av_latent = res[0], res[1], res[2]
            elif len(res) == 2:
                pos, av_latent = res[0], res[1]
            else:
                pos = res[0]
        if not _is_nested_av_latent(av_latent):
            av_latent = _create_empty_h3_av_latent(w, h, num_frames, batch_size=1)
        # Inject encoded source video into video latent stream (MiniMaxH3ReferenceToVideo returns zero latent)
        av_latent = _inject_video_into_av_latent(av_latent, vae_video, draft_video)

    else:
        # latent_inpaint (No LoRA): always build native H3 conditioning via MiniMaxH3ReferenceToVideo
        # (even with 0 ref images; raw CLIPTextEncode lacks H3 conditioning formatting/metadata and causes mosaic artifacts)
        _, r2v_cls = _find_node_class(["MiniMaxH3ReferenceToVideo"])
        if r2v_cls is not None:
            param_names = _get_callable_param_names(r2v_cls)
            r2v_kwargs = {
                "clip": clip,
                "prompt": str(prompt_text or ""),
                "vae": vae_video,
                "vae_video": vae_video,
                "audio_vae": vae_audio,
                "vae_audio": vae_audio,
                "width": int(w),
                "height": int(h),
                "length": int(num_frames),
                "batch_size": 1,
                "ref_image_size": "match",
            }
            _inject_ref_images_into_r2v_kwargs(r2v_kwargs, param_names, ref_list)
            try:
                res = _call_comfy_node(r2v_cls, **r2v_kwargs)
                if len(res) >= 3:
                    pos, neg, av_latent = res[0], res[1], res[2]
                elif len(res) == 2:
                    pos, av_latent = res[0], res[1]
                elif len(res) >= 1:
                    pos = res[0]
            except Exception as e:
                print(f"{LOG_PREFIX} latent_inpaint MiniMaxH3ReferenceToVideo warning: {e}")
        if pos is None:
            pos = positive_base
        if not _is_nested_av_latent(av_latent):
            av_latent = _create_empty_h3_av_latent(w, h, num_frames, batch_size=1)
        av_latent = _inject_video_into_av_latent(av_latent, vae_video, draft_video)

    # Apply latent noise mask when requested
    if sam_mask_draft is not None and (mask_apply_mode in ("latent_mask", "both") or edit_mode == "latent_inpaint"):
        av_latent = _apply_h3_av_noise_mask(av_latent, sam_mask_draft)

    return pos, neg, av_latent


def _build_h3_pass2_conditioning(
    clip,
    prompt_text: str,
    positive_fallback,
    negative_fallback,
    vae_video,
    vae_audio,
    target_w: int,
    target_h: int,
    target_len: int,
    p1_ref_video=None,
    ref_images=None,
):
    """Constructs Pass 2 (Latent Upscale / Refine) conditioning via V3 MiniMaxH3ReferenceToVideo
    so minimax_refs (ref_video_0 from Pass 1 + built-in ref_image_0..3) are preserved during Pass 2.
    Matches ComfyUI-H3-Context-Chain / Bridge / native MiniMax-H3 R2V Sampler Pass 2 behavior."""
    _, r2v_cls = _find_node_class(["MiniMaxH3ReferenceToVideo"])
    pos = None
    neg = negative_fallback
    used_refs = []
    ref_list = _normalize_ref_images_arg(ref_images)

    if r2v_cls is not None:
        param_names = _get_callable_param_names(r2v_cls)
        r2v_kwargs = {
            "clip": clip,
            "prompt": str(prompt_text or ""),
            "vae": vae_video,
            "vae_video": vae_video,
            "audio_vae": vae_audio,
            "vae_audio": vae_audio,
            "width": int(target_w),
            "height": int(target_h),
            "length": int(target_len),
            "batch_size": 1,
            "ref_image_size": "match",
        }
        if p1_ref_video is not None:
            if not param_names or "ref_videos" in param_names:
                r2v_kwargs["ref_videos"] = {"ref_video_0": p1_ref_video}
            else:
                r2v_kwargs["ref_video_0"] = p1_ref_video
            used_refs.append("ref_video_0(Pass1)")
        if ref_list:
            used_refs.extend(_inject_ref_images_into_r2v_kwargs(r2v_kwargs, param_names, ref_list))

        try:
            res = _call_comfy_node(r2v_cls, **r2v_kwargs)
            if len(res) >= 3:
                pos, neg = res[0], res[1]
            elif len(res) >= 1:
                pos = res[0]
        except Exception as e:
            print(f"{LOG_PREFIX} Pass 2 MiniMaxH3ReferenceToVideo warning (falling back to text cond): {e}")

    if pos is None:
        pos = positive_fallback if positive_fallback is not None else _encode_prompt(clip, prompt_text)
        used_refs = []
    if neg is None:
        neg = _encode_prompt(clip, "")

    return pos, neg, used_refs


def _strip_minimax_refs(cond_list):
    """Return a shallow copy of CONDITIONING with 'minimax_refs' removed for fast, low-VRAM Pass 2."""
    if not isinstance(cond_list, (list, tuple)):
        return cond_list
    out = []
    for item in cond_list:
        if isinstance(item, (list, tuple)) and len(item) >= 2 and isinstance(item[1], dict):
            new_d = {k: v for k, v in item[1].items() if k != "minimax_refs"}
            out.append([item[0], new_d])
        else:
            out.append(item)
    return out


def _move_cond_to_cpu(cond_list):
    """Detach and move conditioning tensors to CPU so cached Pass 2 cond never pins GPU VRAM."""
    if not isinstance(cond_list, (list, tuple)):
        return cond_list
    out = []
    for item in cond_list:
        if isinstance(item, (list, tuple)) and len(item) >= 2:
            t0 = item[0].detach().to("cpu") if isinstance(item[0], torch.Tensor) else item[0]
            d = item[1]
            if isinstance(d, dict):
                nd = {}
                for k, v in d.items():
                    nd[k] = v.detach().to("cpu") if isinstance(v, torch.Tensor) else v
                out.append([t0, nd])
            else:
                out.append([t0, d])
        else:
            out.append(item)
    return out


def _sample_latent(model, seed, steps, cfg, sampler_name, scheduler, positive, negative, latent, denoise=1.0):
    """Sample latent; uses BasicGuider + SamplerCustomAdvanced when cfg ~= 1.0 (faster, skips negative pass)."""
    if abs(float(cfg) - 1.0) <= 1e-4:
        try:
            _, noise_cls = _find_node_class(["RandomNoise"])
            _, guider_cls = _find_node_class(["BasicGuider"])
            _, samp_cls = _find_node_class(["KSamplerSelect"])
            _, sched_cls = _find_node_class(["BasicScheduler"])
            _, adv_cls = _find_node_class(["SamplerCustomAdvanced"])
            if all(c is not None for c in (noise_cls, guider_cls, samp_cls, sched_cls, adv_cls)):
                noise = _call_comfy_node(noise_cls, noise_seed=int(seed))[0]
                guider = _call_comfy_node(guider_cls, model=model, conditioning=positive)[0]
                sampler = _call_comfy_node(samp_cls, sampler_name=str(sampler_name))[0]
                sigmas = _call_comfy_node(
                    sched_cls,
                    model=model,
                    scheduler=str(scheduler),
                    steps=int(steps),
                    denoise=float(denoise),
                )[0]
                out = _call_comfy_node(
                    adv_cls,
                    noise=noise,
                    guider=guider,
                    sampler=sampler,
                    sigmas=sigmas,
                    latent_image=latent,
                )
                return out[0]
        except Exception as e:
            print(f"{LOG_PREFIX} BasicGuider fast path fallback to common_ksampler: {e}")

    res = comfy_nodes.common_ksampler(
        model,
        int(seed),
        int(steps),
        float(cfg),
        sampler_name,
        scheduler,
        positive,
        negative,
        latent,
        denoise=float(denoise),
    )
    return res[0]


def _sample_pass2_chained_ccw(
    model,
    seed: int,
    steps: int,
    cfg: float,
    sampler_name: str,
    scheduler: str,
    positive,
    negative,
    latent: dict,
    denoise: float,
    context_length: int,
    context_overlap: int,
    unique_id=None,
):
    """Sequential Chained Context Windows (chained-ccw) for Pass 2 Latent Upscale.
    Matches ComfyUI-H3-Context-Chain: processes 1 window at a time with CPU-offloaded assembly
    so 16GB/24GB GPUs stay inside dedicated VRAM without spilling to shared system memory."""
    raw_samples = latent["samples"]
    is_av = isinstance(raw_samples, comfy.nested_tensor.NestedTensor) or bool(getattr(raw_samples, "is_nested", False))
    if is_av:
        full_v, full_a = raw_samples.unbind()
    else:
        full_v, full_a = raw_samples, None

    if not isinstance(full_v, torch.Tensor) or full_v.ndim != 5:
        return _sample_latent(model, seed, steps, cfg, sampler_name, scheduler, positive, negative, latent, denoise)

    total_lat = int(full_v.shape[2])
    total_aud = int(full_a.shape[-1]) if isinstance(full_a, torch.Tensor) else 0
    k_blocks = max(0, (total_lat - 2) // 5)
    est_frames = k_blocks * 17 + 5

    aligned_len = _snap_h3_frames(max(22, int(context_length)))
    aligned_ov = min(_snap_h3_frames(max(5, int(context_overlap))), max(5, aligned_len - 17))
    ctx_len_lat = _h3_video_latent_t(aligned_len)
    ctx_ov_lat = max(0, min(_h3_video_latent_t(aligned_ov), ctx_len_lat - 5))

    if total_lat <= ctx_len_lat:
        return _sample_latent(model, seed, steps, cfg, sampler_name, scheduler, positive, negative, latent, denoise)

    delta = max(1, ctx_len_lat - ctx_ov_lat)
    windows = []
    for s_idx in range(0, total_lat, delta):
        e_idx = s_idx + ctx_len_lat
        if e_idx >= total_lat:
            final_s = max(0, s_idx - (e_idx - total_lat))
            windows.append((final_s, min(total_lat, final_s + ctx_len_lat)))
            break
        windows.append((s_idx, e_idx))

    num_windows = len(windows)
    print(
        f"{LOG_PREFIX} Pass 2 Chained CCW: {num_windows} windows "
        f"(total={est_frames}f/{total_lat}lat, win={aligned_len}f/{ctx_len_lat}lat, ov={aligned_ov}f/{ctx_ov_lat}lat)"
    )

    in_nm = latent.get("noise_mask")
    in_v_mask = None
    if in_nm is not None:
        if isinstance(in_nm, comfy.nested_tensor.NestedTensor) or bool(getattr(in_nm, "is_nested", False)):
            nm_mems = list(in_nm.unbind())
            in_v_mask = nm_mems[0] if len(nm_mems) >= 1 else None
        elif isinstance(in_nm, torch.Tensor):
            in_v_mask = in_nm

    out_v = full_v.detach().to("cpu", copy=True)
    out_a = full_a.detach().to("cpu", copy=True) if isinstance(full_a, torch.Tensor) else None
    dev = comfy.model_management.intermediate_device()

    prev_e_lat = 0
    for wi, (s_lat, e_lat) in enumerate(windows):
        comfy.model_management.throw_exception_if_processing_interrupted()
        _send_progress(unique_id, f"Pass 2 CCW W{wi + 1}/{num_windows}...", 0.70 + 0.10 * (wi / float(max(1, num_windows))))

        s_frame = (s_lat // 5) * 17
        e_frame = max(0, (e_lat - 2) // 5) * 17 + 5
        if is_av and total_aud > 0:
            s_aud = min(total_aud, max(0, int(round(s_frame * 40.0 / 24.0))))
            e_aud = total_aud if e_lat >= total_lat else min(total_aud, max(s_aud + 1, int(round(e_frame * 40.0 / 24.0))))
        else:
            s_aud, e_aud = 0, 0

        win_v = full_v[:, :, s_lat:e_lat].detach().to(dev, copy=True)
        win_a = full_a[:, :, :, s_aud:e_aud].detach().to(dev, copy=True) if (is_av and isinstance(full_a, torch.Tensor)) else None

        ov_lat = max(0, prev_e_lat - s_lat) if wi > 0 else 0
        if wi > 0 and ov_lat > 0:
            win_v[:, :, :ov_lat] = out_v[:, :, s_lat:prev_e_lat].to(device=dev, dtype=win_v.dtype)

        win_nm = None
        if (wi > 0 and ov_lat > 0) or (in_v_mask is not None):
            if isinstance(in_v_mask, torch.Tensor) and in_v_mask.ndim >= 3 and in_v_mask.shape[2] >= e_lat:
                v_m = in_v_mask[:, :, s_lat:e_lat].detach().to(device=dev, dtype=win_v.dtype, copy=True)
                if tuple(v_m.shape) != tuple(win_v.shape):
                    v_m = torch.broadcast_to(v_m, win_v.shape).contiguous().clone()
            else:
                v_m = torch.ones_like(win_v)
            if wi > 0 and ov_lat > 0:
                v_m[:, :, :ov_lat] = 0.0
            if is_av and win_a is not None:
                a_m = torch.zeros_like(win_a)
                win_nm = comfy.nested_tensor.NestedTensor((v_m, a_m))
            else:
                win_nm = v_m

        win_lat = {
            "samples": comfy.nested_tensor.NestedTensor((win_v, win_a)) if (is_av and win_a is not None) else win_v
        }
        if win_nm is not None:
            win_lat["noise_mask"] = win_nm

        res_lat = _sample_latent(
            model,
            seed=int(seed) + wi,
            steps=int(steps),
            cfg=float(cfg),
            sampler_name=sampler_name,
            scheduler=scheduler,
            positive=positive,
            negative=negative,
            latent=win_lat,
            denoise=float(denoise),
        )
        res_s = res_lat["samples"]
        res_v = res_s.unbind()[0] if (isinstance(res_s, comfy.nested_tensor.NestedTensor) or bool(getattr(res_s, "is_nested", False))) else res_s
        res_v_cpu = res_v.detach().to("cpu")

        if wi == 0:
            v_len = min(e_lat - s_lat, int(res_v_cpu.shape[2]))
            if v_len > 0:
                out_v[:, :, s_lat : s_lat + v_len] = res_v_cpu[:, :, :v_len]
        else:
            v_new = min(e_lat - prev_e_lat, max(0, int(res_v_cpu.shape[2]) - ov_lat))
            if v_new > 0:
                out_v[:, :, prev_e_lat : prev_e_lat + v_new] = res_v_cpu[:, :, ov_lat : ov_lat + v_new]

        prev_e_lat = e_lat
        del res_lat, res_s, res_v, res_v_cpu, win_lat, win_v, win_a, win_nm
        try:
            d_gpu = comfy.model_management.get_torch_device()
            if getattr(d_gpu, "type", "") == "cuda" and comfy.model_management.get_free_memory(d_gpu) < int(2.5 * (1024 ** 3)):
                comfy.model_management.soft_empty_cache()
        except Exception:
            pass

    out_samples = comfy.nested_tensor.NestedTensor((out_v, out_a)) if (is_av and out_a is not None) else out_v
    out_dict = dict(latent)
    out_dict["samples"] = out_samples
    out_dict.pop("noise_mask", None)
    return out_dict


def _sample_refvideo_windowed(
    model,
    clip,
    prompt_text: str,
    positive_base,
    negative_base,
    vae_video,
    vae_audio,
    draft_video: torch.Tensor,
    fps: float,
    ref_images,
    draft_mask,
    mask_apply_mode: str,
    context_length: int,
    context_overlap: int,
    context_fuse_method: str,
    seed: int,
    steps: int,
    cfg: float,
    sampler_name: str,
    scheduler: str,
    denoise: float,
    unique_id=None,
    codecopsd_cond_key: str = None,
    codecopsd_lora: str = "",
):
    """Window-aligned chunked RefVideo sampling for MiniMax-H3.
    Slices ref_video_0 per 17k+5 / 5k+2 window so each context window conditions ONLY on its own
    temporal slice instead of repeating frame 0, anchors continuity across overlap via MiniMaxH3AddGuide
    + previous overlap latent, and fuses overlapping latents smoothly."""
    orig_len, h, w, _ = draft_video.shape
    padded_total, total_lat_t, aligned_len, win_lat_t, windows = _compute_h3_window_schedule(
        orig_len, context_length, context_overlap
    )

    work_video = draft_video
    work_mask = draft_mask
    if padded_total > orig_len:
        vpad = work_video[-1:].repeat(padded_total - orig_len, 1, 1, 1)
        work_video = torch.cat([work_video, vpad], dim=0)
        if work_mask is not None:
            mpad = work_mask[-1:].repeat(padded_total - orig_len, 1, 1)
            work_mask = torch.cat([work_mask, mpad], dim=0)

    num_windows = len(windows)
    stitch_blend_label = {
        "pyramid": "cosine-fade",
        "overlap-linear": "linear-fade",
        "flat": "flat-avg",
    }.get(str(context_fuse_method), str(context_fuse_method))
    print(
        f"{LOG_PREFIX} RefVideo Chunk Stitch: {num_windows} windows "
        f"(total={padded_total}f/{total_lat_t}lat, win={aligned_len}f/{win_lat_t}lat, "
        f"blend={stitch_blend_label})"
    )

    acc_v = None
    acc_vw = None
    orig_v_dtype = torch.float32

    acc_a = None
    acc_aw = None
    orig_a_dtype = torch.float32
    total_audio_t = max(1, int(round((padded_total / 24.0) * 40.0)))

    prev_decoded_frames = None
    prev_f0 = 0
    prev_f1 = 0
    _, addguide_cls = _find_node_class(["MiniMaxH3AddGuide"])

    eff_opsd_key = codecopsd_cond_key
    opsd_model = None
    active_model = model

    try:
      for w_idx, (f0, f1, l0, l1) in enumerate(windows):
        prog = 0.28 + 0.34 * (float(w_idx) / float(max(1, num_windows)))
        _send_progress(unique_id, f"Sampling RefVideo win {w_idx + 1}/{num_windows} ({w}x{h})...", prog)

        win_video = work_video[f0:f1]
        win_mask = work_mask[f0:f1] if work_mask is not None else None

        win_opsd_ok = False
        if eff_opsd_key:
            try:
                win_pos, win_neg, win_latent = _build_h3_conditioning_and_latent(
                    edit_mode="refvideo_no_lora",
                    clip=clip,
                    prompt_text=prompt_text,
                    positive_base=positive_base,
                    negative_base=negative_base,
                    vae_video=vae_video,
                    vae_audio=vae_audio,
                    draft_video=win_video,
                    fps=fps,
                    ref_images=ref_images,
                    sam_mask_draft=None,
                    mask_apply_mode="off",
                    codecopsd_cond_key=eff_opsd_key,
                )
                win_opsd_ok = True
                if opsd_model is None:
                    opsd_model = _apply_codecopsd_lora_patch(model, codecopsd_lora)
                    active_model = opsd_model
            except Exception as e:
                if _is_interrupt_exc(e):
                    raise
                print(f"{LOG_PREFIX} CodecOPSD failed in RefVideo window {w_idx + 1} ({e}); falling back to standard RefVideo.")
                eff_opsd_key = None
                if opsd_model is not None:
                    _release_cloned_patcher(opsd_model, model)
                    opsd_model = None
                active_model = model
                win_opsd_ok = False

        if not win_opsd_ok:
            win_pos, win_neg, win_latent = _build_h3_conditioning_and_latent(
                edit_mode="refvideo_no_lora",
                clip=clip,
                prompt_text=prompt_text,
                positive_base=positive_base,
                negative_base=negative_base,
                vae_video=vae_video,
                vae_audio=vae_audio,
                draft_video=win_video,
                fps=fps,
                ref_images=ref_images,
                sam_mask_draft=None,
                mask_apply_mode="off",
            )

        # Continuity anchor from previous window's overlap region
        if w_idx > 0 and acc_v is not None and acc_vw is not None:
            prev_l1 = windows[w_idx - 1][3]
            ov_lat = max(0, min(l1, prev_l1) - l0)
            if ov_lat > 0 and _is_nested_av_latent(win_latent):
                try:
                    members = list(win_latent["samples"].unbind())
                    vt = members[0]
                    prev_ov_v = (acc_v[:, :, l0 : l0 + ov_lat, :, :] / acc_vw[:, :, l0 : l0 + ov_lat, :, :].clamp(min=1e-6))
                    vt_new = vt.clone()
                    vt_new[:, :, :ov_lat, :, :] = prev_ov_v.to(device=vt.device, dtype=vt.dtype)
                    members[0] = vt_new
                    win_latent = dict(win_latent)
                    win_latent["samples"] = comfy.nested_tensor.NestedTensor(tuple(members))
                except Exception as e:
                    print(f"{LOG_PREFIX} RefVideo overlap latent init warning: {e}")

            if addguide_cls is not None and prev_decoded_frames is not None:
                ov_f = max(0, prev_f1 - f0)
                rel_start = max(0, f0 - prev_f0)
                avail_f = max(0, int(prev_decoded_frames.shape[0]) - rel_start)
                guide_len = 22 if (ov_f >= 22 and avail_f >= 22) else (5 if (ov_f >= 5 and avail_f >= 5) else 0)
                if guide_len > 0:
                    guide_clip = prev_decoded_frames[rel_start : rel_start + guide_len]
                    if guide_clip.shape[1] != h or guide_clip.shape[2] != w:
                        guide_clip = _resize_images(guide_clip, w, h)
                    try:
                        ag_res = _call_comfy_node(
                            addguide_cls,
                            positive=win_pos,
                            latent=win_latent,
                            vae=vae_video,
                            audio_vae=vae_audio,
                            image=guide_clip,
                            frame_idx=0,
                            strength=0.85,
                        )
                        if len(ag_res) >= 3:
                            win_pos, win_neg, win_latent = ag_res[0], ag_res[1], ag_res[2]
                        elif len(ag_res) == 2:
                            win_pos = ag_res[0]
                            if _is_nested_av_latent(ag_res[1]):
                                win_latent = ag_res[1]
                            else:
                                win_neg = ag_res[1]
                        elif len(ag_res) == 1:
                            win_pos = ag_res[0]
                    except Exception as e:
                        print(f"{LOG_PREFIX} RefVideo overlap AddGuide warning: {e}")
                prev_decoded_frames = None

        # Apply latent noise mask if requested
        if win_mask is not None and mask_apply_mode in ("latent_mask", "both"):
            win_latent = _apply_h3_av_noise_mask(win_latent, win_mask)

        sampled_win = _sample_latent(
            active_model,
            seed=int(seed),
            steps=int(steps),
            cfg=float(cfg),
            sampler_name=sampler_name,
            scheduler=scheduler,
            positive=win_pos,
            negative=win_neg,
            latent=win_latent,
            denoise=float(denoise),
        )
        win_pos = win_neg = win_latent = None

        win_v_lat, win_a_lat = _separate_av_latent(sampled_win)
        sampled_win = None

        # Decode tail of this window for next window's AddGuide continuity anchor
        prev_decoded_frames = None
        if w_idx < num_windows - 1 and addguide_cls is not None:
            try:
                prev_decoded_frames = _decode_video_latent(vae_video, win_v_lat)
                prev_f0, prev_f1 = f0, f1
            except Exception as e:
                print(f"{LOG_PREFIX} RefVideo overlap decode warning: {e}")
                prev_decoded_frames = None

        # Accumulate video latent with overlap weights
        wv = win_v_lat["samples"].detach().cpu()
        orig_v_dtype = wv.dtype
        wv_f32 = wv.float()
        expect_t = l1 - l0
        if wv_f32.shape[2] > expect_t:
            wv_f32 = wv_f32[:, :, :expect_t, :, :]
        elif wv_f32.shape[2] < expect_t:
            pad_t = wv_f32[:, :, -1:, :, :].repeat(1, 1, expect_t - wv_f32.shape[2], 1, 1)
            wv_f32 = torch.cat([wv_f32, pad_t], dim=2)

        if acc_v is None:
            b, c, _, lh, lw = wv_f32.shape
            acc_v = torch.zeros((b, c, total_lat_t, lh, lw), dtype=torch.float32)
            acc_vw = torch.zeros((1, 1, total_lat_t, 1, 1), dtype=torch.float32)

        left_ov_lat = max(0, windows[w_idx - 1][3] - l0) if w_idx > 0 else 0
        right_ov_lat = max(0, l1 - windows[w_idx + 1][2]) if w_idx < num_windows - 1 else 0
        w_v1d = _make_window_weights(expect_t, left_ov_lat, right_ov_lat, context_fuse_method).view(1, 1, expect_t, 1, 1)
        acc_v[:, :, l0:l1, :, :] += wv_f32 * w_v1d
        acc_vw[:, :, l0:l1, :, :] += w_v1d
        del wv, wv_f32, win_v_lat

        # Accumulate audio latent with overlap weights
        if win_a_lat is not None and isinstance(win_a_lat.get("samples"), torch.Tensor):
            wa = win_a_lat["samples"].detach().cpu()
            orig_a_dtype = wa.dtype
            wa_f32 = wa.float()
            wa_t = wa_f32.shape[-1]
            if acc_a is None:
                a_shape = list(wa_f32.shape)
                a_shape[-1] = total_audio_t
                acc_a = torch.zeros(a_shape, dtype=torch.float32)
                aw_shape = [1] * (wa_f32.ndim - 1) + [total_audio_t]
                acc_aw = torch.zeros(aw_shape, dtype=torch.float32)
            a0 = max(0, min(total_audio_t - 1, int(round((f0 / float(padded_total)) * total_audio_t))))
            a1 = min(total_audio_t, a0 + wa_t)
            use_at = a1 - a0
            if use_at > 0:
                left_ov_a = int(round((left_ov_lat / float(max(1, expect_t))) * use_at))
                right_ov_a = int(round((right_ov_lat / float(max(1, expect_t))) * use_at))
                w_a1d = _make_window_weights(use_at, left_ov_a, right_ov_a, context_fuse_method)
                w_a = w_a1d.view(*([1] * (wa_f32.ndim - 1)), use_at)
                acc_a[..., a0:a1] += wa_f32[..., :use_at] * w_a
                acc_aw[..., a0:a1] += w_a
            del wa, wa_f32, win_a_lat
    finally:
        if opsd_model is not None:
            _release_cloned_patcher(opsd_model, model)
            opsd_model = None

    prev_decoded_frames = None
    dev = comfy.model_management.intermediate_device()

    final_v = (acc_v / acc_vw.clamp(min=1e-6)).to(device=dev, dtype=orig_v_dtype)
    target_orig_lat_t = _h3_video_latent_t(_snap_h3_frames(orig_len))
    if final_v.shape[2] > target_orig_lat_t:
        final_v = final_v[:, :, :target_orig_lat_t, :, :]
    video_latent = {"samples": final_v}

    audio_latent = None
    if acc_a is not None and acc_aw is not None:
        final_a = (acc_a / acc_aw.clamp(min=1e-6)).to(device=dev, dtype=orig_a_dtype)
        audio_latent = {"samples": final_a}

    return video_latent, audio_latent


def _separate_av_latent(latent):
    if _is_nested_av_latent(latent):
        members = list(latent["samples"].unbind())
        video_lat = {"samples": members[0]}
        audio_lat = {"samples": members[1]} if len(members) > 1 else None
        return video_lat, audio_lat

    _, sep_cls = _find_node_class(["LTXVSeparateAVLatent", "MiniMaxH3SeparateAVLatent"])
    if sep_cls is not None:
        try:
            res = _call_comfy_node(sep_cls, av_latent=latent, latent=latent, samples=latent)
            if len(res) >= 2:
                return res[0], res[1]
        except Exception:
            pass
    return latent, None


def _concat_av_latent(video_latent, audio_latent):
    if audio_latent is None:
        return video_latent
    try:
        vs = video_latent["samples"]
        as_ = audio_latent["samples"]
        if isinstance(vs, torch.Tensor) and isinstance(as_, torch.Tensor):
            if as_.device != vs.device or as_.dtype != vs.dtype:
                as_ = as_.to(device=vs.device, dtype=vs.dtype)
        return {"samples": comfy.nested_tensor.NestedTensor((vs, as_))}
    except Exception as e:
        print(f"{LOG_PREFIX} NestedTensor AV concat warning: {e}")
    _, cat_cls = _find_node_class(["LTXVConcatAVLatent", "MiniMaxH3ConcatAVLatent"])
    if cat_cls is not None:
        try:
            res = _call_comfy_node(cat_cls, video_latent=video_latent, audio_latent=audio_latent)
            return res[0]
        except Exception:
            pass
    return video_latent


def _upscale_video_latent(video_latent, upscale_model, vae_video, target_w: int, target_h: int):
    _, up_cls = _find_node_class(["MiniMaxH3LatentUpscaleWithModel", "LatentUpscaleModel"])
    if up_cls is not None and upscale_model is not None:
        try:
            res = _call_comfy_node(
                up_cls,
                model=upscale_model,
                upscale_model=upscale_model,
                latent_upscale_model=upscale_model,
                samples=video_latent,
                latent=video_latent,
                vae=vae_video,
                width=int(target_w),
                height=int(target_h),
            )
            return res[0]
        except Exception as e:
            print(f"{LOG_PREFIX} MiniMaxH3LatentUpscaleWithModel fallback: {e}")

    samples = video_latent["samples"]
    if samples.ndim == 5:
        b, c, t, lh, lw = samples.shape
        scale_h = max(1, int(round(target_h / 16)))
        scale_w = max(1, int(round(target_w / 16)))
        if lh > 0 and lw > 0 and (scale_h != lh or scale_w != lw):
            x = samples.permute(0, 2, 1, 3, 4).reshape(b * t, c, lh, lw)
            x = F.interpolate(x, size=(scale_h, scale_w), mode="bicubic", align_corners=False)
            x = x.reshape(b, t, c, scale_h, scale_w).permute(0, 2, 1, 3, 4).contiguous()
            out = dict(video_latent)
            out["samples"] = x
            return out
    return video_latent


def _decode_video_latent(vae_video, video_latent) -> torch.Tensor:
    decoded = vae_video.decode(video_latent["samples"])
    if decoded.ndim == 5:
        decoded = decoded[0]
    return decoded.detach().cpu().float().clamp(0.0, 1.0)


def _decode_audio_latent(vae_audio, audio_latent):
    if vae_audio is None or audio_latent is None:
        return None
    try:
        _, dec_cls = _find_node_class(["VAEDecodeAudio", "MiniMaxH3AudioVAEDecode", "LTXVAudioVAEDecode"])
        if dec_cls is not None:
            res = _call_comfy_node(dec_cls, samples=audio_latent, audio_vae=vae_audio, vae=vae_audio)
            out = res[0]
        else:
            wav = vae_audio.decode(audio_latent["samples"])
            out = wav if isinstance(wav, dict) else {"waveform": wav.detach().cpu(), "sample_rate": 44100}
        if isinstance(out, dict) and isinstance(out.get("waveform"), torch.Tensor):
            w = torch.nan_to_num(out["waveform"].detach().cpu().float(), nan=0.0, posinf=0.0, neginf=0.0).clamp(-1.0, 1.0)
            return {"waveform": w, "sample_rate": int(out.get("sample_rate", 44100))}
        return out
    except Exception as e:
        print(f"{LOG_PREFIX} Audio decode skipped: {e}")
        return None


class ComfyUIH3Edit:
    CATEGORY = "ComfyUI-H3-Edit"
    RETURN_TYPES = ("IMAGE", "AUDIO", "MASK", "IMAGE", "FLOAT")
    RETURN_NAMES = ("images", "audio", "mask", "edited_segment", "fps")
    FUNCTION = "execute"

    @classmethod
    def INPUT_TYPES(cls):
        loras = ["None"] + folder_paths.get_filename_list("loras")
        ckpts = ["None"] + folder_paths.get_filename_list("checkpoints")
        samplers = list(comfy.samplers.KSampler.SAMPLERS)
        schedulers = list(comfy.samplers.KSampler.SCHEDULERS)
        default_sampler = "res_multistep" if "res_multistep" in samplers else samplers[0]
        default_sched = "simple" if "simple" in schedulers else schedulers[0]

        return {
            "required": {
                "model": ("MODEL", {"tooltip": "MiniMax-H3 base model."}),
                "clip": ("CLIP", {"tooltip": "MiniMax-H3 text encoder (CLIP)."}),
                "vae_video": ("VAE", {"tooltip": "MiniMax-H3 Video VAE."}),
                "vae_audio": ("VAE", {"tooltip": "MiniMax-H3 Audio VAE."}),
                "edit_mode": (["addguide_edit", "refvideo_no_lora", "latent_inpaint"], {"default": "addguide_edit", "tooltip": "Editing pipeline mode: AddGuide + Edit LoRA, RefVideo (no LoRA), or Latent Mask Inpaint."}),
                "vfx_lora_name": (loras, {"default": "None", "tooltip": "Edit LoRA applied internally in addguide_edit mode."}),
                "vfx_lora_strength": ("FLOAT", {"default": 1.0, "min": 0.0, "max": 2.0, "step": 0.05, "tooltip": "Strength of the built-in Edit LoRA."}),
                "sam3_checkpoint": (ckpts, {"default": "None", "tooltip": "Native SAM 3.1 checkpoint loaded internally via CheckpointLoaderSimple."}),
                "sam3_prompt": ("STRING", {"default": "", "multiline": False, "tooltip": "Text target for SAM 3.1 segmentation (e.g. person, car, jacket)."}),
                "sam3_threshold": ("FLOAT", {"default": 0.50, "min": 0.0, "max": 1.0, "step": 0.01, "tooltip": "Detection score threshold for SAM 3.1 (0.00–1.00; lower = more sensitive, higher = stricter)."}),
                "mask_apply_mode": (["post_composite", "latent_mask", "both", "off"], {"default": "post_composite", "tooltip": "How SAM 3.1 mask is applied: Post Composite (natural lighting), Latent Mask, Both, or Off."}),
                "mask_grow": ("INT", {"default": 4, "min": -64, "max": 64, "step": 1, "tooltip": "Expand (+) or shrink (-) SAM 3.1 mask in pixels."}),
                "mask_blur": ("FLOAT", {"default": 6.0, "min": 0.0, "max": 64.0, "step": 0.5, "tooltip": "Gaussian feather radius for mask edges."}),
                "mask_invert": ("BOOLEAN", {"default": False, "tooltip": "Invert SAM 3.1 mask (edit outside the target)."}),
                "draft_scale": (["auto_960", "0.5", "0.67", "0.75", "1.0"], {"default": "auto_960", "tooltip": "Pass 1 draft resolution scale before Pass 2 Latent Upscale."}),
                "sampler_name": (samplers, {"default": default_sampler, "tooltip": "Sampler algorithm for Pass 1 & Pass 2."}),
                "scheduler": (schedulers, {"default": default_sched, "tooltip": "Noise scheduler for Pass 1 & Pass 2."}),
                "steps": ("INT", {"default": 8, "min": 1, "max": 100, "step": 1, "tooltip": "Pass 1 sampling steps."}),
                "cfg": ("FLOAT", {"default": 1.0, "min": 0.0, "max": 30.0, "step": 0.1, "tooltip": "Classifier-Free Guidance scale (1.0 recommended for MiniMax-H3)."}),
                "denoise": ("FLOAT", {"default": 1.0, "min": 0.0, "max": 1.0, "step": 0.01, "tooltip": "Pass 1 denoise strength."}),
                "noise_seed": ("INT", {"default": 0, "min": 0, "max": 0xFFFFFFFFFFFFFFFF, "tooltip": "Random seed for sampling."}),
                "enable_context_windows": ("BOOLEAN", {"default": True, "tooltip": "Enable Context Windows (native STATIC_STANDARD for Pass 1; sequential chained-ccw for Pass 2 Refine)."}),
                "context_length": ("INT", {"default": 124, "min": 22, "max": 257, "step": 17, "tooltip": "Native H3 context window length in frames (17k+5, default 124)."}),
                "context_overlap": ("INT", {"default": 39, "min": 5, "max": 128, "step": 17, "tooltip": "Native H3 context window overlap in frames (17k+5, default 39)."}),
                "context_fuse_method": (["pyramid", "overlap-linear", "flat"], {"default": "pyramid", "tooltip": "Overlap blending method for native Context Windows."}),
                "context_freenoise": ("BOOLEAN", {"default": True, "tooltip": "Enable FreeNoise temporal consistency for Context Windows."}),
                "enable_latent_upscale": ("BOOLEAN", {"default": True, "tooltip": "Upscale Pass 1 draft latent back to original video resolution via MiniMaxH3LatentUpscaleWithModel."}),
                "upscale_steps": ("INT", {"default": 3, "min": 1, "max": 50, "step": 1, "tooltip": "Pass 2 refine steps after Latent Upscale."}),
                "upscale_denoise": ("FLOAT", {"default": 0.30, "min": 0.0, "max": 1.0, "step": 0.05, "tooltip": "Pass 2 refine denoise strength."}),
                "enable_deflicker": ("BOOLEAN", {"default": True, "tooltip": "Apply VideoDeflicker (auto-skipped if optical_flow_model is not connected)."}),
                "deflicker_strength": ("FLOAT", {"default": 1.0, "min": 0.0, "max": 1.0, "step": 0.05, "tooltip": "VideoDeflicker blending strength (1.00 recommended)."}),
                "audio_mode": (["keep_original", "generated_h3", "mute"], {"default": "keep_original", "tooltip": "Output audio source: keep original video audio, use H3 generated audio, or mute."}),
                "output_scope": (["splice_full_video", "edited_segment_only"], {"default": "splice_full_video", "tooltip": "Splice edited range back into the full original video, or output only the edited segment."}),
                "snap_17k5": ("BOOLEAN", {"default": True, "tooltip": "Pad trimmed segment to H3's 17k+5 frame grid during generation, then trim back cleanly."}),
                "prompt": ("STRING", {"default": "", "multiline": False, "tooltip": "Edit instruction prompt (auto-prefixed with 'vfx_edit:' in addguide_edit mode)."}),
                "edit_state": ("STRING", {"default": "{}", "multiline": False}),
                "fg_passthrough_prompt": ("STRING", {"default": "", "multiline": False, "tooltip": "Comma-separated foreground targets to pass through protected regions after generation (e.g. person, car, motorcycle, cat). Empty = OFF."}),
                "fg_passthrough_threshold": ("FLOAT", {"default": 0.50, "min": 0.0, "max": 1.0, "step": 0.01, "tooltip": "SAM 3.1 detection score threshold for post-generation foreground passthrough."}),
                "fg_passthrough_blur": ("FLOAT", {"default": 1.5, "min": 0.0, "max": 16.0, "step": 0.5, "tooltip": "Tight edge feather radius (px) for foreground passthrough silhouettes."}),
                "fg_diff_gate": ("FLOAT", {"default": 0.08, "min": 0.0, "max": 0.50, "step": 0.01, "tooltip": "Blob-level low-frequency diff gate vs original video (0.00 = OFF). Rejects static poster/sign false positives while preserving moving foreground silhouettes."}),
                "manual_mask_track": ("BOOLEAN", {"default": True, "tooltip": "Automatically track manual Edit Mask strokes across camera pan/tilt/zoom motion from the painted reference frame."}),
                "enable_codecopsd": ("BOOLEAN", {"default": False, "tooltip": "Optional bridge to official ComfyUI-CodecOPSD (if installed) for faster Pass 1 in refvideo_no_lora mode only (auto-ignored in addguide_edit / latent_inpaint & Pass 2)."}),
                "codecopsd_lora": ("STRING", {"default": "", "multiline": False, "tooltip": "CodecOPSD Ref2VA LoRA filename (e.g. codecopsd_minimax_h3_ref2va_v1.5.safetensors) used when enable_codecopsd is ON in refvideo_no_lora mode."}),
            },
            "optional": {
                "prompt_input": ("STRING", {"forceInput": True, "tooltip": "Optional external prompt override."}),
                "latent_upscale_model": ("LATENT_UPSCALE_MODEL", {"tooltip": "Optional MiniMax-H3 latent upscale model for Pass 2."}),
                "optical_flow_model": ("*", {"tooltip": "Optional optical flow model for VideoDeflicker."}),
            },
            "hidden": {
                "unique_id": "UNIQUE_ID",
            },
        }

    def execute(
        self,
        model,
        clip,
        vae_video,
        vae_audio,
        edit_mode,
        vfx_lora_name,
        vfx_lora_strength,
        sam3_checkpoint,
        sam3_prompt,
        sam3_threshold,
        mask_apply_mode,
        mask_grow,
        mask_blur,
        mask_invert,
        draft_scale,
        sampler_name,
        scheduler,
        steps,
        cfg,
        denoise,
        noise_seed,
        enable_context_windows,
        context_length,
        context_overlap,
        context_fuse_method,
        context_freenoise,
        enable_latent_upscale,
        upscale_steps,
        upscale_denoise,
        enable_deflicker,
        deflicker_strength,
        audio_mode,
        output_scope,
        snap_17k5,
        prompt,
        edit_state="{}",
        fg_passthrough_prompt="",
        fg_passthrough_threshold=0.50,
        fg_passthrough_blur=1.5,
        fg_diff_gate=0.08,
        manual_mask_track=True,
        enable_codecopsd=False,
        codecopsd_lora="",
        prompt_input=None,
        latent_upscale_model=None,
        optical_flow_model=None,
        unique_id=None,
    ):
        _send_progress(unique_id, "Loading video...", 0.05)

        try:
            st = json.loads(edit_state) if isinstance(edit_state, str) and edit_state.strip() else {}
        except Exception:
            st = {}

        video_name = str(st.get("videoName", "") or "").strip()
        video_path = _resolve_video_path(video_name)
        if not video_path:
            raise ValueError("No video loaded in ComfyUI-H3-Edit. Please drop or select a video in the node UI.")

        raw_ref_names = st.get("refImages", [])
        ref_images = []
        loaded_ref_names = []
        if isinstance(raw_ref_names, list):
            for rname in raw_ref_names[:4]:
                if isinstance(rname, str) and rname.strip():
                    img_t = _load_ref_image_file(rname.strip())
                    if img_t is not None:
                        ref_images.append(img_t)
                        loaded_ref_names.append(rname.strip())
        if ref_images:
            print(f"{LOG_PREFIX} Loaded {len(ref_images)} built-in reference image(s): {loaded_ref_names}")

        full_frames, fps, orig_w, orig_h = _read_video_frames(video_path)
        total_frames = full_frames.shape[0]
        full_audio = _extract_audio(video_path) if audio_mode != "mute" else None

        trim_start = max(0.0, min(0.99, float(st.get("trimStart", 0.0))))
        trim_end = max(trim_start + 0.01, min(1.0, float(st.get("trimEnd", 1.0))))

        start_idx = max(0, min(total_frames - 1, int(round(trim_start * (total_frames - 1)))))
        end_idx = max(start_idx + 1, min(total_frames, int(round(trim_end * total_frames))))

        seg_orig = full_frames[start_idx:end_idx]
        seg_len = seg_orig.shape[0]

        gen_frames_input = seg_orig
        if snap_17k5:
            target_gen_len = _snap_h3_frames(seg_len)
            if target_gen_len > seg_len:
                pad = seg_orig[-1:].repeat(target_gen_len - seg_len, 1, 1, 1)
                gen_frames_input = torch.cat([seg_orig, pad], dim=0)
        else:
            target_gen_len = seg_len

        # 1. SAM 3.1 & Manual Paint Mask
        _send_progress(unique_id, "Preparing mask (SAM 3.1 / Manual)...", 0.14)
        has_sam_mask = False
        has_manual_mask = False
        has_any_mask = False
        if mask_apply_mode != "off":
            track_id = str(st.get("trackId", "") or "")
            cached = _TRACK_CACHE.get(track_id) if track_id else None
            prompt_clean = (sam3_prompt or "").strip()
            raw_mask_seg = None
            if (
                cached is not None
                and prompt_clean
                and cached.get("video_path") == video_path
                and cached.get("start_idx") == start_idx
                and cached.get("end_idx") == end_idx
                and cached.get("prompt") == prompt_clean
                and abs(_safe_float(cached.get("threshold", 0.50), 0.50) - _safe_float(sam3_threshold, 0.50)) < 1e-4
            ):
                raw_mask_seg = _u8_masks_to_f32_tensor(cached["masks_u8"], chunk_size=64)
                has_sam_mask = True
                print(f"{LOG_PREFIX} SAM 3.1 track cache hit: id={track_id}, {seg_len}f")
            elif prompt_clean:
                _send_progress(unique_id, f"SAM 3.1 tracking ({seg_len}f)...", 0.15)
                raw_mask_seg = _run_native_sam3_track(
                    seg_orig,
                    sam3_prompt=prompt_clean,
                    sam3_checkpoint=sam3_checkpoint,
                    sam3_threshold=_safe_float(sam3_threshold, 0.50),
                )
                has_sam_mask = True

            manual_png_str = str(st.get("manualMaskPng", "") or "")
            manual_val, manual_alpha = _decode_manual_mask_rgba(
                manual_png_str,
                orig_h,
                orig_w,
            )
            if manual_val is not None and manual_alpha is not None:
                has_manual_mask = True
                if raw_mask_seg is None:
                    raw_mask_seg = torch.zeros((seg_len, orig_h, orig_w), dtype=torch.float32)

                if bool(manual_mask_track) and seg_len > 1 and cv2 is not None:
                    ref_time_raw = st.get("manualMaskRefTime", -1)
                    try:
                        ref_time_f = float(ref_time_raw)
                    except Exception:
                        ref_time_f = -1.0
                    if ref_time_f >= 0.0:
                        ref_global_idx = max(0, min(total_frames - 1, int(round(ref_time_f * fps))))
                        ref_rel_idx = max(0, min(seg_len - 1, ref_global_idx - start_idx))
                    else:
                        ref_rel_idx = 0

                    m_track_id = str(st.get("manualTrackId", "") or "")
                    m_hash = hashlib.md5(manual_png_str.encode("utf-8", errors="ignore")).hexdigest()[:16]
                    m_cached = _MANUAL_TRACK_CACHE.get(m_track_id) if m_track_id else None
                    if (
                        m_cached is not None
                        and m_cached.get("video_path") == video_path
                        and m_cached.get("start_idx") == start_idx
                        and m_cached.get("end_idx") == end_idx
                        and m_cached.get("ref_idx") == ref_rel_idx
                        and m_cached.get("mask_hash") == m_hash
                    ):
                        mv = _u8_masks_to_f32_tensor(m_cached["val_u8"], chunk_size=64)
                        ma = _u8_masks_to_f32_tensor(m_cached["alpha_u8"], chunk_size=64)
                        print(f"{LOG_PREFIX} Manual mask camera track cache hit: ref_rel=#{ref_rel_idx}, {seg_len}f")
                    else:
                        _send_progress(unique_id, "Tracking manual mask (camera motion)...", 0.17)
                        mv, ma, max_disp = _track_manual_mask_camera_motion(
                            seg_orig, manual_val, manual_alpha, ref_idx=ref_rel_idx
                        )
                        print(
                            f"{LOG_PREFIX} Manual mask camera tracked: ref_rel=#{ref_rel_idx}, "
                            f"{seg_len}f, max_disp={max_disp:.1f}px"
                        )
                else:
                    mv = manual_val.unsqueeze(0)
                    ma = manual_alpha.unsqueeze(0)

                raw_mask_seg = (raw_mask_seg * (1.0 - ma) + mv * ma).clamp(0.0, 1.0)

            has_any_mask = has_sam_mask or has_manual_mask
            if has_any_mask:
                _send_progress(unique_id, f"Post-processing mask ({seg_len}f)...", 0.19)
                proc_mask_seg = _postprocess_mask_tensor(
                    raw_mask_seg,
                    grow=int(mask_grow),
                    blur=float(mask_blur),
                    invert=bool(mask_invert),
                )
                if float(proc_mask_seg.max().item()) <= 1e-4:
                    print(f"{LOG_PREFIX} Warning: Active mask is completely empty (all 0). Output may match the original video.")
            else:
                if bool(mask_invert):
                    print(f"{LOG_PREFIX} Mask Invert ignored because neither SAM 3.1 target nor manual mask is set.")
                proc_mask_seg = torch.ones((seg_len, orig_h, orig_w), dtype=torch.float32)
        else:
            proc_mask_seg = torch.ones((seg_len, orig_h, orig_w), dtype=torch.float32)

        proc_mask_gen = proc_mask_seg
        if target_gen_len > seg_len:
            mpad = proc_mask_seg[-1:].repeat(target_gen_len - seg_len, 1, 1)
            proc_mask_gen = torch.cat([proc_mask_seg, mpad], dim=0)

        # 2. Built-in vfx_edit LoRA (Pass 1 only; Pass 2 refine uses clean base model without Edit LoRA)
        _send_progress(unique_id, "Applying LoRA & conditioning...", 0.22)
        work_model = model
        work_clip = clip
        work_model_cw = None
        p2_model = None
        p2_model_shifted = None
        vfx_lora_applied = False
        try:
            if (
                edit_mode in ("addguide_edit", "addguide_vfx_edit")
                and vfx_lora_name
                and vfx_lora_name != "None"
                and abs(float(vfx_lora_strength)) > 1e-4
            ):
                lora_path = folder_paths.get_full_path("loras", vfx_lora_name)
                if lora_path and os.path.isfile(lora_path):
                    lora = comfy.utils.load_torch_file(lora_path, safe_load=True)
                    work_model, work_clip = comfy.sd.load_lora_for_models(
                        work_model, work_clip, lora, float(vfx_lora_strength), float(vfx_lora_strength)
                    )
                    vfx_lora_applied = True
                    del lora

            raw_prompt = (prompt_input if prompt_input is not None and str(prompt_input).strip() else prompt) or ""
            raw_prompt = raw_prompt.strip()
            clean_prompt = re.sub(r"^\s*vfx_edit\s*:\s*", "", raw_prompt, flags=re.IGNORECASE).strip()

            if edit_mode in ("addguide_edit", "addguide_vfx_edit"):
                final_prompt = raw_prompt
                if final_prompt and not final_prompt.lower().startswith("vfx_edit:"):
                    final_prompt = f"vfx_edit: {final_prompt}"
                elif not final_prompt:
                    final_prompt = "vfx_edit:"
            else:
                final_prompt = clean_prompt

            # 3. Draft & Target Resolution (computed before conditioning so Pass 2 cond can be pre-built while CLIP is warm)
            target_up_w = _snap_dim(orig_w, 32)
            target_up_h = _snap_dim(orig_h, 32)

            if draft_scale == "auto_960":
                long_side = max(orig_w, orig_h)
                scale_factor = min(1.0, 960.0 / float(long_side)) if long_side > 960 else 1.0
            else:
                scale_factor = float(draft_scale)

            draft_w = _snap_dim(int(round(orig_w * scale_factor)), 32)
            draft_h = _snap_dim(int(round(orig_h * scale_factor)), 32)

            need_upscale = bool(enable_latent_upscale) and (target_up_w > draft_w or target_up_h > draft_h)
            need_cfg_neg = abs(float(cfg) - 1.0) > 1e-4

            positive_base = _encode_prompt(work_clip, final_prompt)
            negative_base = _encode_prompt(work_clip, "") if need_cfg_neg else []

            # Pre-build Pass 2 clean conditioning NOW while Qwen3-VL CLIP is already warm in VRAM
            # (eliminates 14.6GB CLIP reload & 11GB MiniMax-H3 eviction between Pass 1 and Pass 2)
            pos_p2_pre = None
            neg_p2_pre = []
            if need_upscale and latent_upscale_model is not None and float(upscale_denoise) > 1e-4:
                p2_pos_fb = None if (vfx_lora_applied or clean_prompt != final_prompt) else positive_base
                p2_neg_fb = negative_base if (need_cfg_neg and not vfx_lora_applied and clean_prompt == final_prompt) else []
                _p2_pos_raw, _p2_neg_raw, _ = _build_h3_pass2_conditioning(
                    clip=clip,
                    prompt_text=clean_prompt,
                    positive_fallback=p2_pos_fb,
                    negative_fallback=p2_neg_fb,
                    vae_video=vae_video,
                    vae_audio=vae_audio,
                    target_w=target_up_w,
                    target_h=target_up_h,
                    target_len=int(target_gen_len),
                    p1_ref_video=None,
                    ref_images=None,
                )
                pos_p2_pre = _move_cond_to_cpu(_strip_minimax_refs(_p2_pos_raw))
                neg_p2_pre = _move_cond_to_cpu(_p2_neg_raw) if need_cfg_neg else []
                del _p2_pos_raw, _p2_neg_raw

            draft_video = _resize_images(gen_frames_input, draft_w, draft_h)
            draft_mask = _resize_masks(proc_mask_gen, draft_w, draft_h) if (mask_apply_mode != "off" and has_any_mask) else None

            # Auto-clamp high shift_video (e.g. 12.0 -> 5.0) if Pass 1 runs at low denoise (< 0.85)
            if float(denoise) < 0.85:
                shifted_p1, applied_sh1, orig_sh1 = _clamp_h3_refine_shift(work_model, _REFINE_MAX_SHIFT)
                if shifted_p1 is not work_model:
                    _release_cloned_patcher(work_model, model)
                    work_model = shifted_p1
                if orig_sh1 is not None and applied_sh1 is not None and orig_sh1 > applied_sh1 + 1e-3:
                    print(
                        f"{LOG_PREFIX} Auto-clamped video shift for Pass 1 "
                        f"(denoise={float(denoise):.2f}): {orig_sh1:.1f} -> {applied_sh1:.1f}"
                    )

            opsd_cond_key = None
            if bool(enable_codecopsd):
                if edit_mode == "refvideo_no_lora":
                    _oc_key, _ol_key = _find_codecopsd_nodes()
                    if _oc_key and _ol_key:
                        opsd_cond_key = _oc_key
                    else:
                        print(
                            f"{LOG_PREFIX} enable_codecopsd=True but official ComfyUI-CodecOPSD Ref2VA nodes "
                            "were not found; falling back to standard refvideo_no_lora."
                        )
                else:
                    print(
                        f"{LOG_PREFIX} CodecOPSD is only active in edit_mode='refvideo_no_lora' "
                        f"(current='{edit_mode}'); skipping."
                    )

            aligned_ctx_len = _snap_h3_frames(max(22, int(context_length)))
            use_windowed_refvideo = (
                edit_mode == "refvideo_no_lora"
                and bool(enable_context_windows)
                and draft_video.shape[0] > aligned_ctx_len
            )

            if use_windowed_refvideo:
                # Strip any upstream Context Windows / CCW wrapper so Pass 1 does not double-split
                win_model = _strip_existing_context_wrappers(work_model)
                if work_model is not win_model:
                    _release_cloned_patcher(work_model, model)
                work_model = win_model

                # 4 & 5. Window-aligned RefVideo sampling (slices ref_video_0 per window to prevent length repetition)
                video_latent, audio_latent = _sample_refvideo_windowed(
                    model=work_model,
                    clip=work_clip,
                    prompt_text=final_prompt,
                    positive_base=positive_base,
                    negative_base=negative_base,
                    vae_video=vae_video,
                    vae_audio=vae_audio,
                    draft_video=draft_video,
                    fps=fps,
                    ref_images=ref_images,
                    draft_mask=draft_mask,
                    mask_apply_mode=mask_apply_mode,
                    context_length=int(context_length),
                    context_overlap=int(context_overlap),
                    context_fuse_method=context_fuse_method,
                    seed=int(noise_seed),
                    steps=int(steps),
                    cfg=float(cfg),
                    sampler_name=sampler_name,
                    scheduler=scheduler,
                    denoise=float(denoise),
                    unique_id=unique_id,
                    codecopsd_cond_key=opsd_cond_key,
                    codecopsd_lora=str(codecopsd_lora or ""),
                )
                work_clip = None
                _release_cloned_patcher(work_model, model)
                work_model = None
            else:
                used_opsd_p1 = False
                if opsd_cond_key:
                    try:
                        pos_p1, neg_p1, latent_p1 = _build_h3_conditioning_and_latent(
                            edit_mode=edit_mode,
                            clip=work_clip,
                            prompt_text=final_prompt,
                            positive_base=positive_base,
                            negative_base=negative_base,
                            vae_video=vae_video,
                            vae_audio=vae_audio,
                            draft_video=draft_video,
                            fps=fps,
                            ref_images=ref_images,
                            sam_mask_draft=draft_mask,
                            mask_apply_mode=mask_apply_mode,
                            codecopsd_cond_key=opsd_cond_key,
                        )
                        used_opsd_p1 = True
                    except Exception as e:
                        if _is_interrupt_exc(e):
                            raise
                        print(f"{LOG_PREFIX} CodecOPSD conditioning failed ({e}); falling back to standard refvideo_no_lora.")
                        used_opsd_p1 = False

                if not used_opsd_p1:
                    pos_p1, neg_p1, latent_p1 = _build_h3_conditioning_and_latent(
                        edit_mode=edit_mode,
                        clip=work_clip,
                        prompt_text=final_prompt,
                        positive_base=positive_base,
                        negative_base=negative_base,
                        vae_video=vae_video,
                        vae_audio=vae_audio,
                        draft_video=draft_video,
                        fps=fps,
                        ref_images=ref_images,
                        sam_mask_draft=draft_mask,
                        mask_apply_mode=mask_apply_mode,
                    )
                # Release cloned CLIP and unload staged Qwen3-VL / VAE before Pass 1 DiT loading
                work_clip = None
                _unload_models_for_phase("Conditioning -> Pass 1")

                if used_opsd_p1:
                    try:
                        opsd_patched = _apply_codecopsd_lora_patch(work_model, str(codecopsd_lora or ""))
                        if opsd_patched is not work_model:
                            _release_cloned_patcher(work_model, model)
                            work_model = opsd_patched
                    except Exception as e:
                        if _is_interrupt_exc(e):
                            raise
                        print(f"{LOG_PREFIX} CodecOPSD LoRA patch failed ({e}); running Pass 1 with base model.")

                # 4. Native Context Windows
                work_model_cw = _apply_native_context_windows(
                    work_model,
                    enabled=bool(enable_context_windows),
                    context_length=int(context_length),
                    context_overlap=int(context_overlap),
                    fuse_method=context_fuse_method,
                    freenoise=bool(context_freenoise),
                )
                if work_model is not work_model_cw:
                    _release_cloned_patcher(work_model, model)
                work_model = None

                # 5. Pass 1 Sampling (Draft)
                _send_progress(unique_id, f"Sampling Pass 1 ({draft_w}x{draft_h})...", 0.42)
                sampled_p1 = _sample_latent(
                    work_model_cw,
                    seed=int(noise_seed),
                    steps=int(steps),
                    cfg=float(cfg),
                    sampler_name=sampler_name,
                    scheduler=scheduler,
                    positive=pos_p1,
                    negative=neg_p1,
                    latent=latent_p1,
                    denoise=float(denoise),
                )
                pos_p1 = neg_p1 = latent_p1 = None

                video_latent, audio_latent = _separate_av_latent(sampled_p1)
                sampled_p1 = None

                # Release Pass 1 model (including Edit LoRA) before Pass 2 refine
                _release_cloned_patcher(work_model_cw, model)
                work_model_cw = None

            # Release Pass 1 draft tensors before Pass 2 to reduce peak RAM
            draft_video = draft_mask = None
            gc.collect()

            # 6. Pass 2 Latent Upscale (zero CLIP reload, refs stripped like Context-Chain, sequential chained-ccw)
            if need_upscale and latent_upscale_model is not None:
                _send_progress(unique_id, f"Latent Upscale Pass 2 ({target_up_w}x{target_up_h})...", 0.68)

                up_video_latent = _upscale_video_latent(
                    video_latent,
                    upscale_model=latent_upscale_model,
                    vae_video=vae_video,
                    target_w=target_up_w,
                    target_h=target_up_h,
                )
                # Free Pass 1 video_latent immediately after upscaling
                video_latent = None
                if float(upscale_denoise) <= 1e-4:
                    print(f"{LOG_PREFIX} Pass 2 refine bypassed (upscale_denoise={float(upscale_denoise):.2f}): using upscaled latent directly.")
                    video_latent = up_video_latent
                    up_video_latent = None
                else:
                    p2_latent_in = _concat_av_latent(up_video_latent, audio_latent) if audio_latent is not None else up_video_latent
                    up_video_latent = None

                    p2_noise_mask_applied = False
                    if has_any_mask and (mask_apply_mode in ("latent_mask", "both") or edit_mode == "latent_inpaint"):
                        full_res_src = _resize_images(gen_frames_input, target_up_w, target_up_h)
                        p2_latent_in = _inject_video_into_av_latent(
                            p2_latent_in, vae_video, full_res_src, keep_inside_mask_bhw=proc_mask_gen
                        )
                        del full_res_src
                        p2_latent_in = _apply_h3_av_noise_mask(p2_latent_in, proc_mask_gen)
                        p2_noise_mask_applied = True

                    # Separate Pass 2 from Edit LoRA & vfx_edit: prefix; clamp shift_video <= 5.0 for low-denoise refine
                    p2_base = model
                    if float(upscale_denoise) < 0.85:
                        p2_model_shifted, applied_sh2, orig_sh2 = _clamp_h3_refine_shift(p2_base, _REFINE_MAX_SHIFT)
                        p2_base = p2_model_shifted
                        if orig_sh2 is not None and applied_sh2 is not None and orig_sh2 > applied_sh2 + 1e-3:
                            print(
                                f"{LOG_PREFIX} Auto-clamped video shift for Pass 2 refine "
                                f"(denoise={float(upscale_denoise):.2f}): {orig_sh2:.1f} -> {applied_sh2:.1f}"
                            )

                    p2_model = _strip_existing_context_wrappers(p2_base)
                    if p2_model_shifted is not None:
                        if p2_model_shifted is not p2_model:
                            _release_cloned_patcher(p2_model_shifted, model)
                        p2_model_shifted = None

                    aligned_in_ctx_len = _snap_h3_frames(max(22, int(context_length)))
                    p2_ctx_len = _calc_pass2_safe_context_length(int(context_length), target_up_w, target_up_h)
                    if p2_ctx_len < aligned_in_ctx_len:
                        p2_ctx_ov = _calc_pass2_guard_overlap(p2_ctx_len, int(context_overlap))
                    else:
                        p2_ctx_ov = min(_snap_h3_frames(max(5, int(context_overlap))), max(5, p2_ctx_len - 17))
                    use_p2_ccw = bool(enable_context_windows) or (int(target_gen_len) > p2_ctx_len and p2_ctx_len < aligned_in_ctx_len)

                    pos_p2 = pos_p2_pre if pos_p2_pre is not None else _strip_minimax_refs(positive_base)
                    neg_p2 = neg_p2_pre if need_cfg_neg else []
                    pos_p2_pre = None
                    neg_p2_pre = []

                    print(
                        f"{LOG_PREFIX} Pass 2 refine (fast): base model "
                        f"({'Edit LoRA detached' if vfx_lora_applied else 'no LoRA'}), "
                        f"refs=stripped, ccw={'ON' if use_p2_ccw else 'OFF'} (len={p2_ctx_len}f/ov={p2_ctx_ov}f), "
                        f"noise_mask={'ON' if p2_noise_mask_applied else 'OFF'}"
                    )

                    if use_p2_ccw:
                        sampled_p2 = _sample_pass2_chained_ccw(
                            p2_model,
                            seed=int(noise_seed) + 1,
                            steps=int(upscale_steps),
                            cfg=float(cfg),
                            sampler_name=sampler_name,
                            scheduler=scheduler,
                            positive=pos_p2,
                            negative=neg_p2,
                            latent=p2_latent_in,
                            denoise=float(upscale_denoise),
                            context_length=p2_ctx_len,
                            context_overlap=p2_ctx_ov,
                            unique_id=unique_id,
                        )
                    else:
                        sampled_p2 = _sample_latent(
                            p2_model,
                            seed=int(noise_seed) + 1,
                            steps=int(upscale_steps),
                            cfg=float(cfg),
                            sampler_name=sampler_name,
                            scheduler=scheduler,
                            positive=pos_p2,
                            negative=neg_p2,
                            latent=p2_latent_in,
                            denoise=float(upscale_denoise),
                        )
                    p2_latent_in = pos_p2 = neg_p2 = None
                    # Keep clean Pass 1 audio_latent (Pass 2 audio can degrade/produce NaN)
                    video_latent, _ = _separate_av_latent(sampled_p2)
                    sampled_p2 = None

            positive_base = negative_base = None
        finally:
            # Release cloned ModelPatchers & wrapper circular refs BEFORE VAE decode / Deflicker
            _release_cloned_patcher(p2_model, model)
            _release_cloned_patcher(p2_model_shifted, model)
            _release_cloned_patcher(work_model_cw, model)
            _release_cloned_patcher(work_model, model)
            p2_model = None
            p2_model_shifted = None
            work_model_cw = None
            work_model = None
            work_clip = None
            gc.collect()

        # Release padded input & proc_mask_gen and unload DiT before FHD VAE decode
        gen_frames_input = None
        proc_mask_gen = None
        _unload_models_for_phase("Sampling -> VAE Decode")

        # 7. Decode & Restore Exact Original Size
        _send_progress(unique_id, "VAE decoding...", 0.82)
        edited_gen = _decode_video_latent(vae_video, video_latent)
        video_latent = None
        if edited_gen.shape[1] != orig_h or edited_gen.shape[2] != orig_w:
            edited_seg = _resize_images(edited_gen[:seg_len], orig_w, orig_h)
        elif edited_gen.shape[0] > seg_len:
            edited_seg = edited_gen[:seg_len].clone()
        else:
            edited_seg = edited_gen
        del edited_gen
        if edited_seg.shape[0] < seg_len and edited_seg.shape[0] > 0:
            pad_tail = edited_seg[-1:].repeat(seg_len - edited_seg.shape[0], 1, 1, 1)
            edited_seg = torch.cat([edited_seg, pad_tail], dim=0)

        # 8. Deflicker
        if enable_deflicker and optical_flow_model is not None:
            _send_progress(unique_id, "Deflickering...", 0.90)
            edited_seg = _run_deflicker(edited_seg, optical_flow_model, float(deflicker_strength))
        edited_seg = edited_seg.detach().cpu().float().clamp(0.0, 1.0)

        # 8.5 Post-Generation Multi-Target SAM 3.1 Foreground Passthrough + Blob Low-Freq Diff Gate
        composite_mask_seg = proc_mask_seg
        fg_targets = _parse_fg_targets(fg_passthrough_prompt)
        if fg_targets:
            if not (has_any_mask and mask_apply_mode in ("post_composite", "both")):
                print(
                    f"{LOG_PREFIX} FG Passthrough skipped: requires an active mask with "
                    f"mask_apply_mode='post_composite' or 'both' (current='{mask_apply_mode}')."
                )
            elif float((1.0 - proc_mask_seg).max().item()) <= 1e-4:
                print(f"{LOG_PREFIX} FG Passthrough skipped: no protected (unmasked) region found in mask.")
            elif not sam3_checkpoint or sam3_checkpoint == "None":
                print(f"{LOG_PREFIX} FG Passthrough warning: sam3_checkpoint is 'None'; skipping foreground passthrough.")
            else:
                fg_thr = _safe_float(fg_passthrough_threshold, default=0.50, lo=0.0, hi=1.0)
                fg_blur_val = _safe_float(fg_passthrough_blur, default=1.5, lo=0.0, hi=16.0)
                fg_gate_val = _safe_float(fg_diff_gate, default=0.08, lo=0.0, hi=0.50)

                lowfreq_diff_seg = _compute_lowfreq_diff_map(seg_orig, edited_seg) if fg_gate_val > 1e-4 else None
                fg_union = torch.zeros((seg_len, orig_h, orig_w), dtype=torch.float32)
                total_kept_blobs = 0
                total_seen_blobs = 0

                for t_idx, target in enumerate(fg_targets):
                    prog = 0.91 + 0.03 * (float(t_idx) / float(max(1, len(fg_targets))))
                    _send_progress(unique_id, f"FG Passthrough ({t_idx + 1}/{len(fg_targets)}: {target})...", prog)
                    try:
                        t_mask = _run_native_sam3_track(
                            edited_seg,
                            sam3_prompt=target,
                            sam3_checkpoint=sam3_checkpoint,
                            sam3_threshold=fg_thr,
                        )
                        if lowfreq_diff_seg is not None:
                            t_mask, k_b, s_b = _apply_blob_lowfreq_diff_gate(t_mask, lowfreq_diff_seg, fg_gate_val)
                            total_kept_blobs += k_b
                            total_seen_blobs += s_b
                        fg_union = torch.maximum(fg_union, t_mask)
                    except Exception as e:
                        print(f"{LOG_PREFIX} FG Passthrough warning for target '{target}': {e}")

                if float(fg_union.max().item()) > 1e-4:
                    if fg_blur_val > 0.05:
                        fg_union = _postprocess_mask_tensor(fg_union, grow=0, blur=fg_blur_val, invert=False)
                    composite_mask_seg = torch.maximum(proc_mask_seg, fg_union).clamp(0.0, 1.0)

                active_frames = int((fg_union.amax(dim=(1, 2)) > 0.05).sum().item())
                gate_info = f"kept {total_kept_blobs}/{total_seen_blobs} blobs" if lowfreq_diff_seg is not None else "gate=off"
                print(
                    f"{LOG_PREFIX} FG Passthrough: targets={fg_targets}, thr={fg_thr:.2f}, "
                    f"blur={fg_blur_val:.1f}, diff_gate={fg_gate_val:.2f} -> "
                    f"active on {active_frames}/{seg_len} frames ({gate_info})"
                )

        # 9. Mask Post Composite (64-frame chunked in-place lerp to avoid 3x float32 RAM spike)
        if has_any_mask and mask_apply_mode in ("post_composite", "both"):
            edited_seg = edited_seg.clone() if not edited_seg.is_contiguous() else edited_seg
            with torch.inference_mode():
                for c_pos in range(0, seg_len, 64):
                    c_end = min(seg_len, c_pos + 64)
                    m4_c = composite_mask_seg[c_pos:c_end].unsqueeze(-1).to(device=edited_seg.device, dtype=edited_seg.dtype)
                    ref_c = seg_orig[c_pos:c_end].to(device=edited_seg.device, dtype=edited_seg.dtype)
                    dst_c = edited_seg[c_pos:c_end]
                    torch.lerp(ref_c, dst_c, m4_c, out=dst_c)
                    dst_c.clamp_(0.0, 1.0)
                    del m4_c, ref_c

        # 10. Splice Back (in-place into full_frames to avoid allocating a second full-video float32 tensor)
        _send_progress(unique_id, "Compositing & splicing...", 0.95)
        seg_orig = None
        if output_scope == "splice_full_video":
            if start_idx == 0 and end_idx == total_frames:
                final_images = edited_seg
                del full_frames
            else:
                full_frames[start_idx:end_idx].copy_(edited_seg)
                final_images = full_frames

            full_mask = torch.zeros((total_frames, orig_h, orig_w), dtype=torch.float32)
            full_mask[start_idx:end_idx].copy_(composite_mask_seg)
            final_mask = full_mask
        else:
            final_images = edited_seg
            final_mask = composite_mask_seg
            del full_frames
        gc.collect()

        # 11. Audio
        final_audio = None
        if audio_mode == "keep_original":
            final_audio = full_audio if output_scope == "splice_full_video" else _slice_audio(full_audio, start_idx / fps, end_idx / fps)
        elif audio_mode == "generated_h3":
            final_audio = _decode_audio_latent(vae_audio, audio_latent)
            if final_audio is None:
                final_audio = full_audio if output_scope == "splice_full_video" else _slice_audio(full_audio, start_idx / fps, end_idx / fps)

        _send_progress(unique_id, "Completed", 1.0)
        return (final_images, final_audio, final_mask, edited_seg, float(fps))


if PromptServer is not None and web is not None:
    routes = PromptServer.instance.routes

    @routes.get("/h3_edit/codecopsd_status")
    async def h3_edit_codecopsd_status(request):
        cond_key, lora_key = _find_codecopsd_nodes()
        loras = _get_available_codecopsd_loras()
        default_lora = ""
        for item in loras:
            if _codecopsd_lora_sort_key(item)[0] == 0:
                default_lora = str(item)
                break
        if not default_lora:
            for item in loras:
                if "codecopsd" in str(item).lower():
                    default_lora = str(item)
                    break
        return web.json_response({
            "available": bool(cond_key and lora_key),
            "cond_node": cond_key or "",
            "lora_node": lora_key or "",
            "loras": loras,
            "default_lora": default_lora,
        })

    @routes.post("/h3_edit/sam3_preview")
    async def h3_edit_sam3_preview(request):
        try:
            body = await request.json()
            video_name = str(body.get("video_name", "") or "")
            time_sec = float(body.get("time_sec", 0.0) or 0.0)
            sam3_ckpt = str(body.get("sam3_checkpoint", "None") or "None")
            sam3_prompt = str(body.get("sam3_prompt", "") or "").strip()
            sam3_threshold = _safe_float(body.get("sam3_threshold", 0.50), default=0.50, lo=0.0, hi=1.0)

            video_path = _resolve_video_path(video_name)
            if not video_path:
                return web.json_response({"ok": False, "error": f"Video not found: {video_name}"}, status=400)
            if not sam3_prompt:
                return web.json_response({"ok": False, "error": "SAM 3.1 prompt is empty."}, status=400)

            def _do_preview():
                with torch.inference_mode():
                    return _do_preview_inner()

            def _do_preview_inner():
                rgb_u8, f_idx, v_fps = _read_single_frame_at_time(video_path, time_sec)
                frame_t = torch.from_numpy(rgb_u8.astype(np.float32) / 255.0).unsqueeze(0)
                mask_t = _run_native_sam3_track(
                    frame_t,
                    sam3_prompt=sam3_prompt,
                    sam3_checkpoint=sam3_ckpt,
                    sam3_threshold=sam3_threshold,
                    from_http=True,
                )
                m_u8 = (mask_t[0].numpy() * 255.0).clip(0, 255).astype(np.uint8)
                return m_u8, f_idx, v_fps

            mask_u8, frame_idx, fps = await asyncio.to_thread(_do_preview)
            return web.json_response({
                "ok": True,
                "frame_idx": frame_idx,
                "fps": fps,
                "width": int(mask_u8.shape[1]),
                "height": int(mask_u8.shape[0]),
                "mask_png": _mask_to_png_b64(mask_u8),
            })
        except Exception as e:
            traceback.print_exc()
            return web.json_response({"ok": False, "error": str(e)}, status=500)

    @routes.get("/h3_edit/track_job/{job_id}")
    async def h3_edit_track_job_status(request):
        job_id = str(request.match_info.get("job_id", "") or "")
        job = _TRACK_JOBS.get(job_id)
        if job is None:
            return web.json_response({"ok": False, "status": "not_found", "error": "Track job not found."}, status=404)
        status = job.get("status", "running")
        if status == "done":
            _TRACK_JOBS.pop(job_id, None)
            return web.json_response({"ok": True, "status": "done", "result": job.get("result")})
        if status == "error":
            _TRACK_JOBS.pop(job_id, None)
            return web.json_response({"ok": False, "status": "error", "error": job.get("error", "Track job failed")})
        return web.json_response({
            "ok": True,
            "status": "running",
            "stage": job.get("stage", "Tracking..."),
            "progress": float(job.get("progress", 0.0)),
        })

    @routes.post("/h3_edit/sam3_track")
    async def h3_edit_sam3_track(request):
        try:
            body = await request.json()
            video_name = str(body.get("video_name", "") or "")
            trim_start = float(body.get("trim_start", 0.0) or 0.0)
            trim_end = float(body.get("trim_end", 1.0) or 1.0)
            sam3_ckpt = str(body.get("sam3_checkpoint", "None") or "None")
            sam3_prompt = str(body.get("sam3_prompt", "") or "").strip()
            sam3_threshold = _safe_float(body.get("sam3_threshold", 0.50), default=0.50, lo=0.0, hi=1.0)
            node_id = body.get("node_id")
            p0 = _safe_float(body.get("prog_start", 0.0), default=0.0, lo=0.0, hi=1.0)
            p1 = _safe_float(body.get("prog_end", 1.0), default=1.0, lo=p0, hi=1.0)
            use_async = bool(body.get("async_job", False))

            video_path = _resolve_video_path(video_name)
            if not video_path:
                return web.json_response({"ok": False, "error": f"Video not found: {video_name}"}, status=400)
            if not sam3_prompt:
                return web.json_response({"ok": False, "error": "SAM 3.1 prompt is empty."}, status=400)

            job_ref = [None]

            def _emit(stage_txt: str, local_frac: float):
                val = p0 + (p1 - p0) * max(0.0, min(1.0, local_frac))
                if job_ref[0] is not None:
                    job_ref[0]["stage"] = stage_txt
                    job_ref[0]["progress"] = val
                _send_track_progress(node_id, stage_txt, val)

            def _do_track():
                with torch.inference_mode():
                    return _do_track_inner()

            def _do_track_inner():
                _emit("SAM 3.1: Loading video...", 0.06)
                f_frames, v_fps, o_w, o_h = _read_video_frames(video_path)
                tot = f_frames.shape[0]
                s_idx = max(0, min(tot - 1, int(round(max(0.0, min(0.99, trim_start)) * (tot - 1)))))
                e_idx = max(s_idx + 1, min(tot, int(round(max(trim_start + 0.01, min(1.0, trim_end)) * tot))))
                seg = f_frames[s_idx:e_idx]
                _emit(f"SAM 3.1: Tracking {seg.shape[0]}f...", 0.16)
                m_t = _run_native_sam3_track(
                    seg,
                    sam3_prompt=sam3_prompt,
                    sam3_checkpoint=sam3_ckpt,
                    sam3_threshold=sam3_threshold,
                    from_http=True,
                )
                _emit("SAM 3.1: Preparing masks...", 0.78)
                m_u8 = [(m_t[i].numpy() * 255.0).clip(0, 255).astype(np.uint8) for i in range(m_t.shape[0])]
                del f_frames, seg, m_t
                gc.collect()

                preview_w = min(o_w, 480)
                preview_h = max(16, int(round(o_h * (preview_w / float(max(1, o_w))))))
                p_pngs = []
                n_masks = max(1, len(m_u8))
                enc_step = max(1, n_masks // 8)
                for idx_m, m in enumerate(m_u8):
                    pil = Image.fromarray(m, mode="L").resize((preview_w, preview_h), Image.Resampling.BILINEAR)
                    buf = io.BytesIO()
                    pil.save(buf, format="PNG", compress_level=1)
                    p_pngs.append("data:image/png;base64," + base64.b64encode(buf.getvalue()).decode("ascii"))
                    if (idx_m + 1) % enc_step == 0 or idx_m == n_masks - 1:
                        _emit(f"SAM 3.1: Preview ({idx_m + 1}/{n_masks}f)...", 0.80 + 0.18 * ((idx_m + 1) / float(n_masks)))
                return v_fps, o_w, o_h, tot, s_idx, e_idx, m_u8, p_pngs

            def _finalize_sam(res_tuple):
                fps, orig_w, orig_h, total, start_idx, end_idx, masks_u8, preview_pngs = res_tuple
                track_id = uuid.uuid4().hex[:12]

                if len(_TRACK_CACHE) >= 4:
                    _TRACK_CACHE.pop(next(iter(_TRACK_CACHE)), None)

                _TRACK_CACHE[track_id] = {
                    "video_path": video_path,
                    "start_idx": start_idx,
                    "end_idx": end_idx,
                    "total_frames": total,
                    "fps": fps,
                    "prompt": sam3_prompt,
                    "threshold": sam3_threshold,
                    "masks_u8": masks_u8,
                }

                print(
                    f"{LOG_PREFIX} /h3_edit/sam3_track OK: id={track_id}, "
                    f"range=[{start_idx}:{end_idx}) ({len(masks_u8)}f)"
                )
                return {
                    "ok": True,
                    "track_id": track_id,
                    "start_idx": start_idx,
                    "end_idx": end_idx,
                    "total_frames": total,
                    "fps": fps,
                    "count": len(masks_u8),
                    "preview_masks": preview_pngs,
                }

            if use_async:
                job_id = uuid.uuid4().hex[:12]
                while len(_TRACK_JOBS) >= 8:
                    _TRACK_JOBS.pop(next(iter(_TRACK_JOBS)), None)
                job_entry = {"status": "running", "stage": "SAM 3.1: Starting...", "progress": p0}
                _TRACK_JOBS[job_id] = job_entry
                job_ref[0] = job_entry

                async def _bg_sam():
                    try:
                        res_t = await asyncio.to_thread(_do_track)
                        job_entry["result"] = _finalize_sam(res_t)
                        job_entry["progress"] = p1
                        job_entry["status"] = "done"
                    except Exception as exc:
                        traceback.print_exc()
                        job_entry["error"] = str(exc)
                        job_entry["status"] = "error"

                asyncio.create_task(_bg_sam())
                return web.json_response({"ok": True, "async": True, "job_id": job_id})

            res_t = await asyncio.to_thread(_do_track)
            return web.json_response(_finalize_sam(res_t))
        except Exception as e:
            traceback.print_exc()
            return web.json_response({"ok": False, "error": str(e)}, status=500)


    @routes.post("/h3_edit/manual_track")
    async def h3_edit_manual_track(request):
        try:
            body = await request.json()
            video_name = str(body.get("video_name", "") or "")
            trim_start = float(body.get("trim_start", 0.0) or 0.0)
            trim_end = float(body.get("trim_end", 1.0) or 1.0)
            manual_mask_png = str(body.get("manual_mask_png", "") or "")
            ref_time_sec = float(body.get("ref_time_sec", -1.0) if body.get("ref_time_sec") is not None else -1.0)
            node_id = body.get("node_id")
            p0 = _safe_float(body.get("prog_start", 0.0), default=0.0, lo=0.0, hi=1.0)
            p1 = _safe_float(body.get("prog_end", 1.0), default=1.0, lo=p0, hi=1.0)
            use_async = bool(body.get("async_job", False))

            video_path = _resolve_video_path(video_name)
            if not video_path:
                return web.json_response({"ok": False, "error": f"Video not found: {video_name}"}, status=400)
            if not manual_mask_png.strip():
                return web.json_response({"ok": False, "error": "Manual mask is empty."}, status=400)
            if cv2 is None:
                return web.json_response({"ok": False, "error": "OpenCV (cv2) is required for camera-motion manual mask tracking."}, status=500)

            job_ref = [None]

            def _emit(stage_txt: str, local_frac: float):
                val = p0 + (p1 - p0) * max(0.0, min(1.0, local_frac))
                if job_ref[0] is not None:
                    job_ref[0]["stage"] = stage_txt
                    job_ref[0]["progress"] = val
                _send_track_progress(node_id, stage_txt, val)

            def _do_manual_track():
                with torch.inference_mode():
                    return _do_manual_track_inner()

            def _do_manual_track_inner():
                _emit("Edit Mask: Loading video...", 0.05)
                f_frames, v_fps, o_w, o_h = _read_video_frames(video_path)
                tot = f_frames.shape[0]
                s_idx = max(0, min(tot - 1, int(round(max(0.0, min(0.99, trim_start)) * (tot - 1)))))
                e_idx = max(s_idx + 1, min(tot, int(round(max(trim_start + 0.01, min(1.0, trim_end)) * tot))))
                seg = f_frames[s_idx:e_idx]
                seg_len = seg.shape[0]
                if ref_time_sec >= 0.0:
                    ref_global = max(0, min(tot - 1, int(round(ref_time_sec * v_fps))))
                    ref_rel = max(0, min(seg_len - 1, ref_global - s_idx))
                else:
                    ref_rel = 0

                m_val, m_alpha = _decode_manual_mask_rgba(manual_mask_png, o_h, o_w)
                if m_val is None or m_alpha is None:
                    raise ValueError("Manual mask has no painted pixels.")

                val_bhw, alpha_bhw, max_disp = _track_manual_mask_camera_motion(
                    seg,
                    m_val,
                    m_alpha,
                    ref_idx=ref_rel,
                    progress_cb=lambda st_txt, f_val: _emit(f"Edit Mask: {st_txt}", 0.10 + 0.70 * f_val),
                )
                val_u8 = [(val_bhw[i].numpy() * 255.0).clip(0, 255).astype(np.uint8) for i in range(seg_len)]
                alpha_u8 = [(alpha_bhw[i].numpy() * 255.0).clip(0, 255).astype(np.uint8) for i in range(seg_len)]
                del f_frames, seg, val_bhw, alpha_bhw
                gc.collect()

                preview_w = min(o_w, 480)
                preview_h = max(16, int(round(o_h * (preview_w / float(max(1, o_w))))))
                p_rgba_pngs = []
                n_m = max(1, len(val_u8))
                enc_step = max(1, n_m // 8)
                for idx_m, (v_arr, a_arr) in enumerate(zip(val_u8, alpha_u8)):
                    rgba = np.stack([v_arr, v_arr, v_arr, a_arr], axis=-1)
                    pil = Image.fromarray(rgba, mode="RGBA").resize((preview_w, preview_h), Image.Resampling.BILINEAR)
                    buf = io.BytesIO()
                    pil.save(buf, format="PNG", compress_level=1)
                    p_rgba_pngs.append("data:image/png;base64," + base64.b64encode(buf.getvalue()).decode("ascii"))
                    if (idx_m + 1) % enc_step == 0 or idx_m == n_m - 1:
                        _emit(f"Edit Mask: Preview ({idx_m + 1}/{n_m}f)...", 0.80 + 0.18 * ((idx_m + 1) / float(n_m)))
                return v_fps, o_w, o_h, tot, s_idx, e_idx, ref_rel, max_disp, val_u8, alpha_u8, p_rgba_pngs

            def _finalize_manual(res_tuple):
                fps, orig_w, orig_h, total, start_idx, end_idx, ref_rel, max_disp, val_u8, alpha_u8, preview_rgba_pngs = res_tuple
                m_track_id = uuid.uuid4().hex[:12]
                m_hash = hashlib.md5(manual_mask_png.encode("utf-8", errors="ignore")).hexdigest()[:16]

                if len(_MANUAL_TRACK_CACHE) >= 4:
                    _MANUAL_TRACK_CACHE.pop(next(iter(_MANUAL_TRACK_CACHE)), None)

                _MANUAL_TRACK_CACHE[m_track_id] = {
                    "video_path": video_path,
                    "start_idx": start_idx,
                    "end_idx": end_idx,
                    "total_frames": total,
                    "fps": fps,
                    "ref_idx": ref_rel,
                    "mask_hash": m_hash,
                    "val_u8": val_u8,
                    "alpha_u8": alpha_u8,
                }

                ref_v = val_u8[ref_rel] if 0 <= ref_rel < len(val_u8) else val_u8[0]
                ref_a = alpha_u8[ref_rel] if 0 <= ref_rel < len(alpha_u8) else alpha_u8[0]
                brush_px = int(((ref_a > 127) & (ref_v > 127)).sum())
                eraser_px = int(((ref_a > 127) & (ref_v <= 127)).sum())
                print(
                    f"{LOG_PREFIX} /h3_edit/manual_track OK: id={m_track_id}, "
                    f"range=[{start_idx}:{end_idx}) ({len(val_u8)}f), ref_rel=#{ref_rel}, "
                    f"brush_px={brush_px}, eraser_px={eraser_px}, max_disp={max_disp:.1f}px"
                )
                return {
                    "ok": True,
                    "manual_track_id": m_track_id,
                    "start_idx": start_idx,
                    "end_idx": end_idx,
                    "total_frames": total,
                    "fps": fps,
                    "ref_idx": ref_rel,
                    "max_disp_px": round(float(max_disp), 1),
                    "count": len(val_u8),
                    "preview_masks": preview_rgba_pngs,
                }

            if use_async:
                job_id = uuid.uuid4().hex[:12]
                while len(_TRACK_JOBS) >= 8:
                    _TRACK_JOBS.pop(next(iter(_TRACK_JOBS)), None)
                job_entry = {"status": "running", "stage": "Edit Mask: Starting...", "progress": p0}
                _TRACK_JOBS[job_id] = job_entry
                job_ref[0] = job_entry

                async def _bg_manual():
                    try:
                        res_t = await asyncio.to_thread(_do_manual_track)
                        job_entry["result"] = _finalize_manual(res_t)
                        job_entry["progress"] = p1
                        job_entry["status"] = "done"
                    except Exception as exc:
                        traceback.print_exc()
                        job_entry["error"] = str(exc)
                        job_entry["status"] = "error"

                asyncio.create_task(_bg_manual())
                return web.json_response({"ok": True, "async": True, "job_id": job_id})

            res_t = await asyncio.to_thread(_do_manual_track)
            return web.json_response(_finalize_manual(res_t))
        except Exception as e:
            traceback.print_exc()
            return web.json_response({"ok": False, "error": str(e)}, status=500)


NODE_CLASS_MAPPINGS = {
    "ComfyUIH3Edit": ComfyUIH3Edit,
}

NODE_DISPLAY_NAME_MAPPINGS = {
    "ComfyUIH3Edit": "ComfyUI-H3-Edit",
}
