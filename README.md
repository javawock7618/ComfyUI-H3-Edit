# ComfyUI-H3-Edit

**English** | [日本語](README.ja.md)

An all-in-one **MiniMax-H3** video editing custom node for ComfyUI featuring an interactive filmstrip timeline trimmer, native **SAM 3.1** segmentation & tracking, **Manual Mask Paint (`Edit Mask`)**, built-in Edit LoRA loading, **Native Context Windows** & **RefVideo Chunk Stitch**, Pass 2 Latent Upscale, VideoDeflicker, and seamless full-video splice-back.

---

## What's New in v0.2.0

### Camera-Motion Tracking for Manual `Edit Mask` (`Manual Track`) + Frame-Accurate Preview Sync
- **Automatic Bidirectional Camera Tracking for Painted Masks (`/h3_edit/manual_track`)**:
  - Enable **`Manual Track`** (ON by default in the `Edit / Mask` tab) to automatically track manual `Brush` additions and `Eraser` carvings across camera pan, tilt, zoom, and perspective motion from the frame you painted on.
  - Uses CLAHE-enhanced grayscale, Hanning-windowed coarse phase correlation, forward-backward pyramidal Lucas-Kanade optical flow (`OPTFLOW_USE_INITIAL_FLOW`), and RANSAC partial-affine / homography estimation with premultiplied alpha warping so edges stay crisp even during fast blurry pans and dark indoor scenes.
  - Clicking **`🎬 Track`** now tracks both SAM 3.1 and manual `Edit Mask` strokes together (skipping redundant SAM 3.1 re-runs when SAM parameters are unchanged; `Shift + Click` forces full SAM re-track) and caches the result for Queue execution.
- **Real-Time Tracking Progress Bar (`h3_edit_track_progress`)**:
  - Displays live per-stage and per-frame tracking progress (`SAM 3.1` & `Edit Mask`) directly on the node's top status text and progress bar without interfering with ComfyUI's Queue execution state.
- **Frame-Accurate Video Preview Sync (`requestVideoFrameCallback`)**:
  - Switched mask overlay playback sync from ~4 Hz `timeupdate` to per-frame `requestVideoFrameCallback` (with `requestAnimationFrame` fallback) and background mask pre-decoding so tracked masks follow video playback smoothly without stutter.
- **Completion Status Bar Cleanup**:
  - Fixed a regression where ghost execution recovery re-opened ComfyUI's top progress bar at `Total: 0%` after completion.

---

## What's New in v0.1.9

### Downstream Output Auto-Recovery (`/history` `executed` Replay) & Progress Bar Hardening
- **Automatic Recovery of Dropped Downstream Video Previews**:
  - When a long-running execution drops the final WebSocket `executed` event (resulting in `0 active` with a stuck `Total: 95%` bar and empty downstream preview even though the file was saved), `ComfyUI-H3-Edit` now queries `/history/{prompt_id}` (with `/history?max_items=1` fallback) after confirming `/queue` is empty.
  - Any downstream output node (`jvX-Preview Video`, `jvX-Video Saver`, native `Save Video`, etc.) that missed its `executed` event is replayed automatically without duplicating already-received outputs.
- **Extended Encoding Wait & Progress Clear**:
  - Extended downstream encoding retry window (~60s) and ensures `executing(null)`, `progress_state`, `progress`, `execution_success`, and `status` are cleared cleanly using the resolved `prompt_id`.

---

## What's New in v0.1.8

### Auto `shift_video` Clamping (`≤ 5.0`) + Clean Pass 2 Base-Model Refine
- **Eliminates Grainy Noise on Low-Denoise / Dark Scenes (`_clamp_h3_refine_shift`)**:
  - When the upstream model uses a high video sigma shift (e.g., `shift_video = 12.0` for full-video generation) and a pass runs at low denoise (`< 0.85`, such as Pass 2 Latent Upscale or low-denoise Pass 1), `ComfyUI-H3-Edit` automatically clamps `shift_video` down to **`5.0`** on a cloned model (leaving the upstream workflow model untouched and preserving `audio_shift`).
  - Uses ComfyUI's native `MiniMaxH3SigmaShift` with read-back verification and falls back cleanly to a deep-copied `model_sampling` patch when needed.
- **Pass 2 Edit LoRA & `vfx_edit:` Prefix Separation**:
  - Pass 1 runs with the built-in Edit LoRA and `vfx_edit:` conditioning as before, then releases the Pass 1 patcher before Pass 2.
  - Pass 2 (Latent Upscale / Refine) now runs on the **clean base model (without Edit LoRA)** and encodes a **clean prompt (with the `vfx_edit:` prefix stripped)** using the base `clip`, eliminating residual Edit LoRA grain in dark areas and keeping colors natural.
  - Setting `Up Denoise = 0.00` cleanly bypasses Pass 2 KSampler and decodes the upscaled latent directly.
- **Ghost Execution Auto-Recovery & Subgraph Hardening**:
  - Automatically verifies `/queue` and clears stale ComfyUI progress bars / active node highlights if a long-running execution drops the final WebSocket completion event.
  - Hardened progress/error event matching for subgraph `parent:id` node IDs and live-graph node guards.

---

## What's New in v0.1.6

### Post-Generation Multi-Target SAM 3.1 Foreground Passthrough (`FG Passthrough`) + Blob-Level Low-Frequency Diff Gate
- **Keep Japanese Signs & Route Maps 100% Crisp While Crowds / Vehicles Pass In Front**:
  - When protecting fixed signs, station boards, or route maps with `Mask Apply = post_composite` (e.g., painting signs and enabling `Mask Invert`), entering comma-separated foreground classes in **`FG Targets`** (such as `person` or `person, car, motorcycle, cat`) runs native SAM 3.1 on the generated video right before final compositing.
  - Each target is tracked independently and unioned so any foreground object crossing in front of a protected sign automatically punches through the protection mask for those frames—**without requiring manual timeline trimming**, even for random crowds or multi-class traffic.
- **Blob-Level Low-Frequency Diff Gate (`Diff Gate`)**:
  - Compares heavily low-pass-filtered versions of the original and generated frames and evaluates the **85th-percentile difference per connected silhouette blob**.
  - **Rejects static printed poster/sign false positives**: Printed people, cars, or animals on protected posters/signs stay stationary and only suffer tiny high-frequency VAE text blur, so their entire blob is rejected and the original crisp pixels stay 100% protected.
  - **Preserves full silhouettes without holes**: Even if a white-shirt person crosses a white route map, their head, hair, limbs, or shadow belong to the same connected silhouette blob, so the whole body passes through cleanly with zero holes.
- **Tight Silhouette Feathering (`FG Blur`, default `1.5` px)**: Keeps edges smooth without leaking blurred text around the person's outline. Leave `FG Targets` empty to keep the feature completely OFF (100% backward compatible with existing workflows).
- **Tip (Motion-Blurred Crowds)**: For dense or fast-moving crowds with strong motion blur (such as time-lapse shots), setting **`FG Targets`** to **`person, crowd`** (with defaults `FG Thresh = 0.50`, `FG Blur = 1.5`, `Diff Gate = 0.08`) helps SAM 3.1 capture both sharp individuals and blurred crowd silhouettes cleanly in front of protected signs.

---

## What's New in v0.1.5

### 1. Manual Mask Paint Mode (`Edit Mask`) & SAM 3.1 Hybrid Refinement
- **Inline Paint Toolbar**: Toggle **`Edit Mask`** directly on the preview bar to draw or erase masks right over any video frame.
- **Brush & Eraser Tools**:
  - **`Brush`**: Paint custom mask regions from scratch (without needing SAM 3.1) or expand existing SAM 3.1 masks.
  - **`Eraser`**: Erase manual strokes or carve out unwanted regions directly from a SAM 3.1 preview/tracked mask.
  - **Brush Diameter (`Size`)**: Adjustable from `4` to `140` px with a zoom-compensated live cursor ring on the preview stage.
  - **Undo (`↶`) & Clear Paint (`Trash`)**: Step backward up to 20 strokes, or clear manual paint strokes while keeping your SAM 3.1 mask intact.
- **Unified Real-Time Mask Preview**: Manual paint strokes feed into the exact same live preview pipeline as SAM 3.1—supporting red translucent overlay, `Mask: ON/OFF`, `Op` (opacity), `Mask Grow`, `Mask Blur`, and `Mask Invert`.
- **Workflow Persistence**: Painted masks are automatically serialized inside the node state and restored when reloading or duplicating workflows.

### 2. RefVideo Chunk Stitch (`refvideo_no_lora` Long-Video Context)
- **Eliminates Frame-0 Repetition**: When using `Edit Mode = refvideo_no_lora` with `Enable Ctx = ON` on videos longer than `Ctx Length`, `ComfyUI-H3-Edit` now slices `ref_video_0` per H3-aligned (`17k+5` frame / `5k+2` latent) window instead of feeding the entire reference video from frame 0 into every window.
- **Anchored Continuity & Crossfade Stitching**: Carries over the overlap latent and anchors each subsequent window via `MiniMaxH3AddGuide`, then blends overlapping regions smoothly.
- **Context-Aware UI Labels**: When `refvideo_no_lora` is selected, the `Fuse Method` selector displays **`cosine-fade`**, **`linear-fade`**, and **`flat-avg`** to clearly distinguish RefVideo Chunk Stitch blending from native step-wise Context Windows (`pyramid` / `overlap-linear` / `flat`).

### 3. SAM 3.1 Threshold Input & Range Fixes
- Aligned `SAM Threshold` to `0.00–1.00` (`step 0.01`) to match native `SAM3_VideoTrack`.
- Fixed horizontal scrub dragging, click-to-select text input, and `0.0` threshold handling in `/h3_edit/sam3_preview` and `/h3_edit/sam3_track`.

---

## Key Features

- **All-in-One Smart Node UI**:
  - Compatible with both **ComfyUI Nodes 2.0 (Frontend 1.61+)** and **Classic Nodes 1.0** canvas.
  - Built-in **Collapsible I/O (`▾ I/O`)** button to hide unused sockets and save graph space without disconnecting wires.
- **Interactive Filmstrip Timeline Trimmer**:
  - Drag/drop or browse (`📂 Load Video`) MP4, MOV, or WEBM files directly into the node.
  - Visual filmstrip thumbnails with zoom (`0.5x–4.0x`), trim handles, seek slider, audio mute/volume controls, and automatic frame count preview snapped to MiniMax-H3's **`17k+5`** grid (`5, 22, 39, 56, 73, 90, 107, 124, ...`).
- **Three Built-in Editing Pipelines**:
  - `addguide_edit` *(Recommended)*: Injects the source video via `MiniMaxH3AddGuide` (`frame_idx=0`) with built-in Edit LoRA support and automatic `vfx_edit:` prompt prefixing.
  - `refvideo_no_lora`: Uses `MiniMaxH3ReferenceToVideo` without LoRA (automatically switches to **RefVideo Chunk Stitch** when longer than `Ctx Length`).
  - `latent_inpaint`: Encodes the source video directly into the AV latent and applies the spatial-temporal `noise_mask`.
- **Two-Pass Draft → Latent Upscale Pipeline**:
  - **Pass 1 (Draft)**: Samples at `auto_960` (caps long edge at 960 px) or custom scale (`0.5`–`1.0`) for fast iteration.
  - **Pass 2 (Refine)**: Upscales video latents back to original resolution via `MiniMaxH3LatentUpscaleWithModel` and refines details while preserving clean Pass 1 audio.
- **Post-Processing & Full-Video Splice-Back**:
  - Optional `VideoDeflicker` pass when `optical_flow_model` is connected.
  - `Mask Apply` modes: `post_composite` (natural lighting composite), `latent_mask`, `both`, or `off`.
  - `Output Scope`: `splice_full_video` (seamlessly splices the edited segment back into the full original video) or `edited_segment_only`.

---

## Installation

### Option 1: ComfyUI Manager / Comfy Registry
Search for **`ComfyUI-H3-Edit`** (`comfyui-h3-edit`) in ComfyUI Manager and click **Install**, then restart ComfyUI.

### Option 2: Manual Git Clone
```bash
cd ComfyUI/custom_nodes
git clone https://github.com/javawock7618/ComfyUI-H3-Edit.git
cd ComfyUI-H3-Edit
pip install -r requirements.txt
```
Restart ComfyUI after installation.

> **Note**: This node orchestrates ComfyUI's native MiniMax-H3 nodes (`MiniMaxH3ReferenceToVideo`, `MiniMaxH3AddGuide`, `MiniMaxH3LatentUpscaleWithModel`, `EmptyMiniMaxH3LatentAV`) and native SAM 3.1 nodes (`SAM3_VideoTrack`, `SAM3_TrackToMask`). Make sure your ComfyUI installation is up to date.

---

## Node Inputs & Outputs

### Required Sockets
| Socket | Type | Description |
| :--- | :--- | :--- |
| `model` | `MODEL` | MiniMax-H3 base diffusion model. |
| `clip` | `CLIP` | MiniMax-H3 text encoder. |
| `vae_video` | `VAE` | MiniMax-H3 Video VAE. |
| `vae_audio` | `VAE` | MiniMax-H3 Audio VAE. |

### Optional Sockets
| Socket | Type | Description |
| :--- | :--- | :--- |
| `prompt_input` | `STRING` | External prompt override (disables the built-in Edit Prompt box while connected). |
| `latent_upscale_model` | `LATENT_UPSCALE_MODEL` | MiniMax-H3 latent upscale model for Pass 2 high-res refinement. |
| `optical_flow_model` | `*` | Optical flow model for `VideoDeflicker` (auto-skipped if unconnected). |

### Outputs
| Output | Type | Description |
| :--- | :--- | :--- |
| `images` | `IMAGE` | Full video with the edited segment spliced back (or edited segment only, depending on `Output Scope`). |
| `audio` | `AUDIO` | Original video audio, H3-generated audio, or `None` when muted. |
| `mask` | `MASK` | Processed mask sequence aligned to the output frames. |
| `edited_segment` | `IMAGE` | The edited trimmed segment only (before splicing into the full video). |
| `fps` | `FLOAT` | Source video frame rate. |

---

## UI Settings Reference

### 1. `Edit / Mask` Tab
- **Edit Mode**: `addguide_edit` / `refvideo_no_lora` / `latent_inpaint`
- **Edit LoRA & LoRA Str**: Built-in LoRA selector and strength (`0.00–2.00`, active in `addguide_edit`).
- **CodecOPSD & OPSD LoRA**: Optional bridge to official `ComfyUI-CodecOPSD` (active only when `Edit Mode = refvideo_no_lora` and the official node is installed; auto-skipped in `addguide_edit` / `latent_inpaint` and Pass 2).
- **SAM 3.1 Ckpt & SAM Threshold**: Native SAM 3.1 checkpoint and detection score threshold (`0.00–1.00`).
- **Mask Apply**: `post_composite` / `latent_mask` / `both` / `off`
- **Mask Grow / Mask Blur / Mask Invert**: Live morphological expansion/shrinkage (`-64` to `+64` px), Gaussian edge feathering (`0.0–64.0`), and mask inversion.
- **FG Targets / FG Thresh / FG Blur / Diff Gate**: Post-generation multi-target SAM 3.1 foreground passthrough (`person, car, motorcycle, cat`, etc.), detection threshold (`0.00–1.00`), tight silhouette blur (`0.0–16.0` px), and blob-level low-frequency diff gate (`0.00–0.50`, `0.00` = OFF).

### 2. `Sampler / Ctx` Tab
- **Draft Scale**: `auto_960` / `0.5` / `0.67` / `0.75` / `1.0`
- **Sampler / Scheduler / Steps / CFG / Denoise / Seed**: Pass 1 sampling controls with randomize/fixed toggle.
- **Enable Ctx / Ctx Length / Ctx Overlap / Fuse Method / FreeNoise**:
  - Uses ComfyUI native `STATIC_STANDARD` (`dim=2`) Context Windows for `addguide_edit`, `latent_inpaint`, and Pass 2 Refine.
  - Uses **RefVideo Chunk Stitch** (`cosine-fade` / `linear-fade` / `flat-avg`) for long `refvideo_no_lora` segments.

### 3. `Up / Out` Tab
- **Latent Upscale / Up Steps / Up Denoise**: Pass 2 latent upscaling and refinement settings.
- **Deflicker / Deflicker Str**: Temporal deflickering strength (`0.00–1.00`).
- **Audio Mode**: `keep_original` / `generated_h3` / `mute`
- **Output Scope**: `splice_full_video` / `edited_segment_only`
- **Snap 17k+5**: Automatically pads trimmed segments to MiniMax-H3's `17k+5` frame grid during generation and trims back cleanly afterward.

---

## Changelog

- **v0.2.14**
  - **Optional CodecOPSD Bridge (`refvideo_no_lora` mode only)**: Added dynamic lookup bridge (`enable_codecopsd` / `codecopsd_lora` + `GET /h3_edit/codecopsd_status`) to official `ComfyUI-CodecOPSD` (`CodecOPSDRef2VAEncode` + `CodecOPSDLoRA`, V3 `io.Autogrow` & V1.5 `lora_scope="auto"` / `picture_size="Official setting"` supported) for Pass 1 reference-video token pruning in both single-pass and long-video `RefVideo Chunk Stitch` paths.
  - Automatically disabled and greyed out in `addguide_edit` / `latent_inpaint` modes (and when `ComfyUI-CodecOPSD` is not installed), safely skipped in Pass 2, and cleanly released via `_release_cloned_patcher()` with automatic fallback to standard `refvideo_no_lora` on error.
- **v0.2.13**
  - **Proportional Overlap Scaling in Pass 2 VRAM Guard (`_calc_pass2_guard_overlap`)**: When the Pass 2 VRAM guard caps `context_length` on 16–24 GB GPUs at high resolution (e.g. `124f -> 90f` or `73f`), automatically scales `context_overlap` down to ~1/3 of the guarded window length on H3's `17k + 5` grid (`90f -> 22f`, `73f -> 22f`, `107f -> 39f`). Cuts 30s FHD Pass 2 from **14 → 11 windows** on 24 GB GPUs (**20 → 14 windows** on 16 GB GPUs).
  - **Phase-Boundary Model Unload (`_unload_models_for_phase`)**: Unloads staged Qwen3-VL / VAE models after Pass 1 conditioning and unloads DiT before FHD VAE decoding to prevent Dynamic VRAM staging from spilling into shared GPU memory and system RAM.
- **v0.2.12**
  - **2–3× faster Pass 2 (`Latent Upscale`)**: Pre-built Pass 2 clean conditioning (with `minimax_refs` stripped and CPU-offloaded) while CLIP is warm before Pass 1, eliminating Qwen3-VL CLIP reload and MiniMax-H3 VRAM eviction between Pass 1 and Pass 2.
  - Switched Pass 2 context splitting to sequential **Chained Context Windows (`_sample_pass2_chained_ccw`)** matching `ComfyUI-H3-Context-Chain`, and added a `BasicGuider` + `SamplerCustomAdvanced` fast path when `cfg == 1.0`.
- **v0.2.11**
  - Fixed Pass 2 (`Latent Upscale`) VRAM spillover and slowdowns by cleanly unloading temporary cloned `ModelPatcher` instances (`_release_cloned_patcher`) and freeing Pass 1 latents/conditionings before Pass 2 sampling.
  - Eliminated full-video `float32` memory spikes via pre-allocated `torch.empty` buffers, in-place scaling/splicing, zero-copy full-range passthrough, and explicit `del` + `gc.collect()` at phase boundaries.
- **v0.2.10**
  - Fixed `RuntimeError: Inference tensors do not track version counter` when running SAM 3.1 `🎯 Preview` (`/h3_edit/sam3_preview`) or `🎬 Track` (`/h3_edit/sam3_track`) from HTTP worker threads after a Queue run: wrapped `_load_sam3_checkpoint()`, `_run_native_sam3_track()`, and HTTP preview/track workers in `torch.inference_mode()`, returning clean non-inference CPU mask tensors.
- **v0.2.9**
  - Fixed white mosaic/noise artifacts in `latent_inpaint` mode when no reference images are loaded: Pass 1 now always builds native MiniMax-H3 conditioning and base AV latent via `MiniMaxH3ReferenceToVideo` even with 0 reference images (matching `addguide_edit` behavior) instead of falling back to raw `CLIPTextEncode`.
- **v0.2.8**
  - Fixed `latent_inpaint` blurry/noisy mask artifacts in `nodes.py`: replaced `trilinear` latent mask downsampling with `adaptive_max_pool3d` + hard binary (`0/1`) thresholding (`_build_h3_latent_binary_mask`), pinned unmasked Pass 2 background latents to clean full-res source VAE latents, replaced zero temporal padding with edge-frame repetition (`_encode_video_to_h3_latent`), and automatically stripped the `vfx_edit:` prefix in non-AddGuide modes.
  - Added automatic recommended `Mask Apply` selection when switching `Edit Mode` (`latent_inpaint` → `both`, `addguide_edit` / `refvideo_no_lora` → `post_composite`) while preserving saved workflow values on reload.
  - Added a dynamic color-coded **Mode TIPS** box directly below `Edit Mode` in the `Edit / Mask` tab explaining each mode's strengths and recommended settings.
- **v0.2.7**
  - Replaced the external `ref_image` input socket with a built-in Bridge-style **Reference Images (`Pic 1`–`Pic 4`)** 4-slot UI strip supporting click upload, multi-file drag & drop, per-slot/all clear, and drag-to-reorder swapping, persisted in workflow state.
  - Passed all loaded built-in reference images (`ref_image_0`–`ref_image_3`, EXIF-oriented) to `MiniMaxH3ReferenceToVideo` across all 3 modes (`addguide_edit`, `refvideo_no_lora`, `latent_inpaint`) in both Pass 1 and Pass 2.
  - Added responsive node-resize scaling for the filmstrip timeline, reference image slots (`object-fit: contain`), and `Edit Prompt` box (double-click header to reset height) with debounced filmstrip redrawing.
- **v0.2.6**
  - Improved timeline trim readout in `web/h3_edit.js` to display the trimmed duration first (`Trim: 6.57s (1.01s–7.58s, 158f)`), only showing `→snapped` when `Snap 17k+5` is ON and actually adds padding, and immediately updating when toggling `Snap 17k+5`.
- **v0.2.5**
  - Accelerated backend `Mask Grow` / `Mask Blur` post-processing (`_postprocess_mask_tensor`) using OpenCV `cv2.dilate`/`cv2.erode` (`BORDER_REPLICATE`, bit-exact with `F.max_pool2d` and 40–200× faster on 200f 1080p clips) with separable 1D `F.max_pool2d` fallback.
  - Added `19%` mask post-processing progress updates and `SAM 3.1 track cache hit` console logging to prevent perceived stalls at `14%` during long-clip queue execution.
- **v0.2.4**
  - Converted `/h3_edit/sam3_track` and `/h3_edit/manual_track` to non-blocking async background jobs (`GET /h3_edit/track_job/{job_id}` polling via native `fetch`) so long-clip tracking (e.g. 200+ frames) never hits `api.fetchApi()` request timeouts (`Err: Fetch timeout`).
  - Moved preview mask PNG encoding into the worker thread with fast `compress_level=1`, added `isTrackingNow` guard to `onTrackProgress`, and added timeout protection to `waitImageReady()` so the tracking progress bar always finishes cleanly at `100%`.
- **v0.2.3**
  - Replaced the placeholder brightness-bias `Mask Grow` preview in `web/h3_edit.js` with true 2D morphological dilation/erosion (`applyFractionalMorph2D`) matching backend `F.max_pool2d` behavior.
  - Aligned preview mask pipeline order (`Grow -> Blur (sigma = blur * 0.5) -> Invert`) with `nodes.py` and increased static preview resolution up to `480px` for accurate boundary inspection.
- **v0.2.2**
  - Preserved `MiniMaxH3ReferenceToVideo` conditioning (`minimax_refs`: Pass 1 `ref_video_0` + optional `ref_image_0`) during Pass 2 Latent Upscale / Refine so facial identity remains consistent across upscaling, while keeping the clean base model (Edit LoRA & `vfx_edit:` detached) and `shift_video <= 5.0` clamp.
  - Applied spatial-temporal `noise_mask` to Pass 2 latents when `Mask Apply` is `latent_mask` / `both` (or `latent_inpaint`).
- **v0.2.1**
  - Added 1-frame step back (`◀|`) / step forward (`|▶`) buttons (`Shift + Click` for ±5f), frame-accurate `[IN` / `OUT]` trim-snap buttons, frame-number readout (`#frame`), and highlighted cyan play button (`▶`) on the timeline bar.
  - Added Pinia `execution` store stale-job detection and cleanup (after verifying `/queue` is empty) so ComfyUI's top progress bar (`Total: 0%`) and cancel button clear reliably after long runs.
- **v0.2.0**
  - Added bidirectional camera-motion tracking for manual `Edit Mask` (`Brush` & `Eraser`) strokes (`Manual Track` toggle & `/h3_edit/manual_track` endpoint) with CLAHE + Hanning phase-correlation seeded LK optical flow + RANSAC partial-affine/homography and premultiplied alpha warping.
  - Added real-time tracking progress reporting (`h3_edit_track_progress`) on the node's top bar and progress bar, plus SAM cache reuse when re-tracking manual edits.
  - Upgraded mask preview playback to frame-accurate `requestVideoFrameCallback` sync with background frame pre-decoding for stutter-free tracking playback.
  - Fixed ComfyUI top progress bar staying open at `Total: 0%` after ghost execution recovery.
- **v0.1.9**
  - Added `/history` `executed` output replay to automatically restore dropped downstream video previews (`jvX-Preview Video`, `jvX-Video Saver`, `Save Video`, etc.) after long-running executions.
  - Hardened stuck progress bar recovery (`Total: 95%` / `0 active`) with resolved `prompt_id` cleanup and extended downstream encoding wait (~60s).
- **v0.1.8**
  - Added automatic `shift_video` clamping (`≤ 5.0`) for low-denoise sampling (`< 0.85`) without mutating the upstream workflow model, eliminating grainy dark-scene noise during Pass 2 Latent Upscale / Refine.
  - Detached built-in Edit LoRA and stripped the `vfx_edit:` prompt prefix during Pass 2 refine so refinement runs on the clean base model.
  - Added clean `Up Denoise = 0.00` Pass 2 sampler bypass, subgraph `parent:id` progress matching, and live-graph event guards.
- **v0.1.7**
  - Added ghost execution auto-recovery (verifying `/queue` and clearing stale ComfyUI progress bars / node highlight borders if long-run completion events are dropped).
- **v0.1.6**
  - Added **Post-Generation Multi-Target SAM 3.1 Foreground Passthrough (`FG Passthrough`)** with comma-separated multi-class tracking (`person, car, motorcycle, cat`, etc.) and **Blob-Level Low-Frequency Diff Gate** (`Diff Gate`) to let random crowds/vehicles pass cleanly in front of protected Japanese signs/maps while suppressing static poster false positives.
- **v0.1.5**
  - Added **Manual Mask Paint Mode (`Edit Mask`)** with `Brush`, `Eraser`, `Size`, `Undo`, and `Clear` tools, supporting both standalone painting and SAM 3.1 mask refinement.
  - Added **RefVideo Chunk Stitch** for long `refvideo_no_lora` segments to prevent frame-0 repetition across context windows, with dynamic UI labels (`cosine-fade` / `linear-fade` / `flat-avg`).
  - Fixed `SAM Threshold` number box scrubbing, text selection, and `0.0` threshold handling.
- **v0.1.3 – v0.1.4**
  - Improved custom number box pointer capture and mask overlay rendering performance.
- **v0.1.2**
  - Fixed `Mask Invert` behavior when no SAM target is active, isolated HTTP SAM preview progress from node UI progress bars, and hardened Nodes 2.0 I/O collapse & Ctrl+C duplication safety.
- **v0.1.0**
  - Initial release of `ComfyUI-H3-Edit`.
