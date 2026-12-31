import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";

const EXT_NAME = "ComfyUI.H3Edit";
const TARGET_NODE = "ComfyUIH3Edit";
const PROP_KEY = "h3EditState";
const STYLE_ID = "h3ed-smart-ui-style-v21";

const HIDDEN_WIDGET_NAMES = [
    "edit_mode",
    "vfx_lora_name",
    "vfx_lora_strength",
    "sam3_checkpoint",
    "sam3_prompt",
    "sam3_threshold",
    "mask_apply_mode",
    "mask_grow",
    "mask_blur",
    "mask_invert",
    "draft_scale",
    "sampler_name",
    "scheduler",
    "steps",
    "cfg",
    "denoise",
    "noise_seed",
    "control_after_generate",
    "enable_context_windows",
    "context_length",
    "context_overlap",
    "context_fuse_method",
    "context_freenoise",
    "enable_latent_upscale",
    "upscale_steps",
    "upscale_denoise",
    "enable_deflicker",
    "deflicker_strength",
    "audio_mode",
    "output_scope",
    "snap_17k5",
    "prompt",
    "edit_state",
    "fg_passthrough_prompt",
    "fg_passthrough_threshold",
    "fg_passthrough_blur",
    "fg_diff_gate",
    "manual_mask_track",
    "enable_codecopsd",
    "codecopsd_lora",
];

let _h3edOpsdStatus = { loaded: false, available: false, loras: [], default_lora: "" };
let _h3edOpsdPromise = null;

function fetchH3EditCodecOpsdStatusOnce(onUpdate) {
    if (_h3edOpsdStatus.loaded) {
        onUpdate?.(_h3edOpsdStatus);
        return;
    }
    if (!_h3edOpsdPromise) {
        _h3edOpsdPromise = (async () => {
            try {
                const resp = await api.fetchApi("/h3_edit/codecopsd_status");
                if (resp && resp.ok) {
                    const data = await resp.json();
                    _h3edOpsdStatus = {
                        loaded: true,
                        available: Boolean(data?.available),
                        loras: Array.isArray(data?.loras) ? data.loras.map(String) : [],
                        default_lora: typeof data?.default_lora === "string" ? data.default_lora : "",
                    };
                    return _h3edOpsdStatus;
                }
            } catch (_) {}
            _h3edOpsdStatus = { loaded: true, available: false, loras: [], default_lora: "" };
            return _h3edOpsdStatus;
        })();
    }
    _h3edOpsdPromise.then((st) => onUpdate?.(st));
}

function isVueNodesMode() {
    return Boolean(window.LiteGraph?.vueNodesMode);
}

function isLiveGraphNode(node) {
    if (!node || !node.graph || node.id == null) return false;
    try {
        return node.graph.getNodeById?.(node.id) === node;
    } catch {
        return false;
    }
}

function isInputConnected(node, inputName) {
    if (!node || !Array.isArray(node.inputs)) return false;
    const slot = node.inputs.find((inp) => inp && inp.name === inputName);
    return Boolean(slot && slot.link != null);
}

function cleanseAuxNullProps(node) {
    if (!node?.properties) return;
    for (const k of ["aux_id", "cnr_id", "ver"]) {
        if (node.properties[k] === null) delete node.properties[k];
    }
}

function injectStylesOnce() {
    if (document.getElementById(STYLE_ID)) return;
    const st = document.createElement("style");
    st.id = STYLE_ID;
    st.textContent = `
        /* =====================================================================
           Nodes 2.0 (Frontend 1.61+) ONLY:
           Exact core_ui.js :has() flex/grid stretch rules so .h3ed-root anchors
           flush to the top of .lg-node-widgets and stretches cleanly on resize.
           ===================================================================== */
        :has(> .lg-node-widgets > .lg-node-widget .h3ed-root) {
            min-height: 0px !important;
        }
        .lg-node-widgets:has(.h3ed-root) {
            flex: 1 1 0% !important;
            min-height: 0px !important;
            width: 100% !important;
            display: flex !important;
            flex-direction: column !important;
            justify-content: flex-start !important;
            gap: 0px !important;
            row-gap: 0px !important;
            margin-top: 0px !important;
            padding-top: 0px !important;
        }
        /* Hide every hidden native widget row (including multiline prompt wrapper) inside this node's .lg-node-widgets */
        .lg-node-widgets:has(.h3ed-root) > :not(:has(.h3ed-root)) {
            display: none !important;
            height: 0px !important;
            min-height: 0px !important;
            flex: 0 0 0px !important;
            margin: 0px !important;
            padding: 0px !important;
        }
        .lg-node-widget:has(.h3ed-root) {
            flex: 1 1 0% !important;
            height: auto !important;
            min-height: 0px !important;
            width: 100% !important;
            max-width: 100% !important;
            align-self: stretch !important;
            align-items: stretch !important;
            grid-template-rows: minmax(0px, 1fr) !important;
            overflow: hidden !important;
            margin-top: 0px !important;
            margin-bottom: 0px !important;
        }
        .lg-node-widget:has(.h3ed-root) > :has(.h3ed-root) {
            align-self: stretch !important;
            height: 100% !important;
            min-height: 0px !important;
            width: 100% !important;
            grid-template-rows: minmax(0px, 1fr) !important;
        }
        .lg-node-widget:has(.h3ed-root) > :has(.h3ed-root) > :has(.h3ed-root) {
            height: 100% !important;
            min-height: 0px !important;
            width: 100% !important;
            min-width: 0px !important;
            align-self: stretch !important;
        }
        .lg-node-widget .h3ed-root {
            height: 100% !important;
            max-height: 100% !important;
            min-height: 0px !important;
            width: 100% !important;
            box-sizing: border-box !important;
        }

        .h3ed-root {
            box-sizing: border-box;
            width: 100%;
            height: 100%;
            min-width: 0;
            min-height: 0;
            flex: 1 1 auto;
            display: flex;
            flex-direction: column;
            gap: 6px;
            padding: 7px;
            background: #12161e;
            color: #dce4f2;
            border: 1px solid #263042;
            border-radius: 6px;
            font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
            font-size: 11px;
            user-select: none;
            overflow: hidden;
        }
        .h3ed-topbar {
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 6px;
            padding: 4px 7px;
            background: #1a212e;
            border: 1px solid #2a3548;
            border-radius: 5px;
            flex-shrink: 0;
            min-width: 0;
        }
        .h3ed-main {
            flex: 1 1 auto;
            min-height: 0;
            min-width: 0;
            display: grid;
            grid-template-columns: minmax(0, 1fr) clamp(235px, 34%, 290px);
            gap: 7px;
            overflow: hidden;
        }
        .h3ed-left {
            display: flex;
            flex-direction: column;
            gap: 5px;
            min-width: 0;
            min-height: 0;
        }
        .h3ed-right {
            display: flex;
            flex-direction: column;
            min-width: 0;
            min-height: 0;
            background: #171d29;
            border: 1px solid #263144;
            border-radius: 5px;
            overflow: hidden;
        }
        /* Folder tabs */
        .h3ed-tabstrip {
            display: flex;
            align-items: flex-end;
            gap: 2px;
            padding: 4px 5px 0 5px;
            background: #111620;
            border-bottom: 1px solid #2a364b;
            flex-shrink: 0;
        }
        .h3ed-tab {
            flex: 1 1 0;
            padding: 5px 4px 4px 4px;
            background: #141a25;
            color: #7e92ae;
            border: 1px solid transparent;
            border-bottom: none;
            border-radius: 5px 5px 0 0;
            font-size: 10px;
            font-weight: 600;
            cursor: pointer;
            text-align: center;
            position: relative;
            top: 1px;
            white-space: nowrap;
            overflow: hidden;
            text-overflow: ellipsis;
            transition: color 0.12s, background 0.12s;
        }
        .h3ed-tab:hover {
            color: #cbd5e1;
            background: #1a2230;
        }
        .h3ed-tab.active {
            background: #171d29;
            color: #e0f2fe;
            border-color: #2a364b;
            border-top: 2px solid #38bdf8;
            padding-top: 4px;
            z-index: 2;
        }
        .h3ed-pane {
            flex: 1 1 auto;
            min-height: 0;
            overflow-y: auto;
            display: none;
            flex-direction: column;
            gap: 5px;
            padding: 7px 7px 6px 7px;
        }
        .h3ed-pane.active { display: flex; }
        .h3ed-row {
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 6px;
            min-height: 23px;
            min-width: 0;
        }
        .h3ed-row.dimmed { opacity: 0.45; }
        .h3ed-lbl {
            color: #9fb2cc;
            font-size: 10px;
            white-space: nowrap;
            overflow: hidden;
            text-overflow: ellipsis;
            flex: 0 1 auto;
        }
        .h3ed-div {
            height: 1px;
            background: #253042;
            margin: 2px 0;
            flex-shrink: 0;
        }
        .h3ed-sec-title {
            font-size: 9.5px;
            font-weight: 700;
            text-transform: uppercase;
            letter-spacing: 0.04em;
            color: #6482a8;
            margin-top: 1px;
        }
        .h3ed-select {
            width: 140px;
            max-width: 58%;
            height: 22px;
            background: #0d1118;
            color: #e2e8f0;
            border: 1px solid #2c384e;
            border-radius: 4px;
            padding: 0 5px;
            font-size: 10px;
            outline: none;
        }
        .h3ed-select:focus { border-color: #38bdf8; }
        .h3ed-text-inp {
            width: 140px;
            max-width: 58%;
            height: 22px;
            box-sizing: border-box;
            background: #0d1118;
            color: #e2e8f0;
            border: 1px solid #2c384e;
            border-radius: 4px;
            padding: 0 6px;
            font-size: 10px;
            outline: none;
            user-select: text;
            -webkit-user-select: text;
        }
        .h3ed-text-inp:focus { border-color: #38bdf8; }
        .h3ed-num-box {
            display: flex;
            align-items: stretch;
            width: 108px;
            height: 22px;
            background: #0d1118;
            border: 1px solid #2c384e;
            border-radius: 4px;
            overflow: hidden;
            flex-shrink: 0;
            touch-action: none;
        }
        .h3ed-num-box:focus-within { border-color: #38bdf8; }
        .h3ed-num-inp {
            flex: 1 1 auto;
            min-width: 0;
            width: 100%;
            background: transparent;
            color: #f1f5f9;
            border: none;
            padding: 0 5px;
            font-size: 10.5px;
            text-align: right;
            outline: none;
            cursor: ew-resize;
            touch-action: none;
            user-select: text;
            -webkit-user-select: text;
        }
        .h3ed-num-inp:focus { cursor: text; }
        .h3ed-num-arrows {
            display: flex;
            flex-direction: column;
            width: 16px;
            border-left: 1px solid #253042;
            background: #161d29;
        }
        .h3ed-num-arrow {
            flex: 1;
            display: flex;
            align-items: center;
            justify-content: center;
            font-size: 7px;
            color: #94a3b8;
            cursor: pointer;
            line-height: 1;
        }
        .h3ed-num-arrow:hover { background: #263349; color: #fff; }
        .h3ed-btn {
            padding: 2px 7px;
            background: #202a3b;
            color: #d6e2f5;
            border: 1px solid #32415c;
            border-radius: 4px;
            cursor: pointer;
            font-size: 10px;
            white-space: nowrap;
        }
        .h3ed-btn-ico {
            display: inline-flex;
            align-items: center;
            justify-content: center;
            gap: 3px;
            line-height: 1.2;
            min-height: 20px;
            box-sizing: border-box;
        }
        .h3ed-btn:hover { background: #2b3950; }
        .h3ed-btn.h3ed-play-btn { background: #4cc9f0; border-color: #4cc9f0; color: #0b0e14; font-weight: 700; }
        .h3ed-btn.h3ed-play-btn:hover { background: #72d6f5; border-color: #72d6f5; color: #0b0e14; }
        .h3ed-btn:disabled { opacity: 0.5; cursor: not-allowed; }
        .h3ed-io-btn {
            padding: 3px 7px;
            background: #1d283b;
            color: #7dd3fc;
            border: 1px solid #38bdf8;
            border-radius: 4px;
            cursor: pointer;
            font-size: 10px;
            font-weight: 700;
            white-space: nowrap;
            flex-shrink: 0;
        }
        .h3ed-io-btn:hover { background: #263852; color: #fff; }
        .h3ed-chk {
            width: 14px;
            height: 14px;
            accent-color: #38bdf8;
            cursor: pointer;
            margin: 0;
        }
        .h3ed-prompt-ta {
            width: 100%;
            box-sizing: border-box;
            min-height: 38px;
            max-height: 220px;
            height: var(--h3ed-prompt-h, 58px);
            resize: vertical;
            background: #0d1118;
            color: #e2e8f0;
            border: 1px solid #2c384e;
            border-radius: 4px;
            padding: 5px 6px;
            font-family: inherit;
            font-size: 11px;
            line-height: 1.35;
            outline: none;
            user-select: text;
        }
        .h3ed-prompt-ta:focus { border-color: #38bdf8; }
        .h3ed-prompt-ta.linked {
            opacity: 0.45;
            background: #0a0d12;
            color: #64748b;
            border-style: dashed;
            border-color: #334155;
            cursor: not-allowed;
        }
        .h3ed-prompt-badge-linked {
            color: #4ade80 !important;
            font-weight: 600;
        }
        .h3ed-seed-wrap {
            display: flex;
            align-items: center;
            gap: 4px;
        }
        .h3ed-seed-inp {
            width: 82px;
            height: 22px;
            background: #0d1118;
            color: #f1f5f9;
            border: 1px solid #2c384e;
            border-radius: 4px;
            padding: 0 5px;
            font-size: 10.5px;
            font-variant-numeric: tabular-nums;
            text-align: right;
            outline: none;
            user-select: text;
        }
        .h3ed-seed-inp:focus { border-color: #38bdf8; }
        .h3ed-seed-btn {
            width: 24px;
            height: 22px;
            display: inline-flex;
            align-items: center;
            justify-content: center;
            background: #202a3b;
            color: #94a3b8;
            border: 1px solid #32415c;
            border-radius: 4px;
            cursor: pointer;
            padding: 0;
        }
        .h3ed-seed-btn:hover { background: #2b3950; color: #e2e8f0; }
        .h3ed-seed-btn.rand {
            background: #173452;
            color: #38bdf8;
            border-color: #38bdf8;
        }
        .h3ed-btn.active-paint {
            background: #be123c;
            border-color: #fb7185;
            color: #fff;
            font-weight: 600;
        }
        .h3ed-btn.active-tool {
            background: #1d4ed8;
            border-color: #60a5fa;
            color: #fff;
            font-weight: 600;
        }
        /* Built-in Reference Images 4-slot strip (Bridge-style) */
        .h3ed-ref-sec {
            display: flex;
            flex-direction: column;
            gap: 3px;
            padding: 4px 6px 5px 6px;
            background: #171d29;
            border: 1px solid #263144;
            border-radius: 5px;
            flex-shrink: 0;
        }
        .h3ed-ref-head {
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 6px;
            font-size: 9.5px;
            color: #9fb2cc;
        }
        .h3ed-ref-grid {
            display: grid;
            grid-template-columns: repeat(4, minmax(0, 1fr));
            gap: 5px;
        }
        .h3ed-ref-slot {
            position: relative;
            height: var(--h3ed-ref-h, 56px);
            background: #0b0f16;
            border: 1px dashed #32415c;
            border-radius: 4px;
            overflow: hidden;
            cursor: pointer;
            display: flex;
            align-items: center;
            justify-content: center;
            transition: border-color 0.12s, background 0.12s;
        }
        .h3ed-ref-slot:hover {
            border-color: #38bdf8;
            background: #111827;
        }
        .h3ed-ref-slot.has-img {
            border-style: solid;
            border-color: #2f4362;
            cursor: grab;
        }
        .h3ed-ref-slot.has-img:active {
            cursor: grabbing;
        }
        .h3ed-ref-slot.dragging {
            opacity: 0.35;
            border-style: dashed;
            border-color: #38bdf8;
        }
        .h3ed-ref-slot.drag-over {
            border-style: solid;
            border-color: #38bdf8;
            background: #14253b;
            box-shadow: inset 0 0 0 1px #38bdf8;
        }
        .h3ed-ref-thumb {
            width: 100%;
            height: 100%;
            object-fit: contain;
            display: block;
            pointer-events: none;
        }
        .h3ed-ref-empty {
            color: #64748b;
            font-size: 9.5px;
            text-align: center;
            pointer-events: none;
            padding: 0 3px;
            white-space: nowrap;
            overflow: hidden;
            text-overflow: ellipsis;
        }
        .h3ed-ref-badge {
            position: absolute;
            left: 3px;
            top: 2px;
            padding: 0 4px;
            border-radius: 3px;
            background: rgba(11, 15, 22, 0.82);
            color: #7dd3fc;
            font-size: 8.5px;
            font-weight: 700;
            line-height: 13px;
            pointer-events: none;
        }
        .h3ed-ref-clr {
            position: absolute;
            right: 2px;
            top: 2px;
            width: 15px;
            height: 15px;
            border-radius: 3px;
            border: none;
            background: rgba(15, 23, 42, 0.85);
            color: #f87171;
            font-size: 9px;
            line-height: 1;
            cursor: pointer;
            display: none;
            align-items: center;
            justify-content: center;
            padding: 0;
        }
        .h3ed-ref-slot.has-img .h3ed-ref-clr {
            display: flex;
        }
        .h3ed-ref-clr:hover {
            background: #be123c;
            color: #fff;
        }
        .h3ed-mode-tip {
            display: flex;
            flex-direction: column;
            gap: 2px;
            padding: 4px 6px;
            background: #111827;
            border: 1px solid #243247;
            border-left: 2.5px solid #38bdf8;
            border-radius: 4px;
            font-size: 9.5px;
            line-height: 1.35;
            color: #9fb2cc;
            flex-shrink: 0;
        }
        .h3ed-mode-tip-title {
            color: #7dd3fc;
            font-weight: 700;
            font-size: 9.5px;
        }
        .h3ed-mode-tip.mode-refvideo {
            border-left-color: #a78bfa;
        }
        .h3ed-mode-tip.mode-refvideo .h3ed-mode-tip-title {
            color: #c4b5fd;
        }
        .h3ed-mode-tip.mode-inpaint {
            border-left-color: #f59e0b;
        }
        .h3ed-mode-tip.mode-inpaint .h3ed-mode-tip-title {
            color: #fcd34d;
        }
    `;
    document.head.appendChild(st);
}

function _morph1DDeque(src, length, stride, offset, r, isDilate, dst, dstStride, dstOffset, dqIdx, dqVal) {
    let head = 0;
    let tail = 0;
    const initEnd = Math.min(length - 1, r);
    for (let i = 0; i <= initEnd; i++) {
        const v = src[offset + i * stride];
        if (isDilate) {
            while (tail > head && dqVal[tail - 1] <= v) tail--;
        } else {
            while (tail > head && dqVal[tail - 1] >= v) tail--;
        }
        dqIdx[tail] = i;
        dqVal[tail] = v;
        tail++;
    }
    for (let x = 0; x < length; x++) {
        if (x > 0) {
            const addI = x + r;
            if (addI < length) {
                const v = src[offset + addI * stride];
                if (isDilate) {
                    while (tail > head && dqVal[tail - 1] <= v) tail--;
                } else {
                    while (tail > head && dqVal[tail - 1] >= v) tail--;
                }
                dqIdx[tail] = addI;
                dqVal[tail] = v;
                tail++;
            }
            const minI = x - r;
            while (tail > head && dqIdx[head] < minI) head++;
        }
        dst[dstOffset + x * dstStride] = dqVal[head];
    }
}

function _morphGray2D(src, w, h, r, isDilate) {
    if (r <= 0) return src;
    const n = w * h;
    const tmp = new Uint8Array(n);
    const out = new Uint8Array(n);
    const maxLen = Math.max(w, h);
    const dqIdx = new Int32Array(maxLen);
    const dqVal = new Uint8Array(maxLen);
    for (let y = 0; y < h; y++) {
        const off = y * w;
        _morph1DDeque(src, w, 1, off, r, isDilate, tmp, 1, off, dqIdx, dqVal);
    }
    for (let x = 0; x < w; x++) {
        _morph1DDeque(tmp, h, w, x, r, isDilate, out, w, x, dqIdx, dqVal);
    }
    return out;
}

function applyFractionalMorph2D(src, w, h, signedRadius) {
    const absR = Math.abs(signedRadius);
    if (absR <= 0.01) return src;
    const isDilate = signedRadius > 0;
    const r0 = Math.floor(absR);
    const r1 = Math.ceil(absR);
    const frac = absR - r0;
    const m0 = r0 > 0 ? _morphGray2D(src, w, h, r0, isDilate) : src;
    if (frac <= 0.01 || r0 === r1) return m0;
    const m1 = _morphGray2D(src, w, h, r1, isDilate);
    const n = w * h;
    const out = new Uint8Array(n);
    const invF = 1.0 - frac;
    for (let i = 0; i < n; i++) {
        out[i] = Math.round(m0[i] * invF + m1[i] * frac);
    }
    return out;
}

function clamp(v, lo, hi) {
    return Math.max(lo, Math.min(hi, v));
}

function rollSeed32() {
    return Math.floor(100000000 + Math.random() * 2047483647);
}

function defaultState() {
    return {
        videoName: "",
        videoDuration: 0,
        videoWidth: 0,
        videoHeight: 0,
        fps: 24,
        trimStart: 0.0,
        trimEnd: 1.0,
        filmstripOn: true,
        filmstripZoom: 1.0,
        overlayOpacity: 0.55,
        overlayVisible: true,
        trackId: "",
        trackStartIdx: 0,
        trackEndIdx: 0,
        trackTotalFrames: 0,
        trackFps: 24,
        activeTab: "edit",
        seedMode: "randomize",
        slotsCollapsed: false,
        volume: 1.0,
        muted: false,
        paintMode: false,
        paintTool: "brush",
        brushSize: 28,
        manualMaskPng: "",
        manualMaskRefTime: -1,
        manualTrackId: "",
        manualTrackStartIdx: 0,
        manualTrackEndIdx: 0,
        manualTrackTotalFrames: 0,
        refImages: ["", "", "", ""],
    };
}

function normalizeState(raw) {
    const def = defaultState();
    if (!raw || typeof raw !== "object") return def;
    const s = clamp(Number(raw.trimStart ?? 0), 0, 0.99);
    const e = clamp(Number(raw.trimEnd ?? 1), s + 0.01, 1);
    return {
        ...def,
        ...raw,
        trimStart: s,
        trimEnd: e,
        filmstripOn: raw.filmstripOn !== false,
        filmstripZoom: clamp(Number(raw.filmstripZoom ?? 1.0) || 1.0, 0.5, 4.0),
        overlayOpacity: clamp(Number(raw.overlayOpacity ?? 0.55), 0.0, 1.0),
        overlayVisible: raw.overlayVisible !== false,
        activeTab: ["edit", "sampler", "output"].includes(raw.activeTab) ? raw.activeTab : "edit",
        seedMode: raw.seedMode === "fixed" ? "fixed" : "randomize",
        slotsCollapsed: Boolean(raw.slotsCollapsed),
        volume: clamp(Number(raw.volume ?? 1.0), 0.0, 1.0),
        muted: Boolean(raw.muted),
        paintMode: Boolean(raw.paintMode),
        paintTool: raw.paintTool === "eraser" ? "eraser" : "brush",
        brushSize: clamp(Math.round(Number(raw.brushSize ?? 28) || 28), 4, 140),
        manualMaskPng: typeof raw.manualMaskPng === "string" ? raw.manualMaskPng : "",
        manualMaskRefTime: Number.isFinite(Number(raw.manualMaskRefTime)) ? Number(raw.manualMaskRefTime) : -1,
        manualTrackId: typeof raw.manualTrackId === "string" ? raw.manualTrackId : "",
        manualTrackStartIdx: Math.max(0, Math.round(Number(raw.manualTrackStartIdx ?? 0) || 0)),
        manualTrackEndIdx: Math.max(0, Math.round(Number(raw.manualTrackEndIdx ?? 0) || 0)),
        manualTrackTotalFrames: Math.max(0, Math.round(Number(raw.manualTrackTotalFrames ?? 0) || 0)),
        refImages: Array.from({ length: 4 }, (_, i) => (
            Array.isArray(raw.refImages) && typeof raw.refImages[i] === "string" ? raw.refImages[i] : ""
        )),
    };
}

function buildViewUrl(filename) {
    if (!filename) return "";
    const params = new URLSearchParams({ filename, type: "input" });
    return api.apiURL(`/view?${params.toString()}`);
}

async function uploadVideoFile(file) {
    const fd = new FormData();
    fd.append("image", file, file.name);
    fd.append("type", "input");
    fd.append("overwrite", "true");
    const resp = await api.fetchApi("/upload/image", { method: "POST", body: fd });
    if (!resp.ok) throw new Error(`Upload failed (${resp.status})`);
    const data = await resp.json();
    return data.subfolder ? `${data.subfolder}/${data.name}` : data.name;
}

function hideWidgetSafe(node, name) {
    const w = node?.widgets?.find((x) => x.name === name);
    if (!w) return null;
    w.hidden = true;
    w.options = w.options || {};
    w.options.hidden = true;
    w.computeSize = () => [0, -4];
    w.computeLayoutSize = () => ({ minHeight: 0, maxHeight: 0, minWidth: 0, maxWidth: 0 });
    w.draw = () => {};
    if (w.inputEl) w.inputEl.style.display = "none";
    if (w.element) w.element.style.display = "none";
    return w;
}

const SLOT_PATTERN = /^(model|clip|vae_video|vae_audio|prompt_input|latent_upscale_model|optical_flow_model|images|audio|mask|edited_segment|fps)$/i;

function isSizePair(val) {
    return val != null && typeof val.length === "number" && val.length >= 2;
}

const _ioRegistry = new Map();
let _sharedIoObserver = null;
let _sharedIoTimer = null;
let _copyGuardInstalled = false;
let _execRecoveryInstalled = false;
const _execRecovery = {
    pendingFinish: false,
    activePromptId: "",
    lastProgressStateIncomplete: false,
    receivedExecutedNodes: new Set(),
    recoveredPromptIds: new Set(),
    timerId: null,
    checking: false,
    dispatching: false,
    retries: 0,
};

function _cancelExecRecoveryTimer() {
    if (_execRecovery.timerId !== null) {
        clearTimeout(_execRecovery.timerId);
        _execRecovery.timerId = null;
    }
}

async function _fetchCompletedHistoryEntry(preferredPid) {
    try {
        if (preferredPid) {
            const r = await api.fetchApi(`/history/${encodeURIComponent(preferredPid)}`);
            if (r.ok) {
                const h = await r.json();
                if (h && typeof h === "object" && h[preferredPid]) {
                    return { pid: String(preferredPid), entry: h[preferredPid] };
                }
            }
        }
        const r2 = await api.fetchApi("/history?max_items=1");
        if (r2.ok) {
            const h2 = await r2.json();
            if (h2 && typeof h2 === "object") {
                const keys = Object.keys(h2);
                if (keys.length > 0) {
                    const lastKey = keys[keys.length - 1];
                    return { pid: String(lastKey), entry: h2[lastKey] };
                }
            }
        }
    } catch {
        // Ignore transient network errors
    }
    return { pid: preferredPid ? String(preferredPid) : "", entry: null };
}

function _replayMissingExecutedOutputs(pid, historyEntry) {
    if (!historyEntry || typeof historyEntry !== "object") return 0;
    const outputs = historyEntry.outputs;
    if (!outputs || typeof outputs !== "object") return 0;

    let replayed = 0;
    for (const [nodeId, nodeOutput] of Object.entries(outputs)) {
        const nid = String(nodeId);
        if (_execRecovery.receivedExecutedNodes.has(nid)) continue;
        if (!nodeOutput || typeof nodeOutput !== "object") continue;

        _execRecovery.receivedExecutedNodes.add(nid);
        replayed++;
        try {
            api?.dispatchEvent?.(
                new CustomEvent("executed", {
                    detail: {
                        node: nid,
                        display_node: nid,
                        output: nodeOutput,
                        prompt_id: pid,
                    },
                })
            );
        } catch {
            // Ignore handler exceptions on individual nodes
        }
    }
    return replayed;
}

function _getPiniaExecutionStore() {
    if (typeof document === "undefined") return null;
    try {
        let root = document.querySelector("#vue-app");
        if (!root?.__vue_app__) {
            root = [...document.querySelectorAll("body > div")].find((el) => el.__vue_app__);
        }
        const pinia = root?.__vue_app__?.config?.globalProperties?.$pinia;
        return pinia?._s?.get?.("execution") || null;
    } catch {
        return null;
    }
}

function _isPiniaExecutionStuck(ex) {
    if (!ex) return false;
    try {
        if (ex.isIdle === false) return true;
        if (ex.activeJobId) return true;
        if (ex.queuedJobs && typeof ex.queuedJobs === "object" && Object.keys(ex.queuedJobs).length > 0) {
            return true;
        }
    } catch {}
    return false;
}

function _collectStalePiniaJobIds(ex) {
    const ids = new Set();
    if (!ex) return ids;
    try {
        if (ex.activeJobId) ids.add(String(ex.activeJobId));
        if (ex.queuedJobs && typeof ex.queuedJobs === "object") {
            for (const k of Object.keys(ex.queuedJobs)) {
                if (k) ids.add(String(k));
            }
        }
    } catch {}
    return ids;
}

function _clearStalePiniaExecutionStore(ex) {
    if (!ex) return;
    try {
        if (ex.queuedJobs && typeof ex.queuedJobs === "object") {
            for (const k of Object.keys(ex.queuedJobs)) {
                delete ex.queuedJobs[k];
            }
        }
        if ("activeJobId" in ex) ex.activeJobId = null;
        if ("executingNodeId" in ex) ex.executingNodeId = null;
        if (Array.isArray(ex.executingNodeIds)) ex.executingNodeIds.length = 0;
        if (Array.isArray(ex.runningJobIds)) ex.runningJobIds.length = 0;
        if (ex.nodeProgressStates && typeof ex.nodeProgressStates === "object") {
            for (const k of Object.keys(ex.nodeProgressStates)) {
                delete ex.nodeProgressStates[k];
            }
        }
        if (ex.nodeProgressStatesByJob && typeof ex.nodeProgressStatesByJob === "object") {
            for (const k of Object.keys(ex.nodeProgressStatesByJob)) {
                delete ex.nodeProgressStatesByJob[k];
            }
        }
    } catch {
        // Ignore read-only computed properties on Pinia store
    }
}

async function _verifyAndClearGhostExecution() {
    if (_execRecovery.checking || _ioRegistry.size === 0) return;
    const exBefore = _getPiniaExecutionStore();
    const piniaStuck = _isPiniaExecutionStuck(exBefore);
    if (!_execRecovery.pendingFinish && !piniaStuck) return;

    _execRecovery.checking = true;
    let shouldRetry = false;
    try {
        const resp = await api.fetchApi("/queue");
        if (!resp.ok) return;
        const data = await resp.json();
        const running = Array.isArray(data?.queue_running) ? data.queue_running : [];
        const pending = Array.isArray(data?.queue_pending) ? data.queue_pending : [];
        if (running.length === 0 && pending.length === 0) {
            const exNow = _getPiniaExecutionStore();
            const staleIds = _collectStalePiniaJobIds(exNow);
            const prefPid = _execRecovery.activePromptId || [...staleIds][0] || "";
            const { pid: resolvedPid, entry } = await _fetchCompletedHistoryEntry(prefPid);
            const pid = resolvedPid || prefPid || "";

            // If history entry for the active prompt is not yet flushed, wait briefly and retry a few times
            if (_execRecovery.pendingFinish && prefPid && !entry && _execRecovery.retries < 4) {
                _execRecovery.retries++;
                shouldRetry = true;
                return;
            }

            _execRecovery.pendingFinish = false;
            _execRecovery.lastProgressStateIncomplete = false;
            _execRecovery.activePromptId = "";
            _execRecovery.retries = 0;

            const alreadyRecovered = pid && _execRecovery.recoveredPromptIds.has(pid);
            if (pid) {
                _execRecovery.recoveredPromptIds.add(pid);
                if (_execRecovery.recoveredPromptIds.size > 20) {
                    const firstKey = _execRecovery.recoveredPromptIds.values().next().value;
                    if (firstKey !== undefined) _execRecovery.recoveredPromptIds.delete(firstKey);
                }
            }

            const allClearIds = new Set(staleIds);
            if (pid) allClearIds.add(String(pid));
            const needClear = Boolean(!alreadyRecovered || _isPiniaExecutionStuck(exNow) || app?.runningNodeId != null);
            if (!needClear) return;

            _execRecovery.dispatching = true;
            try {
                // 1. Replay any dropped downstream `executed` outputs (e.g. jvX-Preview Video / Video Saver / Save Video)
                if (!alreadyRecovered && entry) {
                    _replayMissingExecutedOutputs(pid, entry);
                }
                // 2. Dispatch native completion events for every stale jobId in executionStore
                if (typeof app !== "undefined" && "runningNodeId" in app) {
                    try { app.runningNodeId = null; } catch {}
                }
                api?.dispatchEvent?.(new CustomEvent("executing", { detail: null }));
                for (const jid of allClearIds) {
                    api?.dispatchEvent?.(
                        new CustomEvent("execution_success", {
                            detail: { prompt_id: jid, timestamp: Date.now() },
                        })
                    );
                }
                api?.dispatchEvent?.(
                    new CustomEvent("status", {
                        detail: { exec_info: { queue_remaining: 0 } },
                    })
                );
                // 3. If ComfyUI Frontend 1.61+ Pinia executionStore still retains stale queuedJobs / activeJobId
                //    even after /queue confirmed 0 running & 0 pending, clear those stale entries directly.
                if (_isPiniaExecutionStuck(exNow)) {
                    _clearStalePiniaExecutionStore(exNow);
                }
                app.canvas?.setDirty?.(true, true);
                app.graph?.setDirtyCanvas?.(true, true);
            } finally {
                _execRecovery.dispatching = false;
            }
        } else if ((_execRecovery.pendingFinish || piniaStuck) && _execRecovery.retries < 40) {
            // Downstream node (e.g. jvX-Preview Video / Video Saver) is still encoding; re-check up to ~60s
            _execRecovery.retries++;
            shouldRetry = true;
        }
    } catch {
        // Ignore transient network errors
    } finally {
        _execRecovery.checking = false;
        if (shouldRetry) {
            _scheduleGhostExecutionCheck(1500, false);
        }
    }
}

function _scheduleGhostExecutionCheck(delayMs = 1200, resetRetries = true) {
    if (_ioRegistry.size === 0) return;
    if (resetRetries) _execRecovery.retries = 0;
    _cancelExecRecoveryTimer();
    _execRecovery.timerId = setTimeout(() => {
        _execRecovery.timerId = null;
        _verifyAndClearGhostExecution();
    }, delayMs);
}

function _ensureExecRecoveryGuard() {
    if (_execRecoveryInstalled || typeof api === "undefined") return;
    _execRecoveryInstalled = true;

    api?.addEventListener?.("execution_start", (ev) => {
        const pid = ev?.detail?.prompt_id;
        if (pid) _execRecovery.activePromptId = String(pid);
        _execRecovery.pendingFinish = true;
        _execRecovery.lastProgressStateIncomplete = false;
        _execRecovery.receivedExecutedNodes.clear();
        _cancelExecRecoveryTimer();
    });

    api?.addEventListener?.("executed", (ev) => {
        if (_execRecovery.dispatching) return;
        const d = ev?.detail || {};
        const nid = d.node ?? d.display_node;
        if (nid !== undefined && nid !== null) {
            _execRecovery.receivedExecutedNodes.add(String(nid));
        }
        if (d.prompt_id) _execRecovery.activePromptId = String(d.prompt_id);
    });

    api?.addEventListener?.("progress_state", (ev) => {
        if (_execRecovery.dispatching) return;
        const d = ev?.detail || {};
        if (d.prompt_id) _execRecovery.activePromptId = String(d.prompt_id);
        const nodes = d.nodes;
        if (nodes && typeof nodes === "object") {
            const vals = Object.values(nodes);
            _execRecovery.lastProgressStateIncomplete = vals.some(
                (st) => st && st.state && st.state !== "finished"
            );
        }
    });

    api?.addEventListener?.("executing", (ev) => {
        if (_execRecovery.dispatching) return;
        const detail = ev?.detail;
        if (detail == null) {
            // Always schedule a post-completion check in case Pinia executionStore retains stale activeJobId/queuedJobs
            _scheduleGhostExecutionCheck(900);
        } else {
            _execRecovery.pendingFinish = true;
            _cancelExecRecoveryTimer();
        }
    });

    api?.addEventListener?.("execution_success", (ev) => {
        if (_execRecovery.dispatching) return;
        const pid = ev?.detail?.prompt_id;
        if (pid) _execRecovery.activePromptId = String(pid);
        _scheduleGhostExecutionCheck(800);
    });

    const markNativeAborted = () => {
        if (_execRecovery.dispatching) return;
        _execRecovery.pendingFinish = false;
        _execRecovery.lastProgressStateIncomplete = false;
        _execRecovery.activePromptId = "";
        _cancelExecRecoveryTimer();
    };
    api?.addEventListener?.("execution_interrupted", markNativeAborted);
    api?.addEventListener?.("execution_error", markNativeAborted);

    api?.addEventListener?.("h3_edit_progress", (ev) => {
        const d = ev?.detail || {};
        if (d.prompt_id) _execRecovery.activePromptId = String(d.prompt_id);
        const p = Number(d.progress) || 0;
        if (p < 1.0) {
            if (!_execRecovery.pendingFinish) {
                _execRecovery.receivedExecutedNodes.clear();
            }
            _execRecovery.pendingFinish = true;
            _cancelExecRecoveryTimer();
        } else {
            // Node finished; verify via /queue + /history in case downstream `executed` or completion was dropped
            _scheduleGhostExecutionCheck(1200);
        }
    });

    api?.addEventListener?.("status", (ev) => {
        if (_execRecovery.dispatching) return;
        const rem = Number(ev?.detail?.exec_info?.queue_remaining ?? -1);
        if (rem === 0 && _execRecovery.pendingFinish) {
            _scheduleGhostExecutionCheck(600);
        }
    });

    api?.addEventListener?.("reconnected", () => {
        if (_execRecovery.pendingFinish) {
            _scheduleGhostExecutionCheck(500);
        }
    });

    if (typeof document !== "undefined") {
        document.addEventListener("visibilitychange", () => {
            if (document.visibilityState === "visible" && _execRecovery.pendingFinish) {
                _scheduleGhostExecutionCheck(400);
            }
        });
    }
}

function _findNodeCard(node, rootEl) {
    if (!isLiveGraphNode(node)) return null;
    if (rootEl && !rootEl.isConnected) return null;

    if (rootEl && typeof rootEl.closest === "function") {
        const viaLgNode = rootEl.closest(".lg-node, .comfy-node");
        if (viaLgNode) return viaLgNode;
    }
    if (node?.id != null && typeof document !== "undefined") {
        const matches = document.querySelectorAll(
            `.lg-node[data-node-id="${node.id}"], .lg-node[data-id="${node.id}"], .comfy-node[data-node-id="${node.id}"], [data-node-id="${node.id}"]`
        );
        for (const el of matches) {
            if (el.querySelector?.('[data-slot-key], [data-slot-name], .lg-slot, .comfy-slot, [class*="slot"]')) {
                return el;
            }
        }
        if (matches.length > 0) return matches[0];
    }
    return null;
}

function _restoreSlotEl(el) {
    if (!el || !el.style) return;
    el.style.maxHeight = "";
    el.style.minHeight = "";
    el.style.height = "";
    el.style.flex = "";
    el.style.gap = "";
    el.style.rowGap = "";
    el.style.overflow = "";
    el.style.paddingTop = "";
    el.style.paddingBottom = "";
    el.style.marginTop = "";
    el.style.marginBottom = "";
    el.style.borderTopWidth = "";
    el.style.borderBottomWidth = "";
    el.style.opacity = "";
    el.style.pointerEvents = "";
    if (el.dataset) delete el.dataset.h3edIoCollapsed;
}

function _collapseSlotEl(el) {
    if (!el || !el.style) return;
    el.style.maxHeight = "0px";
    el.style.minHeight = "0px";
    el.style.height = "0px";
    el.style.flex = "0 0 0px";
    el.style.gap = "0px";
    el.style.rowGap = "0px";
    el.style.overflow = "hidden";
    el.style.paddingTop = "0px";
    el.style.paddingBottom = "0px";
    el.style.marginTop = "0px";
    el.style.marginBottom = "0px";
    el.style.borderTopWidth = "0px";
    el.style.borderBottomWidth = "0px";
    el.style.opacity = "0";
    el.style.pointerEvents = "none";
    if (el.dataset) el.dataset.h3edIoCollapsed = "1";
}

function _isHeaderEl(el) {
    if (!el || el.nodeType !== 1) return false;
    const cls = String(el.className || "").toLowerCase();
    return cls.includes("header") || cls.includes("title");
}

function _isForbiddenCollapseContainer(el, rootEl, card) {
    if (!el || el.nodeType !== 1 || el === card) return true;
    if (rootEl && (el === rootEl || el.contains(rootEl) || rootEl.contains(el))) return true;
    if (_isHeaderEl(el)) return true;

    const testId = String(el.getAttribute?.("data-testid") || "").toLowerCase();
    if (testId && !/(slot|input|output|io)/.test(testId)) return true;

    const cls = String(el.className || "").toLowerCase();
    if (
        cls.includes("widget") ||
        cls.includes("node-body") ||
        cls.includes("node-content") ||
        cls.includes("inner-wrapper")
    ) {
        return true;
    }

    if (
        el.querySelector?.(
            '[class*="widget"], [data-widget-name], .dom-widget, canvas, video, audio, input, select, textarea'
        )
    ) {
        return true;
    }

    for (const ch of el.children || []) {
        if (_isHeaderEl(ch)) return true;
    }
    return false;
}

function _applyDomCollapse(node, rootEl, collapsed) {
    if (typeof document === "undefined" || !isLiveGraphNode(node) || !isVueNodesMode()) return;

    const card = _findNodeCard(node, rootEl);
    if (!card) return;

    if (!collapsed) {
        const prev = card.querySelectorAll('[data-h3ed-io-collapsed="1"]');
        for (const el of prev) _restoreSlotEl(el);
        return;
    }

    const prev = card.querySelectorAll('[data-h3ed-io-collapsed="1"]');
    for (const el of prev) {
        if (_isForbiddenCollapseContainer(el, rootEl, card)) {
            _restoreSlotEl(el);
        }
    }

    const candidates = new Set();
    const explicitSlots = card.querySelectorAll(
        '[data-slot-key], [data-slot-name], .lg-slot, .comfy-slot, .slot-row, [class*="node-slot"], [class*="lg-slot"]'
    );
    for (const el of explicitSlots) {
        if (_isForbiddenCollapseContainer(el, rootEl, card)) continue;
        candidates.add(el);
    }

    if (candidates.size === 0) {
        const leaves = card.querySelectorAll("div, span, li, label");
        for (const el of leaves) {
            if (rootEl && (el === rootEl || rootEl.contains(el) || el.contains(rootEl))) continue;
            if (el.children.length > 2) continue;
            const t = (el.textContent || "").trim();
            if (t && SLOT_PATTERN.test(t)) {
                const row = el.closest('[class*="slot"], [class*="row"]') || el.parentElement;
                if (row && !_isForbiddenCollapseContainer(row, rootEl, card)) {
                    candidates.add(row);
                }
            }
        }
    }

    if (candidates.size === 0) return;

    const containers = new Set();
    for (const sc of candidates) {
        let cur = sc;
        while (cur.parentElement && cur.parentElement !== card) {
            const parent = cur.parentElement;
            if (_isForbiddenCollapseContainer(parent, rootEl, card)) break;
            cur = parent;
        }
        containers.add(cur);
    }

    for (const c of containers) _collapseSlotEl(c);

    // If multiple collapsed slot rows sit inside a shared flex/grid parent that wasn't itself collapsed
    // (and does NOT contain rootEl or headers), zero its gap/padding so N * gap doesn't leave blank space.
    for (const c of containers) {
        const p = c.parentElement;
        if (!p || p === card || containers.has(p)) continue;
        if (rootEl && (p === rootEl || p.contains(rootEl) || rootEl.contains(p))) continue;
        if (_isHeaderEl(p)) continue;
        const allChildrenCollapsed = Array.from(p.children).every(
            (ch) => containers.has(ch) || ch.dataset?.h3edIoCollapsed === "1"
        );
        if (allChildrenCollapsed) {
            _collapseSlotEl(p);
        }
    }
}

function _recoverAllTrackedDomWidgets() {
    for (const [n, cfg] of [..._ioRegistry.entries()]) {
        if (!isLiveGraphNode(n)) {
            _ioRegistry.delete(n);
            continue;
        }
        cfg.ensureDomVisible();
        const isCollapsedNow = cfg.readAuthoritativeCollapsed();
        if (isVueNodesMode()) {
            cfg.clearCanvasSlotPositionsOnly();
            n.widgets_start_y = undefined;
            _applyDomCollapse(n, cfg.getRoot(), isCollapsedNow);
        }
        cfg.updateButtonLabel();
        n.setDirtyCanvas?.(true, true);
    }
    app.graph?.setDirtyCanvas?.(true, true);
}

function _ensureCopyGuard() {
    if (_copyGuardInstalled || typeof document === "undefined") return;
    _copyGuardInstalled = true;

    const scheduleRecovery = () => {
        if (_ioRegistry.size === 0) return;
        queueMicrotask(_recoverAllTrackedDomWidgets);
        requestAnimationFrame(_recoverAllTrackedDomWidgets);
        setTimeout(_recoverAllTrackedDomWidgets, 45);
    };

    document.addEventListener("copy", scheduleRecovery, true);
    document.addEventListener(
        "keydown",
        (e) => {
            if ((e.ctrlKey || e.metaKey) && !e.altKey && String(e.key || "").toLowerCase() === "c") {
                scheduleRecovery();
            }
        },
        true
    );
}

function _scheduleSharedIoSync(delayMs = 50) {
    if (_ioRegistry.size === 0) return;
    if (_sharedIoTimer) clearTimeout(_sharedIoTimer);
    _sharedIoTimer = setTimeout(() => {
        _sharedIoTimer = null;
        if (!isVueNodesMode()) return;
        _recoverAllTrackedDomWidgets();
    }, delayMs);
}

function _ensureSharedIoObserver() {
    if (_sharedIoObserver || typeof MutationObserver === "undefined" || typeof document === "undefined") return;
    const target = document.body || document.documentElement;
    if (!target) return;
    _sharedIoObserver = new MutationObserver((mutations) => {
        if (_ioRegistry.size === 0 || !isVueNodesMode()) return;
        for (const m of mutations) {
            if (!m.addedNodes || m.addedNodes.length === 0) continue;
            for (const added of m.addedNodes) {
                if (added && added.nodeType === 1) {
                    _scheduleSharedIoSync(50);
                    return;
                }
            }
        }
    });
    _sharedIoObserver.observe(target, { childList: true, subtree: true });
}

function installCollapsibleIo(node, rootEl, buttonEl, onStateChanged) {
    const readAuthoritativeCollapsed = () => {
        if (typeof node?.__h3edSlotsCollapsed === "boolean") {
            return node.__h3edSlotsCollapsed;
        }
        return false;
    };

    const writeAuthoritativeCollapsed = (val) => {
        const next = Boolean(val);
        if (node) node.__h3edSlotsCollapsed = next;
        return next;
    };

    let followupRafId = null;
    let followupTimerId = null;
    const cancelFollowups = () => {
        if (followupRafId !== null) {
            cancelAnimationFrame(followupRafId);
            followupRafId = null;
        }
        if (followupTimerId !== null) {
            clearTimeout(followupTimerId);
            followupTimerId = null;
        }
    };

    const getOrigSlotLabel = (slot) => {
        if (!slot) return "";
        if (typeof slot.__h3edOrigLabel === "string" && slot.__h3edOrigLabel.trim() !== "") {
            return slot.__h3edOrigLabel;
        }
        const candidate =
            typeof slot.label === "string" && slot.label.trim() !== ""
                ? slot.label
                : String(slot.name || "");
        slot.__h3edOrigLabel = candidate;
        return candidate;
    };

    const ensureDomVisible = () => {
        if (!isLiveGraphNode(node)) return;
        if (rootEl && rootEl.style) {
            if (rootEl.style.display === "none") rootEl.style.display = "flex";
            if (rootEl.style.visibility === "hidden") rootEl.style.visibility = "visible";
            if (rootEl.style.opacity === "0") rootEl.style.opacity = "1";
        }
    };

    const syncCanvasSlotPositions = () => {
        if (!node || isVueNodesMode()) return;
        const nodeW = isSizePair(node.size) && node.size[0] > 0 ? node.size[0] : 800;
        const titleH =
            typeof LiteGraph !== "undefined" && LiteGraph.NODE_TITLE_HEIGHT
                ? LiteGraph.NODE_TITLE_HEIGHT
                : 30;
        const cy = -Math.round(titleH * 0.5);

        if (Array.isArray(node.inputs)) {
            for (const inp of node.inputs) {
                if (!inp) continue;
                getOrigSlotLabel(inp);
                if (!isSizePair(inp.pos)) {
                    inp.pos = [0, cy];
                } else {
                    inp.pos[0] = 0;
                    inp.pos[1] = cy;
                }
                inp.label = " ";
            }
        }
        if (Array.isArray(node.outputs)) {
            for (const out of node.outputs) {
                if (!out) continue;
                getOrigSlotLabel(out);
                if (!isSizePair(out.pos)) {
                    out.pos = [nodeW, cy];
                } else {
                    out.pos[0] = nodeW;
                    out.pos[1] = cy;
                }
                out.label = " ";
            }
        }
        node.widgets_start_y = 6;
    };

    const clearCanvasSlotPositionsOnly = () => {
        if (!node) return;
        if (Array.isArray(node.inputs)) {
            for (const inp of node.inputs) {
                if (!inp) continue;
                const orig = getOrigSlotLabel(inp);
                if (inp.pos !== undefined) delete inp.pos;
                if (inp.label !== orig) inp.label = orig;
            }
        }
        if (Array.isArray(node.outputs)) {
            for (const out of node.outputs) {
                if (!out) continue;
                const orig = getOrigSlotLabel(out);
                if (out.pos !== undefined) delete out.pos;
                if (out.label !== orig) out.label = orig;
            }
        }
    };

    const clearCanvasOverrides = () => {
        if (!node) return;
        clearCanvasSlotPositionsOnly();
        if (node.widgets_start_y !== undefined) {
            node.widgets_start_y = undefined;
        }
    };

    const applyCanvasMode = (collapsed) => {
        if (!isLiveGraphNode(node)) return;
        if (isVueNodesMode()) {
            clearCanvasSlotPositionsOnly();
            node.widgets_start_y = undefined;
            return;
        }
        if (collapsed) {
            syncCanvasSlotPositions();
        } else {
            clearCanvasOverrides();
        }
    };

    const countConnections = () => {
        let inC = 0;
        let outC = 0;
        for (const inp of node.inputs || []) {
            if (inp && inp.link != null) inC++;
        }
        for (const out of node.outputs || []) {
            if (out && Array.isArray(out.links) && out.links.length > 0) outC++;
        }
        return { inC, outC };
    };

    const updateButtonLabel = () => {
        if (!buttonEl) return;
        const { inC, outC } = countConnections();
        const collapsed = readAuthoritativeCollapsed();
        buttonEl.textContent = `${collapsed ? "▸" : "▾"} I/O (${inC}→${outC})`;
        buttonEl.title = collapsed
            ? "Expand input/output slots (click to toggle)"
            : "Collapse input/output slots to save space (click to toggle)";
    };

    const registryEntry = {
        getRoot: () => rootEl,
        getCollapsed: readAuthoritativeCollapsed,
        readAuthoritativeCollapsed,
        updateButtonLabel,
        clearCanvasSlotPositionsOnly,
        ensureDomVisible,
    };

    const registerIfLive = () => {
        if (isLiveGraphNode(node)) {
            _ioRegistry.set(node, registryEntry);
            return true;
        }
        return false;
    };

    const renderCurrentState = (scheduleFollowup = true) => {
        cancelFollowups();
        updateButtonLabel();

        if (!registerIfLive()) {
            if (scheduleFollowup) {
                followupRafId = requestAnimationFrame(() => {
                    followupRafId = null;
                    if (!registerIfLive()) return;
                    renderCurrentState(false);
                });
            }
            return;
        }

        const collapsed = readAuthoritativeCollapsed();
        ensureDomVisible();
        applyCanvasMode(collapsed);
        if (isVueNodesMode()) _applyDomCollapse(node, rootEl, collapsed);
        node.setDirtyCanvas?.(true, true);
        app.graph?.setDirtyCanvas?.(true, true);

        if (scheduleFollowup) {
            followupRafId = requestAnimationFrame(() => {
                followupRafId = null;
                if (!isLiveGraphNode(node)) return;
                const cur = readAuthoritativeCollapsed();
                ensureDomVisible();
                if (isVueNodesMode()) {
                    clearCanvasSlotPositionsOnly();
                    node.widgets_start_y = undefined;
                    _applyDomCollapse(node, rootEl, cur);
                } else if (cur) {
                    syncCanvasSlotPositions();
                }
                updateButtonLabel();
                app.graph?.setDirtyCanvas?.(true, true);
            });
            followupTimerId = setTimeout(() => {
                followupTimerId = null;
                if (!isLiveGraphNode(node)) return;
                const cur = readAuthoritativeCollapsed();
                ensureDomVisible();
                if (isVueNodesMode()) {
                    clearCanvasSlotPositionsOnly();
                    node.widgets_start_y = undefined;
                    _applyDomCollapse(node, rootEl, cur);
                } else if (cur) {
                    syncCanvasSlotPositions();
                }
                updateButtonLabel();
                app.graph?.setDirtyCanvas?.(true, true);
            }, 60);
        }
    };

    if (buttonEl) {
        buttonEl.addEventListener("pointerdown", (e) => e.stopPropagation());
        buttonEl.addEventListener("mousedown", (e) => e.stopPropagation());
        buttonEl.addEventListener("click", (e) => {
            e.stopPropagation();
            e.preventDefault();
            const next = !readAuthoritativeCollapsed();
            writeAuthoritativeCollapsed(next);
            renderCurrentState(true);
            onStateChanged?.(next);
        });
    }

    registerIfLive();
    _ensureSharedIoObserver();
    _ensureCopyGuard();
    _ensureExecRecoveryGuard();

    const prevGetConnectionPos = node.getConnectionPos;
    node.getConnectionPos = function (isInput, slotNumber, out) {
        if (!isVueNodesMode() && isLiveGraphNode(this) && readAuthoritativeCollapsed()) {
            syncCanvasSlotPositions();
        }
        return prevGetConnectionPos ? prevGetConnectionPos.apply(this, arguments) : out;
    };

    return {
        applyCollapse: (scheduleFollowup = true) => renderCurrentState(scheduleFollowup),
        scheduleRestoreCollapse: () => renderCurrentState(true),
        syncCanvasSlotPositions: () => {
            if (!isVueNodesMode() && isLiveGraphNode(node)) {
                if (readAuthoritativeCollapsed()) syncCanvasSlotPositions();
                else if (node.widgets_start_y !== undefined) clearCanvasOverrides();
            }
        },
        updateButtonLabel,
        setCollapsed: writeAuthoritativeCollapsed,
        getCollapsed: readAuthoritativeCollapsed,
        destroy: () => {
            cancelFollowups();
            _ioRegistry.delete(node);
        },
    };
}

function makeSelect(widget, fallbackOptions = [], tip = "") {
    const sel = document.createElement("select");
    sel.className = "h3ed-select";
    if (tip) sel.title = tip;
    const opts = Array.isArray(widget?.options?.values) ? widget.options.values : fallbackOptions;
    for (const v of opts) {
        const o = document.createElement("option");
        o.value = String(v);
        o.textContent = String(v);
        sel.appendChild(o);
    }
    if (widget?.value != null) sel.value = String(widget.value);
    sel.addEventListener("change", () => {
        if (!widget) return;
        widget.value = sel.value;
        widget.callback?.(sel.value);
    });
    return sel;
}

function makeCheckbox(widget, onChange, tip = "") {
    const chk = document.createElement("input");
    chk.type = "checkbox";
    chk.className = "h3ed-chk";
    if (tip) chk.title = tip;
    chk.checked = Boolean(widget?.value);
    chk.addEventListener("change", () => {
        if (widget) {
            widget.value = chk.checked;
            widget.callback?.(chk.checked);
        }
        onChange?.(chk.checked);
    });
    return chk;
}

function makeNumberBox(widget, { min = -Infinity, max = Infinity, step = 1, decimals = 0, fallback = 0, tip = "", onChange } = {}) {
    const box = document.createElement("div");
    box.className = "h3ed-num-box";
    if (tip) box.title = tip;
    box.addEventListener("mousedown", (e) => e.stopPropagation());
    box.addEventListener("pointerdown", (e) => e.stopPropagation());

    const inp = document.createElement("input");
    inp.type = "text";
    inp.inputMode = decimals > 0 ? "decimal" : "numeric";
    inp.className = "h3ed-num-inp";
    if (tip) inp.title = tip;

    const normalizeNumStr = (raw) =>
        String(raw ?? "")
            .trim()
            .replace(/[０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
            .replace(/[．，、]/g, ".")
            .replace(/[ー−―]/g, "-")
            .replace(",", ".");

    const readVal = () => {
        const raw = widget?.value;
        if (raw === null || raw === undefined || raw === "") return fallback;
        const n = Number(raw);
        return Number.isFinite(n) ? clamp(n, min, max) : fallback;
    };

    const readActiveVal = () => {
        if (document.activeElement === inp) {
            const p = parseFloat(normalizeNumStr(inp.value));
            if (Number.isFinite(p)) return clamp(p, min, max);
        }
        return readVal();
    };

    const fmt = (v) => {
        const n = (v !== null && v !== undefined && v !== "" && Number.isFinite(Number(v))) ? Number(v) : fallback;
        const c = clamp(n, min, max);
        return decimals > 0 ? c.toFixed(decimals) : String(Math.round(c));
    };

    const commit = (raw) => {
        const parsed = parseFloat(normalizeNumStr(raw));
        const val = clamp(Number.isFinite(parsed) ? parsed : fallback, min, max);
        const rounded = decimals > 0 ? Number(val.toFixed(decimals)) : Math.round(val);
        inp.value = fmt(rounded);
        if (widget) {
            widget.value = rounded;
            widget.callback?.(rounded);
        }
        onChange?.(rounded);
        return rounded;
    };

    inp.value = fmt(readVal());
    inp.addEventListener("change", () => commit(inp.value));
    inp.addEventListener("blur", () => commit(inp.value));
    inp.addEventListener("keydown", (e) => {
        e.stopPropagation();
        if (e.key === "Enter") {
            e.preventDefault();
            commit(inp.value);
            inp.blur();
        } else if (e.key === "Escape") {
            e.preventDefault();
            inp.value = fmt(readVal());
            inp.blur();
        } else if (e.key === "ArrowUp") {
            e.preventDefault();
            commit(readActiveVal() + step * (e.shiftKey ? 5 : 1));
        } else if (e.key === "ArrowDown") {
            e.preventDefault();
            commit(readActiveVal() - step * (e.shiftKey ? 5 : 1));
        }
    });

    // Horizontal scrub when unfocused (preventDefault + setPointerCapture prevents native text-drag & pointercancel);
    // short click (<4px) focuses and selects all text for instant typing.
    let activeCleanup = null;
    inp.addEventListener("pointerdown", (e) => {
        e.stopPropagation();
        if (e.button !== 0) return;
        if (document.activeElement === inp) return;

        e.preventDefault();
        if (activeCleanup) activeCleanup(true);

        const pointerId = e.pointerId;
        const dragStartX = e.clientX;
        const dragStartVal = readVal();
        let dragging = false;

        try { inp.setPointerCapture?.(pointerId); } catch {}

        const finish = (cancelled) => {
            if (!activeCleanup) return;
            activeCleanup = null;
            inp.removeEventListener("pointermove", onMove);
            inp.removeEventListener("pointerup", onUp);
            inp.removeEventListener("pointercancel", onCancel);
            window.removeEventListener("pointermove", onMove);
            window.removeEventListener("pointerup", onUp);
            window.removeEventListener("pointercancel", onCancel);
            try {
                if (inp.hasPointerCapture?.(pointerId)) inp.releasePointerCapture(pointerId);
            } catch {}
            if (!dragging && !cancelled) {
                inp.focus();
                try { inp.select(); } catch {}
            }
            dragging = false;
        };

        const onMove = (ev) => {
            if (ev.pointerId !== pointerId) return;
            if ((ev.buttons & 1) === 0) {
                finish(true);
                return;
            }
            const dx = ev.clientX - dragStartX;
            if (!dragging && Math.abs(dx) < 4) return;
            dragging = true;
            const mult = ev.shiftKey ? 5 : 1;
            const delta = Math.round(dx / 6) * step * mult;
            commit(dragStartVal + delta);
        };
        const onUp = (ev) => {
            if (ev.pointerId !== pointerId) return;
            finish(false);
        };
        const onCancel = (ev) => {
            if (ev.pointerId !== pointerId) return;
            finish(true);
        };

        activeCleanup = finish;
        inp.addEventListener("pointermove", onMove);
        inp.addEventListener("pointerup", onUp);
        inp.addEventListener("pointercancel", onCancel);
        window.addEventListener("pointermove", onMove);
        window.addEventListener("pointerup", onUp);
        window.addEventListener("pointercancel", onCancel);
    });

    const arrows = document.createElement("div");
    arrows.className = "h3ed-num-arrows";
    const up = document.createElement("div");
    up.className = "h3ed-num-arrow";
    up.textContent = "▲";
    up.addEventListener("pointerdown", (e) => { e.stopPropagation(); e.preventDefault(); });
    up.addEventListener("mousedown", (e) => { e.stopPropagation(); e.preventDefault(); });
    up.onclick = (e) => {
        e.stopPropagation();
        commit(readActiveVal() + step * (e.shiftKey ? 5 : 1));
    };
    const dn = document.createElement("div");
    dn.className = "h3ed-num-arrow";
    dn.textContent = "▼";
    dn.addEventListener("pointerdown", (e) => { e.stopPropagation(); e.preventDefault(); });
    dn.addEventListener("mousedown", (e) => { e.stopPropagation(); e.preventDefault(); });
    dn.onclick = (e) => {
        e.stopPropagation();
        commit(readActiveVal() - step * (e.shiftKey ? 5 : 1));
    };
    arrows.append(up, dn);
    box.append(inp, arrows);
    return {
        box,
        inp,
        fmt,
        commit: () => commit(inp.value),
        sync: () => { if (document.activeElement !== inp) inp.value = fmt(readVal()); },
    };
}

function makeRow(label, controlEl, tip = "") {
    const row = document.createElement("div");
    row.className = "h3ed-row";
    if (tip) row.title = tip;
    const lbl = document.createElement("span");
    lbl.className = "h3ed-lbl";
    lbl.textContent = label;
    row.append(lbl, controlEl);
    return row;
}

const SHUFFLE_SVG = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="16 3 21 3 21 8"></polyline><line x1="4" y1="20" x2="21" y2="3"></line><polyline points="21 16 21 21 16 21"></polyline><line x1="15" y1="15" x2="21" y2="21"></line><line x1="4" y1="4" x2="9" y2="9"></line></svg>`;
const BRUSH_SVG = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18.37 2.63 14 7l-1.59-1.59a2 2 0 0 0-2.82 0L8 7l9 9 1.59-1.59a2 2 0 0 0 0-2.82L17 10l4.37-4.37a2.12 2.12 0 1 0-3-3Z"></path><path d="M9 8c-2 3-4 3.5-7 4l8 10c2-1 6-5 6-7"></path></svg>`;
const ERASER_SVG = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m7 21-4.3-4.3c-1-1-1-2.5 0-3.4l9.6-9.6c1-1 2.5-1 3.4 0l5.6 5.6c1 1 1 2.5 0 3.4L13 21"></path><path d="M22 21H7"></path><path d="m5 11 9 9"></path></svg>`;
const UNDO_SVG = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7v6h6"></path><path d="M21 17a9 9 0 0 0-9-9 9 9 0 0 0-6 2.3L3 13"></path></svg>`;
const TRASH_SVG = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"></path><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"></path><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"></path><line x1="10" y1="11" x2="10" y2="17"></line><line x1="14" y1="11" x2="14" y2="17"></line></svg>`;

function createH3EditUI(node) {
    injectStylesOnce();
    cleanseAuxNullProps(node);
    let state = normalizeState(node.properties?.[PROP_KEY]);
    node.__h3edSlotsCollapsed = Boolean(state.slotsCollapsed);

    const getWidget = (name) => node.widgets?.find((w) => w.name === name);
    for (const wName of HIDDEN_WIDGET_NAMES) {
        hideWidgetSafe(node, wName);
    }
    const stateWidget = getWidget("edit_state");
    const ctrlAfterGen = getWidget("control_after_generate");
    const wSeed = getWidget("noise_seed");

    if (wSeed && (!wSeed.value || Number(wSeed.value) === 0)) {
        wSeed.value = rollSeed32();
    }

    let singleMaskImg = null;
    let trackMaskImgs = [];
    let manualTrackImgs = [];
    let lastSamTrackKey = "";

    const syncStateToWidget = () => {
        cleanseAuxNullProps(node);
        node.properties = node.properties || {};
        state.slotsCollapsed = Boolean(node.__h3edSlotsCollapsed);
        node.properties[PROP_KEY] = { ...state };
        if (stateWidget) {
            stateWidget.value = JSON.stringify({
                videoName: state.videoName,
                trimStart: state.trimStart,
                trimEnd: state.trimEnd,
                filmstripOn: state.filmstripOn,
                filmstripZoom: state.filmstripZoom,
                overlayOpacity: state.overlayOpacity,
                overlayVisible: state.overlayVisible,
                trackId: state.trackId,
                activeTab: state.activeTab,
                seedMode: state.seedMode,
                slotsCollapsed: state.slotsCollapsed,
                volume: state.volume,
                muted: state.muted,
                paintMode: state.paintMode,
                paintTool: state.paintTool,
                brushSize: state.brushSize,
                manualMaskPng: state.manualMaskPng,
                manualMaskRefTime: state.manualMaskRefTime,
                manualTrackId: state.manualTrackId,
                refImages: [...state.refImages],
            });
        }
        if (ctrlAfterGen) {
            ctrlAfterGen.value = state.seedMode === "randomize" ? "randomize" : "fixed";
        }
    };

    const root = document.createElement("div");
    root.className = "h3ed-root";
    root.addEventListener("wheel", (e) => e.stopPropagation(), { passive: true });

    // =================================================================
    // Top Status & Progress Bar (with I/O Collapse Button)
    // =================================================================
    const topBar = document.createElement("div");
    topBar.className = "h3ed-topbar";

    const topLeft = document.createElement("div");
    topLeft.style.cssText = "display:flex;align-items:center;gap:6px;min-width:0;";

    const ioBtn = document.createElement("button");
    ioBtn.className = "h3ed-io-btn";
    ioBtn.textContent = "▾ I/O (0→0)";

    const loadBtn = document.createElement("button");
    loadBtn.className = "h3ed-btn";
    loadBtn.textContent = "📂 Load Video";
    loadBtn.title = "Load a video file (MP4 / MOV / WEBM, etc.) — drag & drop onto the preview is also supported";
    loadBtn.style.cssText = "background:#2563eb;border-color:#3b82f6;color:#fff;font-weight:600;padding:3px 8px;";

    const fileInput = document.createElement("input");
    fileInput.type = "file";
    fileInput.accept = "video/*";
    fileInput.style.display = "none";
    loadBtn.onclick = () => fileInput.click();

    const infoLabel = document.createElement("span");
    infoLabel.style.cssText = "color:#9fb6d8;font-size:10px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;";
    infoLabel.textContent = "No video loaded";

    topLeft.append(ioBtn, loadBtn, fileInput, infoLabel);

    const statusWrap = document.createElement("div");
    statusWrap.style.cssText = "display:flex;align-items:center;gap:6px;flex-shrink:0;";

    const statusText = document.createElement("span");
    statusText.style.cssText = "font-size:10px;color:#8bbce8;max-width:190px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;";
    statusText.textContent = "Idle";

    const progTrack = document.createElement("div");
    progTrack.style.cssText = "width:60px;height:6px;background:#0c1016;border-radius:3px;overflow:hidden;border:1px solid #2b364a;";
    const progFill = document.createElement("div");
    progFill.style.cssText = "width:0%;height:100%;background:#38bdf8;transition:width 0.15s ease;";
    progTrack.appendChild(progFill);

    const progPct = document.createElement("span");
    progPct.style.cssText = "font-size:10px;color:#94a3b8;min-width:26px;text-align:right;";
    progPct.textContent = "0%";

    statusWrap.append(statusText, progTrack, progPct);
    topBar.append(topLeft, statusWrap);

    // =================================================================
    // Main 2-Column Smart Body
    // =================================================================
    const mainGrid = document.createElement("div");
    mainGrid.className = "h3ed-main";

    // ---------------- LEFT COLUMN ----------------
    const leftCol = document.createElement("div");
    leftCol.className = "h3ed-left";

    const previewStage = document.createElement("div");
    previewStage.style.cssText = `
        position: relative;
        width: 100%;
        flex: 1 1 auto;
        min-height: 110px;
        background: #0a0d12;
        border: 1px solid #273143;
        border-radius: 5px;
        overflow: hidden;
        display: flex;
        align-items: center;
        justify-content: center;
    `;

    const videoEl = document.createElement("video");
    videoEl.muted = false;
    videoEl.playsInline = true;
    videoEl.crossOrigin = "anonymous";
    videoEl.style.cssText = "max-width:100%;max-height:100%;display:block;object-fit:contain;";

    const overlayCanvas = document.createElement("canvas");
    overlayCanvas.style.cssText = "position:absolute;inset:0;width:100%;height:100%;pointer-events:none;";

    const dropHint = document.createElement("div");
    dropHint.style.cssText = "position:absolute;inset:0;display:flex;align-items:center;justify-content:center;color:#64748b;font-size:11.5px;pointer-events:none;";
    dropHint.textContent = "Drop MP4 / MOV / WEBM video here";

    const cursorRing = document.createElement("div");
    cursorRing.style.cssText = "position:absolute;left:0;top:0;border-radius:50%;pointer-events:none;box-sizing:border-box;display:none;z-index:6;will-change:transform;border:1.5px solid rgba(251,113,133,0.95);box-shadow:inset 0 0 0 1px rgba(255,255,255,0.65);";

    previewStage.append(videoEl, overlayCanvas, cursorRing, dropHint);

    const maskWorkCanvas = document.createElement("canvas");
    const maskBlurCanvas = document.createElement("canvas");
    const maskTintCanvas = document.createElement("canvas");
    const paintCanvas = document.createElement("canvas");
    paintCanvas.width = 512;
    paintCanvas.height = 288;
    let hasManualPaintPixels = false;
    const paintUndoStack = [];
    const MAX_PAINT_UNDO = 20;
    let hoverStagePos = null;
    let maskCacheValid = false;
    let overlayRafId = null;
    let overlayPendingRebuild = false;

    function scheduleOverlayRender(rebuildMask = false) {
        if (rebuildMask) {
            maskCacheValid = false;
            overlayPendingRebuild = true;
        }
        if (overlayRafId !== null) return;
        overlayRafId = requestAnimationFrame(() => {
            overlayRafId = null;
            const doRebuild = overlayPendingRebuild;
            overlayPendingRebuild = false;
            renderMaskOverlay(doRebuild, isPaintingStroke);
        });
    }

    function getVideoDrawRect() {
        const stageW = previewStage.clientWidth || 1;
        const stageH = previewStage.clientHeight || 1;
        const vw = videoEl.videoWidth || state.videoWidth || 0;
        const vh = videoEl.videoHeight || state.videoHeight || 0;
        if (!vw || !vh) return null;
        const scale = Math.min(stageW / vw, stageH / vh);
        const drawW = Math.max(1, Math.round(vw * scale));
        const drawH = Math.max(1, Math.round(vh * scale));
        const offX = Math.round((stageW - drawW) * 0.5);
        const offY = Math.round((stageH - drawH) * 0.5);
        return { stageW, stageH, vw, vh, drawW, drawH, offX, offY };
    }

    function ensurePaintCanvasAspect() {
        const vw = videoEl.videoWidth || state.videoWidth || 0;
        const vh = videoEl.videoHeight || state.videoHeight || 0;
        if (!vw || !vh) return;
        const maxSide = 512;
        const sc = Math.min(1.0, maxSide / Math.max(vw, vh));
        const tw = Math.max(32, Math.round(vw * sc));
        const th = Math.max(32, Math.round(vh * sc));
        if (paintCanvas.width === tw && paintCanvas.height === th) return;

        let backup = null;
        if (hasManualPaintPixels) {
            backup = document.createElement("canvas");
            backup.width = paintCanvas.width;
            backup.height = paintCanvas.height;
            backup.getContext("2d").drawImage(paintCanvas, 0, 0);
        }
        paintCanvas.width = tw;
        paintCanvas.height = th;
        const pctx = paintCanvas.getContext("2d");
        pctx.clearRect(0, 0, tw, th);
        if (backup) {
            pctx.drawImage(backup, 0, 0, tw, th);
        }
    }

    function checkPaintCanvasHasPixels() {
        const pctx = paintCanvas.getContext("2d", { willReadFrequently: true });
        const data = pctx.getImageData(0, 0, paintCanvas.width, paintCanvas.height).data;
        for (let i = 3; i < data.length; i += 4) {
            if (data[i] > 0) return true;
        }
        return false;
    }

    function pushPaintUndo() {
        try {
            const pctx = paintCanvas.getContext("2d", { willReadFrequently: true });
            const snap = pctx.getImageData(0, 0, paintCanvas.width, paintCanvas.height);
            paintUndoStack.push(snap);
            if (paintUndoStack.length > MAX_PAINT_UNDO) paintUndoStack.shift();
        } catch {}
    }

    function commitManualPaintState() {
        hasManualPaintPixels = checkPaintCanvasHasPixels();
        state.manualMaskPng = hasManualPaintPixels ? paintCanvas.toDataURL("image/png") : "";
        state.manualMaskRefTime = hasManualPaintPixels ? (Number(videoEl.currentTime) || 0) : -1;
        manualTrackImgs = [];
        state.manualTrackId = "";
        lastMaskRenderSig = "";
        maskCacheValid = false;
        syncStateToWidget();
        renderMaskOverlay(true);
    }

    function clearManualPaint(silent = false) {
        const pctx = paintCanvas.getContext("2d");
        pctx.clearRect(0, 0, paintCanvas.width, paintCanvas.height);
        paintUndoStack.length = 0;
        hasManualPaintPixels = false;
        state.manualMaskPng = "";
        state.manualMaskRefTime = -1;
        manualTrackImgs = [];
        state.manualTrackId = "";
        lastMaskRenderSig = "";
        maskCacheValid = false;
        if (!silent) {
            syncStateToWidget();
            renderMaskOverlay(true);
        }
    }

    function loadManualMaskFromDataUrl(dataUrl) {
        paintUndoStack.length = 0;
        const pctx = paintCanvas.getContext("2d");
        pctx.clearRect(0, 0, paintCanvas.width, paintCanvas.height);
        if (!dataUrl || typeof dataUrl !== "string") {
            hasManualPaintPixels = false;
            renderMaskOverlay();
            return;
        }
        const im = new Image();
        im.onload = () => {
            ensurePaintCanvasAspect();
            const ctx2 = paintCanvas.getContext("2d");
            ctx2.clearRect(0, 0, paintCanvas.width, paintCanvas.height);
            ctx2.drawImage(im, 0, 0, paintCanvas.width, paintCanvas.height);
            hasManualPaintPixels = checkPaintCanvasHasPixels();
            renderMaskOverlay();
        };
        im.src = dataUrl;
    }

    function getCurrentRelFrameIdx(startIdx, totalFrames, timeOverride = null) {
        const dur = videoEl.duration || state.videoDuration || 0;
        if (dur <= 0) return 0;
        const t = clamp(
            timeOverride !== null && Number.isFinite(Number(timeOverride)) ? Number(timeOverride) : (videoEl.currentTime || 0),
            0,
            dur
        );
        const fps = Number(state.trackFps || state.fps || 24) || 24;
        const totalF = Math.max(1, totalFrames || Math.round(dur * fps));
        let curF;
        if (fps > 1 && totalF > 1 && Math.abs(dur - totalF / fps) < 0.6) {
            curF = clamp(Math.round(t * fps), 0, totalF - 1);
        } else {
            curF = clamp(Math.round((t / dur) * (totalF - 1)), 0, totalF - 1);
        }
        return curF - (startIdx || 0);
    }

    function getActiveMaskImage(timeOverride = null) {
        if (!state.overlayVisible) return null;
        const dur = videoEl.duration || state.videoDuration || 0;
        if (trackMaskImgs.length > 0 && dur > 0) {
            const rel = getCurrentRelFrameIdx(state.trackStartIdx, state.trackTotalFrames, timeOverride);
            if (rel >= -1 && rel <= trackMaskImgs.length) {
                return trackMaskImgs[clamp(rel, 0, trackMaskImgs.length - 1)];
            }
            return null;
        }
        return singleMaskImg;
    }

    function createMaskImageList(b64List) {
        return (b64List || []).map((b64) => {
            const im = new Image();
            im.decoding = "async";
            im.src = b64;
            return im;
        });
    }

    async function waitImageReady(im, timeoutMs = 2500) {
        if (!im) return;
        if (im.complete) return;
        if (typeof im.decode === "function") {
            try {
                await Promise.race([
                    im.decode(),
                    new Promise((resolve) => setTimeout(resolve, timeoutMs)),
                ]);
                return;
            } catch {}
        }
        if (im.complete) return;
        await new Promise((resolve) => {
            let settled = false;
            const done = () => {
                if (settled) return;
                settled = true;
                clearTimeout(tid);
                im.removeEventListener("load", done);
                im.removeEventListener("error", done);
                resolve();
            };
            const tid = setTimeout(done, timeoutMs);
            im.addEventListener("load", done);
            im.addEventListener("error", done);
        });
    }

    function warmDecodeMaskList(imgs) {
        if (!Array.isArray(imgs) || imgs.length === 0) return;
        for (const im of imgs) {
            if (!im || (im.complete && im.naturalWidth > 0)) continue;
            if (typeof im.decode === "function") {
                im.decode().catch(() => {});
            }
        }
    }

    function getActiveManualMaskImage(ignorePaintMode = false, timeOverride = null) {
        if (!state.overlayVisible) return null;
        if (!ignorePaintMode && state.paintMode) return null;
        const trackOn = getWidget("manual_mask_track")?.value !== false;
        if (!trackOn) return null;
        const dur = videoEl.duration || state.videoDuration || 0;
        if (manualTrackImgs.length > 0 && dur > 0) {
            const rel = getCurrentRelFrameIdx(state.manualTrackStartIdx, state.manualTrackTotalFrames, timeOverride);
            if (rel >= -1 && rel <= manualTrackImgs.length) {
                return manualTrackImgs[clamp(rel, 0, manualTrackImgs.length - 1)];
            }
            return null;
        }
        return null;
    }

    function hasSamMaskSource() {
        if (trackMaskImgs.length > 0 || singleMaskImg) return true;
        return Boolean(String(getWidget("sam3_prompt")?.value ?? "").trim());
    }

    function updateCursorRing() {
        if (!state.paintMode || !hoverStagePos) {
            if (cursorRing.style.display !== "none") cursorRing.style.display = "none";
            return;
        }
        const rect = getVideoDrawRect();
        if (!rect) {
            if (cursorRing.style.display !== "none") cursorRing.style.display = "none";
            return;
        }
        const diam = Math.max(4, Math.round(state.brushSize * (rect.drawW / Math.max(1, paintCanvas.width))));
        const half = diam * 0.5;
        const isEraser = state.paintTool === "eraser";
        cursorRing.style.display = "block";
        cursorRing.style.width = `${diam}px`;
        cursorRing.style.height = `${diam}px`;
        cursorRing.style.borderColor = isEraser ? "rgba(56,189,248,0.95)" : "rgba(251,113,133,0.95)";
        cursorRing.style.transform = `translate3d(${(hoverStagePos.x - half).toFixed(1)}px, ${(hoverStagePos.y - half).toFixed(1)}px, 0)`;
    }

    let lastMaskRenderSig = "";

    function renderMaskOverlay(rebuildMask = true, fastPreview = false, timeOverride = null) {
        const stageW = previewStage.clientWidth || 1;
        const stageH = previewStage.clientHeight || 1;
        if (overlayCanvas.width !== stageW || overlayCanvas.height !== stageH) {
            overlayCanvas.width = stageW;
            overlayCanvas.height = stageH;
            maskCacheValid = false;
            lastMaskRenderSig = "";
        }
        const ctx = overlayCanvas.getContext("2d");
        ctx.clearRect(0, 0, stageW, stageH);

        const rect = getVideoDrawRect();
        if (!rect) {
            updateCursorRing();
            return;
        }
        const { vw, drawW, drawH, offX, offY } = rect;

        const mImg = getActiveMaskImage(timeOverride);
        const mManualImg = getActiveManualMaskImage(false, timeOverride);
        if (mImg && !mImg.complete && !mImg.__h3edHooked) {
            mImg.__h3edHooked = true;
            mImg.addEventListener("load", () => scheduleOverlayRender(true), { once: true });
        }
        if (mManualImg && !mManualImg.complete && !mManualImg.__h3edHooked) {
            mManualImg.__h3edHooked = true;
            mManualImg.addEventListener("load", () => scheduleOverlayRender(true), { once: true });
        }

        const hasSam = Boolean(mImg && mImg.complete && mImg.naturalWidth);
        const manualTrackOn = getWidget("manual_mask_track")?.value !== false;
        const manualTrackActive = Boolean(!state.paintMode && manualTrackOn && manualTrackImgs.length > 0);
        const hasTrackedManual = Boolean(manualTrackActive && mManualImg && mManualImg.complete && mManualImg.naturalWidth);
        const useStaticPaint = Boolean(hasManualPaintPixels && !manualTrackActive);
        const hasPaint = Boolean(state.overlayVisible && (hasTrackedManual || useStaticPaint));
        const opacity = clamp(state.overlayOpacity, 0, 1);

        if (state.overlayVisible && (hasSam || hasPaint) && opacity > 0.001) {
            const growVal = Number(getWidget("mask_grow")?.value ?? 0) || 0;
            const blurVal = fastPreview ? 0 : (Number(getWidget("mask_blur")?.value ?? 0) || 0);
            const invertVal = Boolean(getWidget("mask_invert")?.value);
            const isPlayingNow = Boolean(!videoEl.paused && !videoEl.ended && !state.paintMode);
            const maxW = fastPreview ? 180 : (isPlayingNow ? 240 : 480);
            const samIdxKey = hasSam ? (trackMaskImgs.indexOf(mImg)) : -2;
            const manIdxKey = hasTrackedManual ? (manualTrackImgs.indexOf(mManualImg)) : -2;
            const renderSig = `${state.trackId}|${samIdxKey}|${state.manualTrackId}|${manIdxKey}|${useStaticPaint ? 1 : 0}|${growVal}|${blurVal}|${invertVal ? 1 : 0}|${opacity.toFixed(2)}|${maxW}`;
            const needTintRebuild = Boolean(
                !maskCacheValid ||
                !maskTintCanvas.width ||
                !maskTintCanvas.height ||
                useStaticPaint ||
                (rebuildMask && renderSig !== lastMaskRenderSig)
            );
            if (needTintRebuild) {
                const w = Math.min(maxW, Math.max(drawW, isPlayingNow ? drawW : Math.min(maxW, vw)));
                const h = Math.max(16, Math.round(drawH * (w / Math.max(1, drawW))));
                if (maskWorkCanvas.width !== w || maskWorkCanvas.height !== h) {
                    maskWorkCanvas.width = w;
                    maskWorkCanvas.height = h;
                }
                const wctx = maskWorkCanvas.getContext("2d", { willReadFrequently: true });
                wctx.globalCompositeOperation = "source-over";
                wctx.fillStyle = "#000000";
                wctx.fillRect(0, 0, w, h);

                if (hasSam) {
                    wctx.drawImage(mImg, 0, 0, w, h);
                }
                // Manual paint (Brush add / Eraser carve) always overrides SAM 3.1 mask
                if (hasTrackedManual) {
                    wctx.drawImage(mManualImg, 0, 0, w, h);
                } else if (useStaticPaint) {
                    wctx.drawImage(paintCanvas, 0, 0, w, h);
                }

                // Match nodes.py exact pipeline order:
                // 1) Morphological Grow/Shrink (true spatial dilation/erosion) -> 2) Gaussian Blur -> 3) Invert
                const pxScale = w / Math.max(1, vw);
                const scaledGrow = growVal * pxScale;
                if (Math.abs(scaledGrow) > 0.01) {
                    const rawImg = wctx.getImageData(0, 0, w, h);
                    const rd = rawImg.data;
                    const nPx = w * h;
                    const graySrc = new Uint8Array(nPx);
                    for (let p = 0; p < nPx; p++) {
                        graySrc[p] = rd[p * 4];
                    }
                    const morphed = applyFractionalMorph2D(graySrc, w, h, scaledGrow);
                    for (let p = 0; p < nPx; p++) {
                        const mv = morphed[p];
                        const j = p * 4;
                        rd[j] = mv;
                        rd[j + 1] = mv;
                        rd[j + 2] = mv;
                        rd[j + 3] = 255;
                    }
                    wctx.putImageData(rawImg, 0, 0);
                }

                let srcCtx = wctx;
                // OpenCV GaussianBlur in nodes.py uses sigmaX = blur * 0.5
                const scaledBlur = Math.max(0, blurVal * 0.5 * pxScale);
                if (scaledBlur > 0.15) {
                    if (maskBlurCanvas.width !== w || maskBlurCanvas.height !== h) {
                        maskBlurCanvas.width = w;
                        maskBlurCanvas.height = h;
                    }
                    const bctx = maskBlurCanvas.getContext("2d", { willReadFrequently: true });
                    bctx.clearRect(0, 0, w, h);
                    bctx.filter = `blur(${scaledBlur.toFixed(2)}px)`;
                    bctx.drawImage(maskWorkCanvas, 0, 0, w, h);
                    bctx.filter = "none";
                    srcCtx = bctx;
                }

                const imgData = srcCtx.getImageData(0, 0, w, h);
                const d = imgData.data;
                for (let i = 0; i < d.length; i += 4) {
                    let v = d[i];
                    if (invertVal) v = 255 - v;
                    d[i] = 244;
                    d[i + 1] = 63;
                    d[i + 2] = 94;
                    d[i + 3] = Math.round(v * opacity);
                }

                if (maskTintCanvas.width !== w || maskTintCanvas.height !== h) {
                    maskTintCanvas.width = w;
                    maskTintCanvas.height = h;
                }
                maskTintCanvas.getContext("2d").putImageData(imgData, 0, 0);
                maskCacheValid = !fastPreview;
                lastMaskRenderSig = fastPreview ? "" : renderSig;
            }

            ctx.save();
            ctx.imageSmoothingEnabled = true;
            ctx.drawImage(maskTintCanvas, offX, offY, drawW, drawH);
            ctx.restore();
        } else {
            maskCacheValid = false;
        }
        updateCursorRing();
    }

    // Manual Paint pointer handlers on overlayCanvas
    let isPaintingStroke = false;
    let lastPaintPt = null;

    function clientToPaintCoords(ev) {
        const rect = getVideoDrawRect();
        if (!rect) return null;
        const cRect = overlayCanvas.getBoundingClientRect();
        if (!cRect.width || !cRect.height) return null;
        // Convert viewport-scaled client coords back to unscaled local canvas coords (fixes ComfyUI canvas zoom drift)
        const sx = (ev.clientX - cRect.left) * (rect.stageW / cRect.width);
        const sy = (ev.clientY - cRect.top) * (rect.stageH / cRect.height);
        hoverStagePos = { x: sx, y: sy };
        const nx = (sx - rect.offX) / Math.max(1, rect.drawW);
        const ny = (sy - rect.offY) / Math.max(1, rect.drawH);
        return {
            px: nx * paintCanvas.width,
            py: ny * paintCanvas.height,
            inside: nx >= -0.05 && nx <= 1.05 && ny >= -0.05 && ny <= 1.05,
        };
    }

    function drawPaintSegment(p0, p1) {
        const pctx = paintCanvas.getContext("2d");
        const isEraser = state.paintTool === "eraser";
        const eraseOverSam = isEraser && hasSamMaskSource();
        pctx.save();
        pctx.lineCap = "round";
        pctx.lineJoin = "round";
        pctx.lineWidth = Math.max(2, state.brushSize);
        if (isEraser && !eraseOverSam) {
            pctx.globalCompositeOperation = "destination-out";
            pctx.strokeStyle = "rgba(0,0,0,1)";
            pctx.fillStyle = "rgba(0,0,0,1)";
        } else {
            pctx.globalCompositeOperation = "source-over";
            const col = isEraser ? "#000000" : "#ffffff";
            pctx.strokeStyle = col;
            pctx.fillStyle = col;
        }
        pctx.beginPath();
        if (!p0 || (Math.abs(p1.px - p0.px) < 0.5 && Math.abs(p1.py - p0.py) < 0.5)) {
            pctx.arc(p1.px, p1.py, Math.max(1, state.brushSize * 0.5), 0, Math.PI * 2);
            pctx.fill();
        } else {
            pctx.moveTo(p0.px, p0.py);
            pctx.lineTo(p1.px, p1.py);
            pctx.stroke();
        }
        pctx.restore();
        hasManualPaintPixels = true;
        state.manualMaskRefTime = Number(videoEl.currentTime) || 0;
    }

    overlayCanvas.addEventListener("mousedown", (e) => {
        if (state.paintMode) e.stopPropagation();
    });
    overlayCanvas.addEventListener("pointerdown", (e) => {
        if (!state.paintMode || e.button !== 0) return;
        e.stopPropagation();
        e.preventDefault();
        if (!videoEl.videoWidth) return;
        ensurePaintCanvasAspect();
        const pt = clientToPaintCoords(e);
        if (!pt || !pt.inside) return;
        pushPaintUndo();
        isPaintingStroke = true;
        lastPaintPt = pt;
        try { overlayCanvas.setPointerCapture?.(e.pointerId); } catch {}
        updateCursorRing();
        drawPaintSegment(null, pt);
        scheduleOverlayRender(true);
    });
    overlayCanvas.addEventListener("pointermove", (e) => {
        if (!state.paintMode) return;
        const pt = clientToPaintCoords(e);
        updateCursorRing();
        if (isPaintingStroke && pt) {
            e.stopPropagation();
            if ((e.buttons & 1) === 0) {
                isPaintingStroke = false;
                lastPaintPt = null;
                commitManualPaintState();
                return;
            }
            drawPaintSegment(lastPaintPt, pt);
            lastPaintPt = pt;
            scheduleOverlayRender(true);
        }
    });
    const endPaintStroke = (e) => {
        if (!isPaintingStroke) return;
        isPaintingStroke = false;
        lastPaintPt = null;
        try {
            if (e?.pointerId != null && overlayCanvas.hasPointerCapture?.(e.pointerId)) {
                overlayCanvas.releasePointerCapture(e.pointerId);
            }
        } catch {}
        commitManualPaintState();
    };
    overlayCanvas.addEventListener("pointerup", endPaintStroke);
    overlayCanvas.addEventListener("pointercancel", endPaintStroke);
    overlayCanvas.addEventListener("pointerleave", () => {
        hoverStagePos = null;
        updateCursorRing();
    });

    // Filmstrip Trim Bar
    const trimSection = document.createElement("div");
    trimSection.style.cssText = "display:flex;flex-direction:column;gap:4px;padding:4px 6px;background:#171d29;border:1px solid #263144;border-radius:5px;flex-shrink:0;";

    const trimCtrlRow = document.createElement("div");
    trimCtrlRow.style.cssText = "display:flex;align-items:center;justify-content:space-between;gap:4px;flex-wrap:wrap;";

    const playCtrlLeft = document.createElement("div");
    playCtrlLeft.style.cssText = "display:flex;align-items:center;gap:6px;min-width:0;overflow:hidden;";
    const curTimeEl = document.createElement("span");
    curTimeEl.style.cssText = "font-size:10px;color:#dce4f2;font-variant-numeric:tabular-nums;white-space:nowrap;";
    curTimeEl.title = "Current playback position / total duration";
    curTimeEl.textContent = "0.00s / 0.00s";
    const rangeInfoEl = document.createElement("span");
    rangeInfoEl.style.cssText = "font-size:10px;color:#93c5fd;font-variant-numeric:tabular-nums;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;";
    rangeInfoEl.title = "Trimmed duration (start–end, frame count; shows →17k+5 when padding is added)";
    rangeInfoEl.textContent = "Trim: 0.00s (0.00s–0.00s, 0f)";
    playCtrlLeft.append(curTimeEl, rangeInfoEl);

    const trimCtrlRight = document.createElement("div");
    trimCtrlRight.style.cssText = "display:flex;align-items:center;gap:3px;";
    const filmToggleBtn = document.createElement("button");
    filmToggleBtn.className = "h3ed-btn";
    filmToggleBtn.title = "Toggle filmstrip frame thumbnails ON / OFF";
    const zoomOutBtn = document.createElement("button");
    zoomOutBtn.className = "h3ed-btn";
    zoomOutBtn.textContent = "-";
    zoomOutBtn.title = "Decrease filmstrip thumbnail density";
    const zoomResetBtn = document.createElement("button");
    zoomResetBtn.className = "h3ed-btn";
    zoomResetBtn.title = "Reset filmstrip zoom to 1.0x";
    const zoomInBtn = document.createElement("button");
    zoomInBtn.className = "h3ed-btn";
    zoomInBtn.textContent = "+";
    zoomInBtn.title = "Increase filmstrip thumbnail density";
    const allRangeBtn = document.createElement("button");
    allRangeBtn.className = "h3ed-btn";
    allRangeBtn.textContent = "All";
    allRangeBtn.title = "Reset trim range to full video (0%–100%)";
    trimCtrlRight.append(filmToggleBtn, zoomOutBtn, zoomResetBtn, zoomInBtn, allRangeBtn);
    trimCtrlRow.append(playCtrlLeft, trimCtrlRight);

    const trimArea = document.createElement("div");
    trimArea.title = "Click to seek / Drag left & right handles to trim / Shift+Click to snap nearest trim edge";
    trimArea.style.cssText = "position:relative;width:100%;height:var(--h3ed-film-h, 42px);background:#0c1016;border:1px solid #2d394e;border-radius:4px;overflow:hidden;cursor:pointer;";

    const filmCanvas = document.createElement("canvas");
    filmCanvas.style.cssText = "position:absolute;inset:0;width:100%;height:100%;display:block;";
    const leftDim = document.createElement("div");
    leftDim.style.cssText = "position:absolute;top:0;bottom:0;left:0;background:rgba(5,8,14,0.68);pointer-events:none;";
    const rightDim = document.createElement("div");
    rightDim.style.cssText = "position:absolute;top:0;bottom:0;right:0;background:rgba(5,8,14,0.68);pointer-events:none;";
    const selBox = document.createElement("div");
    selBox.style.cssText = "position:absolute;top:0;bottom:0;border-top:2px solid #38bdf8;border-bottom:2px solid #38bdf8;box-sizing:border-box;pointer-events:none;";

    const makeHandle = (side) => {
        const h = document.createElement("div");
        h.title = side === "left" ? "Drag to adjust trim start" : "Drag to adjust trim end";
        h.style.cssText = `
            position:absolute;top:0;bottom:0;width:12px;background:#38bdf8;cursor:ew-resize;z-index:4;
            display:flex;align-items:center;justify-content:center;
            border-radius:${side === "left" ? "3px 0 0 3px" : "0 3px 3px 0"};
        `;
        h.innerHTML = `<div style="width:2px;height:14px;background:#0b1220;border-radius:1px;"></div>`;
        return h;
    };
    const leftHandle = makeHandle("left");
    const rightHandle = makeHandle("right");
    const playhead = document.createElement("div");
    playhead.style.cssText = "position:absolute;top:0;bottom:0;width:2px;background:#f43f5e;pointer-events:none;z-index:5;";

    trimArea.append(filmCanvas, leftDim, rightDim, selBox, leftHandle, rightHandle, playhead);

    // Playback Controls Bar (matches jvX-Video Loader / jvX-Preview Video / jvX-Audio Loader)
    const controlsBar = document.createElement("div");
    controlsBar.style.cssText = "display:flex;align-items:center;gap:4px;";

    const markInBtn = document.createElement("button");
    markInBtn.type = "button";
    markInBtn.className = "h3ed-btn";
    markInBtn.textContent = "[IN";
    markInBtn.title = "Set trim start (IN) to current frame";
    markInBtn.style.cssText = "padding:2px 5px;color:#7dd3fc;border-color:#2e5a88;font-weight:700;text-align:center;flex-shrink:0;";

    const stepBackBtn = document.createElement("button");
    stepBackBtn.type = "button";
    stepBackBtn.className = "h3ed-btn";
    stepBackBtn.textContent = "◀|";
    stepBackBtn.title = "Previous frame (-1f / Shift+Click: -5f)";
    stepBackBtn.style.cssText = "min-width:24px;padding:2px 5px;text-align:center;flex-shrink:0;";

    const playBtn = document.createElement("button");
    playBtn.type = "button";
    playBtn.className = "h3ed-btn h3ed-play-btn";
    playBtn.textContent = "▶";
    playBtn.title = "Play / Pause within the trimmed range";
    playBtn.style.cssText = "min-width:26px;text-align:center;flex-shrink:0;";

    const stepFwdBtn = document.createElement("button");
    stepFwdBtn.type = "button";
    stepFwdBtn.className = "h3ed-btn";
    stepFwdBtn.textContent = "|▶";
    stepFwdBtn.title = "Next frame (+1f / Shift+Click: +5f)";
    stepFwdBtn.style.cssText = "min-width:24px;padding:2px 5px;text-align:center;flex-shrink:0;";

    const markOutBtn = document.createElement("button");
    markOutBtn.type = "button";
    markOutBtn.className = "h3ed-btn";
    markOutBtn.textContent = "OUT]";
    markOutBtn.title = "Set trim end (OUT) to current frame";
    markOutBtn.style.cssText = "padding:2px 5px;color:#7dd3fc;border-color:#2e5a88;font-weight:700;text-align:center;flex-shrink:0;";

    const seekSlider = document.createElement("input");
    seekSlider.type = "range";
    seekSlider.min = "0";
    seekSlider.max = "1000";
    seekSlider.step = "1";
    seekSlider.value = "0";
    seekSlider.title = "Seek video position";
    seekSlider.style.cssText = "flex:1 1 auto;min-width:50px;height:14px;cursor:pointer;accent-color:#38bdf8;";

    const muteBtn = document.createElement("button");
    muteBtn.type = "button";
    muteBtn.className = "h3ed-btn";
    muteBtn.textContent = "🔊";
    muteBtn.title = "Toggle preview audio mute";
    muteBtn.style.cssText = "min-width:26px;text-align:center;flex-shrink:0;";

    const volSlider = document.createElement("input");
    volSlider.type = "range";
    volSlider.min = "0";
    volSlider.max = "100";
    volSlider.step = "1";
    volSlider.value = String(Math.round(state.volume * 100));
    volSlider.title = "Preview audio volume";
    volSlider.style.cssText = "width:58px;height:14px;cursor:pointer;accent-color:#38bdf8;flex-shrink:0;";

    for (const el of [markInBtn, stepBackBtn, playBtn, stepFwdBtn, markOutBtn, seekSlider, muteBtn, volSlider]) {
        el.addEventListener("pointerdown", (e) => e.stopPropagation());
        el.addEventListener("mousedown", (e) => e.stopPropagation());
    }

    controlsBar.append(markInBtn, stepBackBtn, playBtn, stepFwdBtn, markOutBtn, seekSlider, muteBtn, volSlider);
    trimSection.append(trimCtrlRow, trimArea, controlsBar);

    const stripVideo = document.createElement("video");
    stripVideo.muted = true;
    stripVideo.playsInline = true;
    stripVideo.crossOrigin = "anonymous";
    let stripJobId = 0;
    let filmResizeTimerId = null;
    let lastFilmW = 0;
    let lastFilmH = 0;

    function scheduleFilmstripRedraw(delayMs = 140) {
        if (!state.videoName) return;
        if (filmResizeTimerId !== null) clearTimeout(filmResizeTimerId);
        filmResizeTimerId = setTimeout(() => {
            filmResizeTimerId = null;
            if (!isLiveGraphNode(node) || !state.videoName) return;
            const curW = trimArea.clientWidth || 0;
            const curH = trimArea.clientHeight || 0;
            if (Math.abs(curW - lastFilmW) >= 4 || Math.abs(curH - lastFilmH) >= 3) {
                drawFilmstrip();
            }
        }, delayMs);
    }

    async function drawFilmstrip() {
        const w = Math.max(120, trimArea.clientWidth || 320);
        const h = Math.max(24, trimArea.clientHeight || 42);
        lastFilmW = w;
        lastFilmH = h;
        filmCanvas.width = w;
        filmCanvas.height = h;
        const ctx = filmCanvas.getContext("2d");
        ctx.fillStyle = "#0c1016";
        ctx.fillRect(0, 0, w, h);

        if (!state.filmstripOn) {
            ctx.strokeStyle = "#263246";
            for (let i = 1; i < 16; i++) {
                const x = Math.round((w * i) / 16) + 0.5;
                ctx.beginPath();
                ctx.moveTo(x, h * 0.25);
                ctx.lineTo(x, h * 0.75);
                ctx.stroke();
            }
            return;
        }
        const srcUrl = videoEl.src;
        const dur = videoEl.duration || state.videoDuration || 0;
        if (!srcUrl || !dur || !isFinite(dur)) return;

        const jobId = ++stripJobId;
        if (stripVideo.src !== srcUrl) {
            stripVideo.src = srcUrl;
            await new Promise((resolve) => {
                const done = () => {
                    stripVideo.removeEventListener("loadedmetadata", done);
                    stripVideo.removeEventListener("error", done);
                    resolve();
                };
                stripVideo.addEventListener("loadedmetadata", done);
                stripVideo.addEventListener("error", done);
            });
        }
        if (jobId !== stripJobId || !stripVideo.videoWidth) return;

        const aspect = stripVideo.videoWidth / Math.max(1, stripVideo.videoHeight);
        const baseTileW = Math.max(22, Math.round(h * aspect));
        const tileW = Math.max(16, Math.round(baseTileW / clamp(state.filmstripZoom, 0.5, 4.0)));
        const count = Math.min(44, Math.max(4, Math.ceil(w / tileW)));
        const stepW = w / count;

        for (let i = 0; i < count; i++) {
            if (jobId !== stripJobId) return;
            const t = count === 1 ? 0 : (i / (count - 1)) * Math.max(0.01, dur - 0.04);
            await new Promise((resolve) => {
                const onSeeked = () => {
                    stripVideo.removeEventListener("seeked", onSeeked);
                    resolve();
                };
                stripVideo.addEventListener("seeked", onSeeked);
                try {
                    stripVideo.currentTime = clamp(t, 0, Math.max(0, dur - 0.02));
                } catch {
                    stripVideo.removeEventListener("seeked", onSeeked);
                    resolve();
                }
            });
            if (jobId !== stripJobId) return;
            ctx.drawImage(stripVideo, Math.floor(i * stepW), 0, Math.ceil(stepW) + 1, h);
        }
    }

    // SAM 3.1 Bar
    const samBar = document.createElement("div");
    samBar.style.cssText = "display:flex;flex-direction:column;gap:4px;padding:5px 6px;background:#171d29;border:1px solid #263144;border-radius:5px;flex-shrink:0;";

    const samRow1 = document.createElement("div");
    samRow1.style.cssText = "display:flex;align-items:center;gap:4px;";

    const wSamPrompt = getWidget("sam3_prompt");
    const samPromptInput = document.createElement("input");
    samPromptInput.type = "text";
    samPromptInput.placeholder = "SAM 3.1 mask target (e.g. person, car, jacket)...";
    samPromptInput.title = "Target object for SAM 3.1 segmentation (leave empty to edit the full frame)";
    samPromptInput.value = String(wSamPrompt?.value ?? "");
    samPromptInput.style.cssText = "flex:1;min-width:60px;height:22px;padding:0 6px;background:#0d1118;color:#e2e8f0;border:1px solid #2c384e;border-radius:4px;font-size:10.5px;outline:none;user-select:text;";
    samPromptInput.addEventListener("input", () => {
        if (wSamPrompt) wSamPrompt.value = samPromptInput.value;
    });

    const previewMaskBtn = document.createElement("button");
    previewMaskBtn.className = "h3ed-btn";
    previewMaskBtn.textContent = "🎯 Preview";
    previewMaskBtn.title = "Segment the current preview frame with SAM 3.1";
    previewMaskBtn.style.cssText = "background:#0e7490;border-color:#06b6d4;color:#fff;";

    const trackMaskBtn = document.createElement("button");
    trackMaskBtn.className = "h3ed-btn";
    trackMaskBtn.textContent = "🎬 Track";
    trackMaskBtn.title = "Track SAM 3.1 mask and/or manual Edit Mask (camera pan/tilt/zoom) across the trimmed range";
    trackMaskBtn.style.cssText = "background:#6d28d9;border-color:#8b5cf6;color:#fff;";

    const clearMaskBtn = document.createElement("button");
    clearMaskBtn.className = "h3ed-btn";
    clearMaskBtn.textContent = "✕";
    clearMaskBtn.title = "Clear SAM 3.1 prompt, preview, and cached mask";

    for (const el of [samPromptInput, previewMaskBtn, trackMaskBtn, clearMaskBtn]) {
        el.addEventListener("pointerdown", (e) => e.stopPropagation());
        el.addEventListener("mousedown", (e) => e.stopPropagation());
    }
    samRow1.append(samPromptInput, previewMaskBtn, trackMaskBtn, clearMaskBtn);

    const samRow2 = document.createElement("div");
    samRow2.style.cssText = "display:flex;align-items:center;gap:4px;flex-wrap:wrap;font-size:10px;color:#94a3b8;";

    const overlayToggleBtn = document.createElement("button");
    overlayToggleBtn.className = "h3ed-btn";
    overlayToggleBtn.title = "Toggle mask overlay visibility on the video preview";

    const opWrap = document.createElement("label");
    opWrap.style.cssText = "display:flex;align-items:center;gap:3px;flex-shrink:0;";
    opWrap.title = "Mask overlay opacity in the preview (does not affect generation output)";
    opWrap.textContent = "Op";
    const opSlider = document.createElement("input");
    opSlider.type = "range";
    opSlider.min = "0";
    opSlider.max = "1";
    opSlider.step = "0.05";
    opSlider.value = String(state.overlayOpacity);
    opSlider.style.cssText = "width:48px;cursor:pointer;accent-color:#f43f5e;";
    opWrap.appendChild(opSlider);

    const paintSep = document.createElement("span");
    paintSep.style.cssText = "width:1px;height:14px;background:#2b364a;margin:0 1px;flex-shrink:0;";

    // Manual Paint Controls (inline on Mask: ON row; works standalone or as refinement over SAM 3.1)
    const paintModeBtn = document.createElement("button");
    paintModeBtn.type = "button";
    paintModeBtn.className = "h3ed-btn h3ed-btn-ico";
    paintModeBtn.textContent = "Edit Mask";
    paintModeBtn.title = "Toggle Manual Mask Edit mode on the preview (standalone or refine over SAM 3.1)";

    const brushToolBtn = document.createElement("button");
    brushToolBtn.type = "button";
    brushToolBtn.className = "h3ed-btn h3ed-btn-ico";
    brushToolBtn.innerHTML = `${BRUSH_SVG}<span>Brush</span>`;
    brushToolBtn.title = "Paint mask area (add)";

    const eraserToolBtn = document.createElement("button");
    eraserToolBtn.type = "button";
    eraserToolBtn.className = "h3ed-btn h3ed-btn-ico";
    eraserToolBtn.innerHTML = `${ERASER_SVG}<span>Eraser</span>`;
    eraserToolBtn.title = "Erase mask area (also erases SAM 3.1 mask regions)";

    const sizeWrap = document.createElement("label");
    sizeWrap.style.cssText = "display:flex;align-items:center;gap:3px;font-size:10px;color:#94a3b8;flex-shrink:0;";
    sizeWrap.title = "Brush / Eraser diameter";
    sizeWrap.textContent = "Size";
    const brushSizeSlider = document.createElement("input");
    brushSizeSlider.type = "range";
    brushSizeSlider.min = "4";
    brushSizeSlider.max = "140";
    brushSizeSlider.step = "2";
    brushSizeSlider.value = String(state.brushSize);
    brushSizeSlider.style.cssText = "width:52px;cursor:pointer;accent-color:#fb7185;";
    const brushSizeVal = document.createElement("span");
    brushSizeVal.style.cssText = "min-width:20px;text-align:right;font-variant-numeric:tabular-nums;color:#cbd5e1;";
    brushSizeVal.textContent = String(state.brushSize);
    sizeWrap.append(brushSizeSlider, brushSizeVal);

    const undoPaintBtn = document.createElement("button");
    undoPaintBtn.type = "button";
    undoPaintBtn.className = "h3ed-btn h3ed-btn-ico";
    undoPaintBtn.innerHTML = UNDO_SVG;
    undoPaintBtn.title = "Undo last paint stroke";

    const clearPaintBtn = document.createElement("button");
    clearPaintBtn.type = "button";
    clearPaintBtn.className = "h3ed-btn h3ed-btn-ico";
    clearPaintBtn.innerHTML = TRASH_SVG;
    clearPaintBtn.title = "Clear manual mask paint (keeps SAM 3.1 mask intact)";

    const samStatus = document.createElement("span");
    samStatus.style.cssText = "color:#94a3b8;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1 1 56px;min-width:0;text-align:right;";
    samStatus.textContent = "SAM 3.1 ready";

    for (const el of [overlayToggleBtn, opSlider, paintModeBtn, brushToolBtn, eraserToolBtn, brushSizeSlider, undoPaintBtn, clearPaintBtn]) {
        el.addEventListener("pointerdown", (e) => e.stopPropagation());
        el.addEventListener("mousedown", (e) => e.stopPropagation());
    }

    function syncPaintUI() {
        const on = Boolean(state.paintMode);
        paintModeBtn.classList.toggle("active-paint", on);
        paintModeBtn.textContent = "Edit Mask";
        brushToolBtn.classList.toggle("active-tool", on && state.paintTool === "brush");
        eraserToolBtn.classList.toggle("active-tool", on && state.paintTool === "eraser");
        brushSizeSlider.value = String(state.brushSize);
        brushSizeVal.textContent = String(state.brushSize);
        overlayCanvas.style.pointerEvents = on ? "auto" : "none";
        overlayCanvas.style.cursor = on ? "none" : "default";
        if (!on) hoverStagePos = null;
        updateCursorRing();
    }

    function enterPaintModeOnCurrentFrame() {
        const curT = Number(videoEl.currentTime) || 0;
        const trackedImg = getActiveManualMaskImage(true);
        if (
            trackedImg &&
            trackedImg.complete &&
            trackedImg.naturalWidth > 0 &&
            (state.manualMaskRefTime < 0 || Math.abs(curT - state.manualMaskRefTime) > 0.08)
        ) {
            ensurePaintCanvasAspect();
            pushPaintUndo();
            const pctx = paintCanvas.getContext("2d");
            pctx.clearRect(0, 0, paintCanvas.width, paintCanvas.height);
            pctx.drawImage(trackedImg, 0, 0, paintCanvas.width, paintCanvas.height);
            hasManualPaintPixels = checkPaintCanvasHasPixels();
            state.manualMaskPng = hasManualPaintPixels ? paintCanvas.toDataURL("image/png") : "";
            state.manualMaskRefTime = hasManualPaintPixels ? curT : -1;
        }
    }

    paintModeBtn.onclick = () => {
        state.paintMode = !state.paintMode;
        if (state.paintMode) {
            enterPaintModeOnCurrentFrame();
            if (!state.overlayVisible) {
                state.overlayVisible = true;
                updateTrimUI();
            }
        }
        syncPaintUI();
        syncStateToWidget();
        renderMaskOverlay(true);
    };
    brushToolBtn.onclick = () => {
        state.paintTool = "brush";
        if (!state.paintMode) {
            state.paintMode = true;
            enterPaintModeOnCurrentFrame();
        }
        syncPaintUI();
        syncStateToWidget();
        renderMaskOverlay(true);
    };
    eraserToolBtn.onclick = () => {
        state.paintTool = "eraser";
        if (!state.paintMode) {
            state.paintMode = true;
            enterPaintModeOnCurrentFrame();
        }
        syncPaintUI();
        syncStateToWidget();
        renderMaskOverlay(true);
    };
    brushSizeSlider.addEventListener("input", () => {
        state.brushSize = clamp(Math.round(Number(brushSizeSlider.value) || 28), 4, 140);
        brushSizeVal.textContent = String(state.brushSize);
        syncStateToWidget();
        updateCursorRing();
    });
    undoPaintBtn.onclick = () => {
        if (paintUndoStack.length === 0) return;
        const snap = paintUndoStack.pop();
        if (snap && snap.width === paintCanvas.width && snap.height === paintCanvas.height) {
            paintCanvas.getContext("2d").putImageData(snap, 0, 0);
            commitManualPaintState();
            samStatus.textContent = "Paint undone";
        }
    };
    clearPaintBtn.onclick = () => {
        clearManualPaint(false);
        samStatus.textContent = "Manual paint cleared";
    };

    samRow2.append(overlayToggleBtn, opWrap, paintSep, paintModeBtn, brushToolBtn, eraserToolBtn, sizeWrap, undoPaintBtn, clearPaintBtn, samStatus);
    samBar.append(samRow1, samRow2);

    // Edit Prompt Box
    const promptWrap = document.createElement("div");
    promptWrap.style.cssText = "display:flex;flex-direction:column;gap:3px;flex-shrink:0;";
    const promptHead = document.createElement("div");
    promptHead.style.cssText = "display:flex;align-items:center;justify-content:space-between;font-size:10px;color:#9fb2cc;";
    const promptBadge = document.createElement("span");
    promptBadge.style.cssText = "font-size:9.5px;color:#38bdf8;";
    promptHead.title = "Double-click to reset prompt height to auto-fit";
    promptHead.addEventListener("dblclick", (e) => {
        e.stopPropagation();
        promptTa.style.height = "";
    });
    promptHead.append(Object.assign(document.createElement("span"), { textContent: "Edit Prompt" }), promptBadge);

    const wPrompt = getWidget("prompt");
    const promptTa = document.createElement("textarea");
    promptTa.className = "h3ed-prompt-ta";
    promptTa.placeholder = "Describe the edit (auto-prefixed with 'vfx_edit:' in AddGuide mode)...";
    promptTa.title = "Edit instruction prompt ('vfx_edit:' is automatically prepended in AddGuide mode if omitted)";
    promptTa.value = String(wPrompt?.value ?? "");
    promptTa.addEventListener("input", () => {
        if (wPrompt) wPrompt.value = promptTa.value;
    });
    promptWrap.append(promptHead, promptTa);

    // Built-in Reference Images (4 Slots: Pic 1–4, Bridge-style)
    const refSection = document.createElement("div");
    refSection.className = "h3ed-ref-sec";

    const refHead = document.createElement("div");
    refHead.className = "h3ed-ref-head";
    const refTitle = document.createElement("span");
    refTitle.textContent = "Reference Images (Picture 1–4)";
    refTitle.title = "Built-in reference image slots passed to MiniMaxH3ReferenceToVideo (Pass 1 & Pass 2). Click or drag & drop PNG/JPG/WEBP images.";

    const refHeadRight = document.createElement("div");
    refHeadRight.style.cssText = "display:flex;align-items:center;gap:5px;";
    const refCountBadge = document.createElement("span");
    refCountBadge.style.cssText = "color:#7dd3fc;font-variant-numeric:tabular-nums;";
    refCountBadge.textContent = "0/4";
    const refClearAllBtn = document.createElement("button");
    refClearAllBtn.type = "button";
    refClearAllBtn.className = "h3ed-btn";
    refClearAllBtn.textContent = "Clear";
    refClearAllBtn.title = "Clear all built-in reference images";
    refClearAllBtn.style.cssText = "padding:1px 6px;font-size:9.5px;";
    refClearAllBtn.addEventListener("pointerdown", (e) => e.stopPropagation());
    refClearAllBtn.addEventListener("mousedown", (e) => e.stopPropagation());
    refHeadRight.append(refCountBadge, refClearAllBtn);
    refHead.append(refTitle, refHeadRight);

    const refGrid = document.createElement("div");
    refGrid.className = "h3ed-ref-grid";

    const refSlotEls = [];
    let pendingRefSlotIdx = 0;
    let draggingRefSlotIdx = -1;
    let suppressRefSlotClickUntil = 0;
    const refFileInput = document.createElement("input");
    refFileInput.type = "file";
    refFileInput.accept = "image/*";
    refFileInput.multiple = true;
    refFileInput.style.display = "none";

    function renderRefSlots() {
        let filled = 0;
        for (let i = 0; i < 4; i++) {
            const fname = (Array.isArray(state.refImages) && typeof state.refImages[i] === "string") ? state.refImages[i].trim() : "";
            const { slot, thumb, emptyLbl } = refSlotEls[i];
            if (fname) {
                filled++;
                slot.classList.add("has-img");
                slot.draggable = true;
                thumb.src = buildViewUrl(fname);
                thumb.style.display = "block";
                emptyLbl.style.display = "none";
                slot.title = `Picture ${i + 1}: ${fname} (drag to reorder / click or drop to replace)`;
            } else {
                slot.classList.remove("has-img");
                slot.draggable = false;
                thumb.removeAttribute("src");
                thumb.style.display = "none";
                emptyLbl.style.display = "block";
                slot.title = `Picture ${i + 1}: Click or drag & drop an image`;
            }
        }
        refCountBadge.textContent = `${filled}/4`;
    }

    async function handleRefFiles(files, startIdx) {
        const list = Array.from(files || []).filter((f) => f && (!f.type || f.type.startsWith("image/")));
        if (list.length === 0) return;
        statusText.textContent = "Uploading ref...";
        try {
            let idx = clamp(startIdx, 0, 3);
            for (const f of list) {
                if (idx > 3) break;
                const uploadedName = await uploadVideoFile(f);
                state.refImages[idx] = uploadedName;
                idx++;
            }
            renderRefSlots();
            syncStateToWidget();
            statusText.textContent = "Ref loaded";
        } catch (err) {
            statusText.textContent = "Ref upload err";
            console.error(`[${EXT_NAME}] Ref image upload error:`, err);
        }
    }

    refFileInput.onchange = async (e) => {
        const files = e.target.files;
        if (files && files.length > 0) {
            await handleRefFiles(files, pendingRefSlotIdx);
        }
        refFileInput.value = "";
    };

    refClearAllBtn.onclick = (e) => {
        e.stopPropagation();
        state.refImages = ["", "", "", ""];
        renderRefSlots();
        syncStateToWidget();
    };

    for (let i = 0; i < 4; i++) {
        const slot = document.createElement("div");
        slot.className = "h3ed-ref-slot";
        const thumb = document.createElement("img");
        thumb.className = "h3ed-ref-thumb";
        thumb.style.display = "none";
        const emptyLbl = document.createElement("span");
        emptyLbl.className = "h3ed-ref-empty";
        emptyLbl.textContent = `+ Pic ${i + 1}`;
        const badge = document.createElement("span");
        badge.className = "h3ed-ref-badge";
        badge.textContent = `Pic ${i + 1}`;
        const clrBtn = document.createElement("button");
        clrBtn.type = "button";
        clrBtn.className = "h3ed-ref-clr";
        clrBtn.textContent = "✕";
        clrBtn.title = `Clear Picture ${i + 1}`;
        clrBtn.draggable = false;
        clrBtn.addEventListener("dragstart", (e) => { e.preventDefault(); e.stopPropagation(); });
        clrBtn.addEventListener("pointerdown", (e) => e.stopPropagation());
        clrBtn.addEventListener("mousedown", (e) => e.stopPropagation());
        clrBtn.onclick = (e) => {
            e.stopPropagation();
            state.refImages[i] = "";
            renderRefSlots();
            syncStateToWidget();
        };

        slot.addEventListener("pointerdown", (e) => e.stopPropagation());
        slot.addEventListener("mousedown", (e) => e.stopPropagation());
        slot.onclick = (e) => {
            e.stopPropagation();
            if (Date.now() < suppressRefSlotClickUntil) return;
            pendingRefSlotIdx = i;
            refFileInput.click();
        };
        slot.addEventListener("dragstart", (e) => {
            const fname = (Array.isArray(state.refImages) && typeof state.refImages[i] === "string") ? state.refImages[i].trim() : "";
            if (!fname) {
                e.preventDefault();
                return;
            }
            e.stopPropagation();
            draggingRefSlotIdx = i;
            slot.classList.add("dragging");
            if (e.dataTransfer) {
                e.dataTransfer.effectAllowed = "move";
                try { e.dataTransfer.setData("text/x-h3ed-ref-slot", String(i)); } catch {}
            }
        });
        slot.addEventListener("dragend", (e) => {
            e.stopPropagation();
            draggingRefSlotIdx = -1;
            suppressRefSlotClickUntil = Date.now() + 250;
            for (const item of refSlotEls) {
                item.slot.classList.remove("dragging", "drag-over");
            }
        });
        slot.addEventListener("dragover", (e) => {
            e.preventDefault();
            e.stopPropagation();
            const isInternal = draggingRefSlotIdx >= 0 || Boolean(e.dataTransfer?.types && Array.from(e.dataTransfer.types).includes("text/x-h3ed-ref-slot"));
            if (isInternal) {
                if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
                if (draggingRefSlotIdx !== i) slot.classList.add("drag-over");
            } else {
                slot.classList.add("drag-over");
            }
        });
        slot.addEventListener("dragleave", (e) => {
            e.stopPropagation();
            slot.classList.remove("drag-over");
        });
        slot.addEventListener("drop", async (e) => {
            e.preventDefault();
            e.stopPropagation();
            slot.classList.remove("drag-over");
            let fromIdx = draggingRefSlotIdx;
            if (fromIdx < 0 && e.dataTransfer) {
                const rawIdx = e.dataTransfer.getData("text/x-h3ed-ref-slot");
                if (rawIdx !== "" && rawIdx != null) {
                    const parsed = Number(rawIdx);
                    if (Number.isInteger(parsed)) fromIdx = parsed;
                }
            }
            if (fromIdx >= 0 && fromIdx < 4) {
                draggingRefSlotIdx = -1;
                suppressRefSlotClickUntil = Date.now() + 250;
                for (const item of refSlotEls) {
                    item.slot.classList.remove("dragging", "drag-over");
                }
                if (fromIdx !== i) {
                    const tmp = state.refImages[fromIdx] || "";
                    state.refImages[fromIdx] = state.refImages[i] || "";
                    state.refImages[i] = tmp;
                    renderRefSlots();
                    syncStateToWidget();
                }
                return;
            }
            if (e.dataTransfer?.files?.length) {
                await handleRefFiles(e.dataTransfer.files, i);
            }
        });

        slot.append(thumb, emptyLbl, badge, clrBtn);
        refGrid.appendChild(slot);
        refSlotEls.push({ slot, thumb, emptyLbl });
    }

    refSection.append(refHead, refGrid, refFileInput);

    leftCol.append(previewStage, trimSection, samBar, refSection, promptWrap);

    // ---------------- RIGHT COLUMN: Folder-Tab Settings Panel ----------------
    const rightCol = document.createElement("div");
    rightCol.className = "h3ed-right";

    const tabStrip = document.createElement("div");
    tabStrip.className = "h3ed-tabstrip";
    tabStrip.setAttribute("role", "tablist");

    const tabEdit = document.createElement("div");
    tabEdit.className = "h3ed-tab";
    tabEdit.setAttribute("role", "tab");
    tabEdit.textContent = "Edit / Mask";
    tabEdit.title = "Edit mode, built-in Edit LoRA, and SAM 3.1 mask settings";

    const tabSamp = document.createElement("div");
    tabSamp.className = "h3ed-tab";
    tabSamp.setAttribute("role", "tab");
    tabSamp.textContent = "Sampler / Ctx";
    tabSamp.title = "Pass 1 sampler, seed, and native Context Windows settings";

    const tabOut = document.createElement("div");
    tabOut.className = "h3ed-tab";
    tabOut.setAttribute("role", "tab");
    tabOut.textContent = "Up / Out";
    tabOut.title = "Pass 2 Latent Upscale, Deflicker, audio, and output scope settings";

    tabStrip.append(tabEdit, tabSamp, tabOut);

    const paneEdit = document.createElement("div");
    paneEdit.className = "h3ed-pane";
    const paneSamp = document.createElement("div");
    paneSamp.className = "h3ed-pane";
    const paneOut = document.createElement("div");
    paneOut.className = "h3ed-pane";

    // -- Tab 1: Edit / Mask --
    const tipEditMode = "Editing pipeline: addguide_edit (recommended, preserves motion strictly) / refvideo_no_lora (no LoRA) / latent_inpaint (mask-only latent inpaint)";
    const tipVfxLora = "Built-in Edit LoRA applied internally in addguide_edit mode";
    const tipVfxStr = "Strength of the built-in Edit LoRA (1.00 recommended). Drag horizontally to adjust";
    const tipSamCkpt = "Native SAM 3.1 checkpoint loaded internally via CheckpointLoaderSimple";
    const tipSamThr = "Detection score threshold for SAM 3.1 (0.50 default; lower detects more, higher is stricter)";
    const tipMaskMode = "Mask application: post_composite (recommended, natural lighting) / latent_mask (freeze outside during sampling) / both / off (full frame)";
    const tipMaskGrow = "Expand (+) or shrink (-) SAM 3.1 mask in pixels (reflected live in preview)";
    const tipMaskBlur = "Gaussian feather radius for mask edges (reflected live in preview)";
    const tipMaskInv = "Invert the SAM 3.1 mask to edit outside the target object";

    const selEditMode = makeSelect(getWidget("edit_mode"), ["addguide_edit", "refvideo_no_lora", "latent_inpaint"], tipEditMode);
    const selVfxLora = makeSelect(getWidget("vfx_lora_name"), ["None"], tipVfxLora);
    const numVfxStr = makeNumberBox(getWidget("vfx_lora_strength"), { min: 0, max: 2, step: 0.05, decimals: 2, fallback: 1.0, tip: tipVfxStr });

    const selSamCkpt = makeSelect(getWidget("sam3_checkpoint"), ["None"], tipSamCkpt);
    const numSamThr = makeNumberBox(getWidget("sam3_threshold"), { min: 0.0, max: 1.0, step: 0.01, decimals: 2, fallback: 0.50, tip: tipSamThr });
    const selMaskMode = makeSelect(getWidget("mask_apply_mode"), ["post_composite", "latent_mask", "both", "off"], tipMaskMode);
    const numMaskGrow = makeNumberBox(getWidget("mask_grow"), { min: -64, max: 64, step: 1, decimals: 0, fallback: 4, tip: tipMaskGrow, onChange: () => renderMaskOverlay() });
    const numMaskBlur = makeNumberBox(getWidget("mask_blur"), { min: 0, max: 64, step: 0.5, decimals: 1, fallback: 6.0, tip: tipMaskBlur, onChange: () => renderMaskOverlay() });
    const chkMaskInv = makeCheckbox(getWidget("mask_invert"), () => renderMaskOverlay(), tipMaskInv);
    const tipManualTrack = "Automatically track manual Edit Mask strokes across camera pan/tilt/zoom motion from the painted frame";
    const chkManualTrack = makeCheckbox(getWidget("manual_mask_track"), () => renderMaskOverlay(), tipManualTrack);
    const rVfxLora = makeRow("Edit LoRA", selVfxLora, tipVfxLora);
    const rVfxStr = makeRow("LoRA Str", numVfxStr.box, tipVfxStr);

    const tipOpsdEn = "Optional ComfyUI-CodecOPSD bridge (refvideo_no_lora mode only; accelerates Pass 1 reference video token pruning)";
    const tipOpsdLora = "CodecOPSD Ref2VA LoRA file (e.g. codecopsd_minimax_h3_ref2va_v1.5.safetensors, lora_scope=auto) for refvideo_no_lora Pass 1";
    const wEnOpsd = getWidget("enable_codecopsd");
    const wOpsdLora = getWidget("codecopsd_lora");
    const chkOpsd = makeCheckbox(wEnOpsd, () => syncSettingsUI(), tipOpsdEn);
    const selOpsdLora = document.createElement("select");
    selOpsdLora.className = "h3ed-select";
    selOpsdLora.title = tipOpsdLora;
    selOpsdLora.addEventListener("pointerdown", (e) => e.stopPropagation());
    selOpsdLora.addEventListener("mousedown", (e) => e.stopPropagation());
    selOpsdLora.addEventListener("change", () => {
        if (wOpsdLora) {
            wOpsdLora.value = selOpsdLora.value;
            wOpsdLora.callback?.(selOpsdLora.value);
        }
        syncSettingsUI();
    });
    const populateOpsdLoraOptions = (loras, defaultLora) => {
        const curVal = String(wOpsdLora?.value ?? "").trim();
        selOpsdLora.innerHTML = "";
        const optNone = document.createElement("option");
        optNone.value = "";
        optNone.textContent = loras.length > 0 ? "(auto detect)" : "(not installed)";
        selOpsdLora.appendChild(optNone);
        const seen = new Set([""]);
        for (const item of loras) {
            const s = String(item);
            if (seen.has(s)) continue;
            seen.add(s);
            const o = document.createElement("option");
            o.value = s;
            o.textContent = s;
            selOpsdLora.appendChild(o);
        }
        if (curVal && !seen.has(curVal)) {
            const o = document.createElement("option");
            o.value = curVal;
            o.textContent = curVal;
            selOpsdLora.appendChild(o);
        }
        if (!curVal && defaultLora && _h3edOpsdStatus.available) {
            if (wOpsdLora) {
                wOpsdLora.value = defaultLora;
                wOpsdLora.callback?.(defaultLora);
            }
            selOpsdLora.value = defaultLora;
        } else {
            selOpsdLora.value = curVal;
        }
    };
    populateOpsdLoraOptions(_h3edOpsdStatus.loras, _h3edOpsdStatus.default_lora);
    const rOpsdEn = makeRow("CodecOPSD", chkOpsd, tipOpsdEn);
    const rOpsdLora = makeRow("OPSD LoRA", selOpsdLora, tipOpsdLora);
    const rSamThr = makeRow("SAM Threshold", numSamThr.box, tipSamThr);
    const rMaskGrow = makeRow("Mask Grow", numMaskGrow.box, tipMaskGrow);
    const rMaskBlur = makeRow("Mask Blur", numMaskBlur.box, tipMaskBlur);
    const rMaskInv = makeRow("Mask Invert", chkMaskInv, tipMaskInv);
    const rManualTrack = makeRow("Manual Track", chkManualTrack, tipManualTrack);

    const tipFgTargets = "Post-generation SAM 3.1 foreground targets that pass through protected areas (comma-separated, e.g. person, car, motorcycle, cat). Leave empty to disable";
    const tipFgThr = "SAM 3.1 score threshold for post-generation FG Passthrough (0.50 default)";
    const tipFgBlur = "Tight edge feather radius (px) for FG Passthrough silhouettes (1.0–2.0 recommended to avoid leaking sign text)";
    const tipFgGate = "Blob-level low-frequency diff gate vs original video (0.08 default, 0.00 = OFF). Rejects static printed objects on posters/signs while preserving moving foreground silhouettes";

    const wFgPrompt = getWidget("fg_passthrough_prompt");
    const fgTargetsInp = document.createElement("input");
    fgTargetsInp.type = "text";
    fgTargetsInp.className = "h3ed-text-inp";
    fgTargetsInp.placeholder = "person, car, cat...";
    fgTargetsInp.title = tipFgTargets;
    fgTargetsInp.value = String(wFgPrompt?.value ?? "");
    fgTargetsInp.addEventListener("pointerdown", (e) => e.stopPropagation());
    fgTargetsInp.addEventListener("mousedown", (e) => e.stopPropagation());
    fgTargetsInp.addEventListener("keydown", (e) => e.stopPropagation());
    fgTargetsInp.addEventListener("input", () => {
        if (wFgPrompt) {
            wFgPrompt.value = fgTargetsInp.value;
            wFgPrompt.callback?.(fgTargetsInp.value);
        }
        syncSettingsUI();
    });

    const numFgThr = makeNumberBox(getWidget("fg_passthrough_threshold"), { min: 0.0, max: 1.0, step: 0.01, decimals: 2, fallback: 0.50, tip: tipFgThr });
    const numFgBlur = makeNumberBox(getWidget("fg_passthrough_blur"), { min: 0.0, max: 16.0, step: 0.5, decimals: 1, fallback: 1.5, tip: tipFgBlur });
    const numFgGate = makeNumberBox(getWidget("fg_diff_gate"), { min: 0.0, max: 0.50, step: 0.01, decimals: 2, fallback: 0.08, tip: tipFgGate });

    const rFgTargets = makeRow("FG Targets", fgTargetsInp, tipFgTargets);
    const rFgThr = makeRow("FG Thresh", numFgThr.box, tipFgThr);
    const rFgBlur = makeRow("FG Blur", numFgBlur.box, tipFgBlur);
    const rFgGate = makeRow("Diff Gate", numFgGate.box, tipFgGate);

    const MODE_TIPS = {
        addguide_edit: {
            cls: "",
            title: "💡 Best for: Motion-locked edits & partial swaps",
            body: "Strongest for outfit/object swaps, removal, lighting & VFX with strict motion lock. Uses Edit LoRA + post_composite (sol-attn recommended with Ref Pics).",
        },
        refvideo_no_lora: {
            cls: "mode-refvideo",
            title: "💡 Best for: Strong Ref Pic & style/silhouette shifts",
            body: "No LoRA needed. Follows Picture 1–4 & major look changes more freely than AddGuide (slight motion drift possible). Uses post_composite.",
        },
        latent_inpaint: {
            cls: "mode-inpaint",
            title: "💡 Best for: No-LoRA localized mask repaint",
            body: "Locks unmasked background in latent space for clean spot removal/fixes without Edit LoRA. Use Denoise 1.00 + Mask Apply=both (bypass PDD/SPEED).",
        },
    };
    const modeTipBox = document.createElement("div");
    modeTipBox.className = "h3ed-mode-tip";
    const modeTipTitle = document.createElement("div");
    modeTipTitle.className = "h3ed-mode-tip-title";
    const modeTipBody = document.createElement("div");
    modeTipBox.append(modeTipTitle, modeTipBody);

    paneEdit.append(
        Object.assign(document.createElement("div"), { className: "h3ed-sec-title", textContent: "Edit Mode & LoRA" }),
        makeRow("Edit Mode", selEditMode, tipEditMode),
        modeTipBox,
        rVfxLora,
        rVfxStr,
        rOpsdEn,
        rOpsdLora,
        Object.assign(document.createElement("div"), { className: "h3ed-div" }),
        Object.assign(document.createElement("div"), { className: "h3ed-sec-title", textContent: "SAM 3.1 Mask" }),
        makeRow("SAM 3.1 Ckpt", selSamCkpt, tipSamCkpt),
        rSamThr,
        makeRow("Mask Apply", selMaskMode, tipMaskMode),
        rMaskGrow,
        rMaskBlur,
        rMaskInv,
        rManualTrack,
        Object.assign(document.createElement("div"), { className: "h3ed-div" }),
        Object.assign(document.createElement("div"), { className: "h3ed-sec-title", textContent: "FG Passthrough (Post-SAM)" }),
        rFgTargets,
        rFgThr,
        rFgBlur,
        rFgGate
    );

    // -- Tab 2: Sampler / Context Windows --
    const tipDraft = "Pass 1 draft resolution scale. auto_960 caps the long edge to 960px and restores original size in Pass 2";
    const tipSampler = "Sampler algorithm (res_multistep recommended for MiniMax-H3)";
    const tipSched = "Noise scheduler (simple recommended)";
    const tipSteps = "Number of sampling steps for Pass 1";
    const tipCfg = "Classifier-Free Guidance scale (1.0 recommended for MiniMax-H3)";
    const tipDenoise = "Pass 1 denoise strength (1.00 recommended for AddGuide)";
    const tipSeed = "Sampling random seed (32-bit integer)";
    const tipCwEn = "Enable ComfyUI native Context Windows (STATIC_STANDARD, not CCW)";
    const tipCwLen = "Native H3 context window length in frames (17k+5 grid, default 124 = 37 lat)";
    const tipCwOv = "Native H3 context window overlap in frames (17k+5 grid, default 39 = 12 lat)";
    const tipCwFuse = "Overlap blending method for native Context Windows (pyramid / overlap-linear / flat)";
    const tipCwFuseRef = "RefVideo Chunk Stitch overlap crossfade curve (cosine-fade / linear-fade / flat-avg)";
    const tipCwFree = "Enable FreeNoise for improved temporal consistency across windows";

    const selDraft = makeSelect(getWidget("draft_scale"), ["auto_960", "0.5", "0.67", "0.75", "1.0"], tipDraft);
    const selSampler = makeSelect(getWidget("sampler_name"), [], tipSampler);
    const selSched = makeSelect(getWidget("scheduler"), [], tipSched);
    const numSteps = makeNumberBox(getWidget("steps"), { min: 1, max: 100, step: 1, decimals: 0, fallback: 8, tip: tipSteps });
    const numCfg = makeNumberBox(getWidget("cfg"), { min: 0, max: 30, step: 0.1, decimals: 1, fallback: 1.0, tip: tipCfg });
    const numDenoise = makeNumberBox(getWidget("denoise"), { min: 0, max: 1, step: 0.01, decimals: 2, fallback: 1.0, tip: tipDenoise });

    const seedWrap = document.createElement("div");
    seedWrap.className = "h3ed-seed-wrap";
    const seedInp = document.createElement("input");
    seedInp.type = "text";
    seedInp.className = "h3ed-seed-inp";
    seedInp.title = tipSeed;
    seedInp.value = String(Math.floor(Number(wSeed?.value ?? 0)));
    seedInp.addEventListener("change", () => {
        const v = Math.max(0, Math.floor(Number(seedInp.value) || 0));
        seedInp.value = String(v);
        if (wSeed) wSeed.value = v;
    });

    const seedShuffleBtn = document.createElement("button");
    seedShuffleBtn.className = "h3ed-seed-btn";
    seedShuffleBtn.innerHTML = SHUFFLE_SVG;
    seedShuffleBtn.onclick = (e) => {
        if (e.shiftKey) {
            const rnd = rollSeed32();
            seedInp.value = String(rnd);
            if (wSeed) wSeed.value = rnd;
            return;
        }
        const nextRand = state.seedMode !== "randomize";
        state.seedMode = nextRand ? "randomize" : "fixed";
        if (nextRand) {
            const rnd = rollSeed32();
            seedInp.value = String(rnd);
            if (wSeed) wSeed.value = rnd;
        }
        syncSettingsUI();
        syncStateToWidget();
    };
    seedWrap.append(seedInp, seedShuffleBtn);

    const chkCw = makeCheckbox(getWidget("enable_context_windows"), () => syncSettingsUI(), tipCwEn);
    const numCwLen = makeNumberBox(getWidget("context_length"), { min: 22, max: 257, step: 17, decimals: 0, fallback: 124, tip: tipCwLen });
    const numCwOv = makeNumberBox(getWidget("context_overlap"), { min: 5, max: 128, step: 17, decimals: 0, fallback: 39, tip: tipCwOv });
    const selCwFuse = makeSelect(getWidget("context_fuse_method"), ["pyramid", "overlap-linear", "flat"], tipCwFuse);
    const chkCwFree = makeCheckbox(getWidget("context_freenoise"), null, tipCwFree);

    const rCwLen = makeRow("Ctx Length", numCwLen.box, tipCwLen);
    const rCwOv = makeRow("Ctx Overlap", numCwOv.box, tipCwOv);
    const rCwFuse = makeRow("Fuse Method", selCwFuse, tipCwFuse);
    const rCwFree = makeRow("FreeNoise", chkCwFree, tipCwFree);

    paneSamp.append(
        Object.assign(document.createElement("div"), { className: "h3ed-sec-title", textContent: "Pass 1 Sampler" }),
        makeRow("Draft Scale", selDraft, tipDraft),
        makeRow("Sampler", selSampler, tipSampler),
        makeRow("Scheduler", selSched, tipSched),
        makeRow("Steps", numSteps.box, tipSteps),
        makeRow("CFG", numCfg.box, tipCfg),
        makeRow("Denoise", numDenoise.box, tipDenoise),
        makeRow("Seed", seedWrap, tipSeed),
        Object.assign(document.createElement("div"), { className: "h3ed-div" }),
        Object.assign(document.createElement("div"), { className: "h3ed-sec-title", textContent: "Native Context Windows" }),
        makeRow("Enable Ctx", chkCw, tipCwEn),
        rCwLen,
        rCwOv,
        rCwFuse,
        rCwFree
    );

    // -- Tab 3: Upscale / Deflicker / Output --
    const tipUpEn = "Upscale Pass 1 draft latent back to original video resolution via MiniMaxH3LatentUpscaleWithModel and run Pass 2 refine";
    const tipUpSteps = "Pass 2 refine steps after Latent Upscale (2–4 recommended)";
    const tipUpDen = "Pass 2 refine denoise strength (0.25–0.45 recommended)";
    const tipDefEn = "Reduce temporal flicker using VideoDeflicker (auto-skipped if optical_flow_model is unconnected)";
    const tipDefStr = "VideoDeflicker blending strength (1.00 default)";
    const tipAudio = "Output audio source: keep_original (original video audio) / generated_h3 (H3 generated audio) / mute";
    const tipScope = "Output scope: splice_full_video (splice edited range back into original video) / edited_segment_only (trimmed range only)";
    const tipSnap = "Pad trimmed segment to H3 17k+5 frame grid during generation, then trim back to exact original length";

    const chkUp = makeCheckbox(getWidget("enable_latent_upscale"), () => syncSettingsUI(), tipUpEn);
    const numUpSteps = makeNumberBox(getWidget("upscale_steps"), { min: 1, max: 50, step: 1, decimals: 0, fallback: 3, tip: tipUpSteps });
    const numUpDen = makeNumberBox(getWidget("upscale_denoise"), { min: 0, max: 1, step: 0.05, decimals: 2, fallback: 0.30, tip: tipUpDen });

    const chkDef = makeCheckbox(getWidget("enable_deflicker"), () => syncSettingsUI(), tipDefEn);
    const numDefStr = makeNumberBox(getWidget("deflicker_strength"), { min: 0, max: 1, step: 0.05, decimals: 2, fallback: 1.0, tip: tipDefStr });

    const selAudio = makeSelect(getWidget("audio_mode"), ["keep_original", "generated_h3", "mute"], tipAudio);
    const selScope = makeSelect(getWidget("output_scope"), ["splice_full_video", "edited_segment_only"], tipScope);
    const chkSnap = makeCheckbox(getWidget("snap_17k5"), () => updateTrimUI(), tipSnap);

    const rUpSteps = makeRow("Up Steps", numUpSteps.box, tipUpSteps);
    const rUpDen = makeRow("Up Denoise", numUpDen.box, tipUpDen);
    const rDefStr = makeRow("Deflicker Str", numDefStr.box, tipDefStr);

    paneOut.append(
        Object.assign(document.createElement("div"), { className: "h3ed-sec-title", textContent: "Pass 2 Latent Upscale" }),
        makeRow("Latent Upscale", chkUp, tipUpEn),
        rUpSteps,
        rUpDen,
        Object.assign(document.createElement("div"), { className: "h3ed-div" }),
        Object.assign(document.createElement("div"), { className: "h3ed-sec-title", textContent: "Deflicker & Output" }),
        makeRow("Deflicker", chkDef, tipDefEn),
        rDefStr,
        makeRow("Audio Mode", selAudio, tipAudio),
        makeRow("Output Scope", selScope, tipScope),
        makeRow("Snap 17k+5", chkSnap, tipSnap)
    );

    rightCol.append(tabStrip, paneEdit, paneSamp, paneOut);
    mainGrid.append(leftCol, rightCol);
    root.append(topBar, mainGrid);

    function setTab(tabKey) {
        state.activeTab = tabKey;
        tabEdit.classList.toggle("active", tabKey === "edit");
        tabSamp.classList.toggle("active", tabKey === "sampler");
        tabOut.classList.toggle("active", tabKey === "output");
        tabEdit.setAttribute("aria-selected", String(tabKey === "edit"));
        tabSamp.setAttribute("aria-selected", String(tabKey === "sampler"));
        tabOut.setAttribute("aria-selected", String(tabKey === "output"));
        paneEdit.classList.toggle("active", tabKey === "edit");
        paneSamp.classList.toggle("active", tabKey === "sampler");
        paneOut.classList.toggle("active", tabKey === "output");
        syncStateToWidget();
    }
    tabEdit.onclick = () => setTab("edit");
    tabSamp.onclick = () => setTab("sampler");
    tabOut.onclick = () => setTab("output");

    function syncSettingsUI() {
        let mode = String(getWidget("edit_mode")?.value ?? "addguide_edit");
        if (mode === "addguide_vfx_edit") { mode = "addguide_edit"; const wm = getWidget("edit_mode"); if (wm) wm.value = "addguide_edit"; }
        selEditMode.value = mode;

        const mTip = MODE_TIPS[mode] || MODE_TIPS.addguide_edit;
        modeTipBox.className = mTip.cls ? `h3ed-mode-tip ${mTip.cls}` : "h3ed-mode-tip";
        modeTipTitle.textContent = mTip.title;
        modeTipBody.textContent = mTip.body;
        modeTipBox.title = `${mTip.title} — ${mTip.body}`;

        const promptLinked = isInputConnected(node, "prompt_input");
        promptTa.disabled = promptLinked;
        promptTa.classList.toggle("linked", promptLinked);
        promptBadge.classList.toggle("h3ed-prompt-badge-linked", promptLinked);
        if (promptLinked) {
            promptTa.placeholder = "Controlled by external prompt_input socket...";
            promptTa.title = "External prompt_input is connected (overrides this Edit Prompt box)";
            promptBadge.textContent = mode === "addguide_edit"
                ? "● prompt_input linked (auto: vfx_edit:)"
                : "● prompt_input linked";
        } else {
            promptTa.placeholder = "Describe the edit (auto-prefixed with 'vfx_edit:' in AddGuide mode)...";
            promptTa.title = "Edit instruction prompt ('vfx_edit:' is automatically prepended in AddGuide mode if omitted)";
            promptBadge.textContent = mode === "addguide_edit" ? "auto: vfx_edit:" : mode;
        }

        const loraDim = mode !== "addguide_edit";
        rVfxLora.classList.toggle("dimmed", loraDim);
        rVfxStr.classList.toggle("dimmed", loraDim);

        const isRefVideo = mode === "refvideo_no_lora";
        const opsdLoaded = Boolean(_h3edOpsdStatus.loaded);
        const opsdAvail = Boolean(_h3edOpsdStatus.available);
        const opsdUsable = isRefVideo && (!opsdLoaded || opsdAvail);
        const opsdOn = opsdUsable && Boolean(wEnOpsd?.value);
        chkOpsd.checked = Boolean(wEnOpsd?.value);
        chkOpsd.disabled = !opsdUsable;
        rOpsdEn.classList.toggle("dimmed", !opsdUsable);
        const opsdEnTip = !isRefVideo
            ? "CodecOPSD is only available when Edit Mode is set to 'refvideo_no_lora'"
            : (opsdLoaded && !opsdAvail)
                ? "Official ComfyUI-CodecOPSD not detected (install Kiteretsu77/CodecOPSD to enable)"
                : tipOpsdEn;
        rOpsdEn.title = opsdEnTip;
        chkOpsd.title = opsdEnTip;
        selOpsdLora.disabled = !opsdUsable || !opsdOn;
        rOpsdLora.classList.toggle("dimmed", !opsdUsable || !opsdOn);
        rOpsdLora.title = !isRefVideo ? opsdEnTip : tipOpsdLora;
        selOpsdLora.title = rOpsdLora.title;
        if (wOpsdLora?.value != null && selOpsdLora.value !== String(wOpsdLora.value)) {
            selOpsdLora.value = String(wOpsdLora.value);
        }

        const maskModeVal = String(getWidget("mask_apply_mode")?.value ?? "post_composite");
        const maskOff = maskModeVal === "off";
        for (const el of [rSamThr, rMaskGrow, rMaskBlur, rMaskInv, rManualTrack]) el.classList.toggle("dimmed", maskOff);

        const fgAllowed = maskModeVal === "post_composite" || maskModeVal === "both";
        const fgActive = fgAllowed && Boolean(String(wFgPrompt?.value ?? "").trim());
        rFgTargets.classList.toggle("dimmed", !fgAllowed);
        for (const el of [rFgThr, rFgBlur, rFgGate]) el.classList.toggle("dimmed", !fgActive);

        const cwOn = Boolean(getWidget("enable_context_windows")?.value);
        chkCw.checked = cwOn;
        for (const el of [rCwLen, rCwOv, rCwFuse, rCwFree]) el.classList.toggle("dimmed", !cwOn);

        const upOn = Boolean(getWidget("enable_latent_upscale")?.value);
        chkUp.checked = upOn;
        for (const el of [rUpSteps, rUpDen]) el.classList.toggle("dimmed", !upOn);

        const defOn = Boolean(getWidget("enable_deflicker")?.value);
        chkDef.checked = defOn;
        rDefStr.classList.toggle("dimmed", !defOn);

        const isRand = state.seedMode === "randomize";
        seedShuffleBtn.classList.toggle("rand", isRand);
        seedShuffleBtn.title = isRand
            ? "Auto-randomize ON (click to fix seed, Shift+click to roll now)"
            : "Seed Fixed (click to enable auto-randomize, Shift+click to roll now)";

        for (const nb of [numVfxStr, numSamThr, numMaskGrow, numMaskBlur, numFgThr, numFgBlur, numFgGate, numSteps, numCfg, numDenoise, numCwLen, numCwOv, numUpSteps, numUpDen, numDefStr]) {
            nb.sync();
        }
        if (document.activeElement !== seedInp) seedInp.value = String(Math.floor(Number(wSeed?.value ?? 0)));
        if (document.activeElement !== promptTa) promptTa.value = String(wPrompt?.value ?? "");
        if (document.activeElement !== samPromptInput) samPromptInput.value = String(wSamPrompt?.value ?? "");
        if (document.activeElement !== fgTargetsInp) fgTargetsInp.value = String(wFgPrompt?.value ?? "");

        selVfxLora.value = String(getWidget("vfx_lora_name")?.value ?? "None");
        selSamCkpt.value = String(getWidget("sam3_checkpoint")?.value ?? "None");
        selMaskMode.value = String(getWidget("mask_apply_mode")?.value ?? "post_composite");
        chkMaskInv.checked = Boolean(getWidget("mask_invert")?.value);
        chkManualTrack.checked = getWidget("manual_mask_track")?.value !== false;
        selDraft.value = String(getWidget("draft_scale")?.value ?? "auto_960");
        selSampler.value = String(getWidget("sampler_name")?.value ?? selSampler.value);
        selSched.value = String(getWidget("scheduler")?.value ?? selSched.value);
        const isRefVideoMode = mode === "refvideo_no_lora";
        const fuseLabelMap = isRefVideoMode
            ? { pyramid: "cosine-fade", "overlap-linear": "linear-fade", flat: "flat-avg" }
            : { pyramid: "pyramid", "overlap-linear": "overlap-linear", flat: "flat" };
        for (const opt of selCwFuse.options) {
            if (Object.prototype.hasOwnProperty.call(fuseLabelMap, opt.value)) {
                opt.textContent = fuseLabelMap[opt.value];
            }
        }
        const activeFuseTip = isRefVideoMode ? tipCwFuseRef : tipCwFuse;
        selCwFuse.title = activeFuseTip;
        rCwFuse.title = activeFuseTip;
        selCwFuse.value = String(getWidget("context_fuse_method")?.value ?? "pyramid");
        chkCwFree.checked = Boolean(getWidget("context_freenoise")?.value);
        selAudio.value = String(getWidget("audio_mode")?.value ?? "keep_original");
        selScope.value = String(getWidget("output_scope")?.value ?? "splice_full_video");
        chkSnap.checked = Boolean(getWidget("snap_17k5")?.value);
    }

    fetchH3EditCodecOpsdStatusOnce((st) => {
        populateOpsdLoraOptions(st.loras, st.default_lora);
        syncSettingsUI();
    });

    selEditMode.addEventListener("change", () => {
        const nextMode = String(selEditMode.value || "addguide_edit");
        const recMaskMode = nextMode === "latent_inpaint" ? "both" : "post_composite";
        const wMaskMode = getWidget("mask_apply_mode");
        if (wMaskMode) {
            wMaskMode.value = recMaskMode;
            wMaskMode.callback?.(recMaskMode);
        }
        selMaskMode.value = recMaskMode;
        syncSettingsUI();
    });
    selMaskMode.addEventListener("change", syncSettingsUI);

    function updateTrimUI() {
        const s = clamp(state.trimStart, 0, 0.99);
        const e = clamp(state.trimEnd, s + 0.01, 1.0);
        state.trimStart = s;
        state.trimEnd = e;

        leftDim.style.width = `${s * 100}%`;
        rightDim.style.width = `${(1 - e) * 100}%`;
        selBox.style.left = `${s * 100}%`;
        selBox.style.width = `${(e - s) * 100}%`;
        leftHandle.style.left = `clamp(0px, calc(${s * 100}% - 6px), calc(100% - 12px))`;
        rightHandle.style.left = `clamp(0px, calc(${e * 100}% - 6px), calc(100% - 12px))`;

        const dur = videoEl.duration || state.videoDuration || 0;
        const fps = state.fps || 24;
        const t0 = s * dur;
        const t1 = e * dur;
        const segDur = Math.max(0, t1 - t0);
        const segFrames = Math.max(0, Math.round(segDur * fps));
        const snapOn = Boolean(getWidget("snap_17k5")?.value);
        const snapped = segFrames <= 5 ? 5 : 17 * Math.ceil((segFrames - 5) / 17) + 5;
        const frameTxt = (snapOn && snapped !== segFrames) ? `${segFrames}f→${snapped}f` : `${segFrames}f`;
        rangeInfoEl.textContent = `Trim: ${segDur.toFixed(2)}s (${t0.toFixed(2)}s–${t1.toFixed(2)}s, ${frameTxt})`;

        filmToggleBtn.textContent = state.filmstripOn ? "🎞 ON" : "🎞 OFF";
        zoomResetBtn.textContent = `${state.filmstripZoom.toFixed(1)}x`;
        overlayToggleBtn.textContent = state.overlayVisible ? "Mask: ON" : "Mask: OFF";

        if (state.videoName) {
            const dimTxt = state.videoWidth ? `${state.videoWidth}x${state.videoHeight}` : "";
            infoLabel.textContent = `${state.videoName} (${dimTxt} • ${dur.toFixed(1)}s)`;
            infoLabel.title = infoLabel.textContent;
        } else {
            infoLabel.textContent = "No video loaded";
        }
        syncStateToWidget();
    }

    let isSeekingSlider = false;

    function syncAudioControls() {
        const vol = clamp(Number(state.volume ?? 1.0), 0.0, 1.0);
        const muted = Boolean(state.muted);
        videoEl.volume = vol;
        videoEl.muted = muted;
        muteBtn.textContent = (muted || vol <= 0.001) ? "🔇" : "🔊";
        if (document.activeElement !== volSlider) {
            volSlider.value = String(Math.round(vol * 100));
        }
    }

    function updatePlayhead(timeOverride = null) {
        const dur = videoEl.duration || state.videoDuration || 0;
        const rawCur = timeOverride !== null && Number.isFinite(Number(timeOverride))
            ? Number(timeOverride)
            : (videoEl.currentTime || 0);
        const cur = dur > 0 ? clamp(rawCur, 0, dur) : 0;
        const frac = dur > 0 ? clamp(cur / dur, 0, 1) : 0;
        const fpsDisp = Math.max(1, Number(state.trackFps || state.fps || 24) || 24);
        const curFrameDisp = Math.round(cur * fpsDisp);
        playhead.style.left = `${frac * 100}%`;
        curTimeEl.textContent = `${cur.toFixed(2)}s / ${dur.toFixed(2)}s (#${curFrameDisp})`;
        if (!isSeekingSlider) {
            seekSlider.value = String(Math.round(frac * 1000));
        }
        renderMaskOverlay(true, false, cur);
    }

    function attachVideoByName(name, { preserveManualMask = false } = {}) {
        state.videoName = name || "";
        dropHint.style.display = name ? "none" : "flex";
        singleMaskImg = null;
        trackMaskImgs = [];
        state.trackId = "";
        lastSamTrackKey = "";
        manualTrackImgs = [];
        state.manualTrackId = "";
        if (!preserveManualMask) {
            clearManualPaint(true);
        }
        if (name) {
            videoEl.src = buildViewUrl(name);
            videoEl.load();
        } else {
            videoEl.removeAttribute("src");
            videoEl.load();
        }
        updateTrimUI();
    }

    async function handleFileSelect(file) {
        if (!file) return;
        statusText.textContent = "Uploading...";
        try {
            const uploadedName = await uploadVideoFile(file);
            attachVideoByName(uploadedName);
            statusText.textContent = "Loaded";
        } catch (err) {
            statusText.textContent = "Upload error";
            console.error(`[${EXT_NAME}]`, err);
        }
    }

    fileInput.onchange = async (e) => {
        const f = e.target.files?.[0];
        if (f) await handleFileSelect(f);
        fileInput.value = "";
    };

    previewStage.addEventListener("dragover", (e) => { e.preventDefault(); previewStage.style.borderColor = "#38bdf8"; });
    previewStage.addEventListener("dragleave", () => { previewStage.style.borderColor = "#273143"; });
    previewStage.addEventListener("drop", async (e) => {
        e.preventDefault();
        previewStage.style.borderColor = "#273143";
        const f = e.dataTransfer?.files?.[0];
        if (f) await handleFileSelect(f);
    });

    videoEl.addEventListener("loadedmetadata", () => {
        state.videoDuration = videoEl.duration || 0;
        state.videoWidth = videoEl.videoWidth || 0;
        state.videoHeight = videoEl.videoHeight || 0;
        ensurePaintCanvasAspect();
        updateTrimUI();
        updatePlayhead();
        drawFilmstrip();
    });

    let playSyncVfcId = null;
    let playSyncRafId = null;
    let lastRafTime = -1;

    function stopPlaySyncLoop() {
        if (playSyncVfcId !== null && typeof videoEl.cancelVideoFrameCallback === "function") {
            try { videoEl.cancelVideoFrameCallback(playSyncVfcId); } catch {}
        }
        playSyncVfcId = null;
        if (playSyncRafId !== null) {
            cancelAnimationFrame(playSyncRafId);
            playSyncRafId = null;
        }
    }

    function startPlaySyncLoop() {
        stopPlaySyncLoop();
        if (videoEl.paused || videoEl.ended) return;

        if (typeof videoEl.requestVideoFrameCallback === "function") {
            const onVfc = (_now, metadata) => {
                playSyncVfcId = null;
                if (videoEl.paused || videoEl.ended) return;
                const dur = videoEl.duration || 0;
                const mediaT = Number.isFinite(Number(metadata?.mediaTime)) ? Number(metadata.mediaTime) : (videoEl.currentTime || 0);
                if (dur > 0 && mediaT >= state.trimEnd * dur) {
                    videoEl.currentTime = state.trimStart * dur;
                    updatePlayhead(state.trimStart * dur);
                } else {
                    updatePlayhead(mediaT);
                }
                if (!videoEl.paused && !videoEl.ended) {
                    playSyncVfcId = videoEl.requestVideoFrameCallback(onVfc);
                }
            };
            playSyncVfcId = videoEl.requestVideoFrameCallback(onVfc);
        } else {
            const onRaf = () => {
                playSyncRafId = null;
                if (videoEl.paused || videoEl.ended) return;
                const dur = videoEl.duration || 0;
                const cur = videoEl.currentTime || 0;
                if (dur > 0 && cur >= state.trimEnd * dur) {
                    videoEl.currentTime = state.trimStart * dur;
                    lastRafTime = state.trimStart * dur;
                    updatePlayhead(lastRafTime);
                } else if (Math.abs(cur - lastRafTime) >= 0.004) {
                    lastRafTime = cur;
                    updatePlayhead(cur);
                }
                if (!videoEl.paused && !videoEl.ended) {
                    playSyncRafId = requestAnimationFrame(onRaf);
                }
            };
            lastRafTime = -1;
            playSyncRafId = requestAnimationFrame(onRaf);
        }
    }

    videoEl.addEventListener("timeupdate", () => {
        const dur = videoEl.duration || 0;
        if (dur > 0 && !videoEl.paused && videoEl.currentTime >= state.trimEnd * dur) {
            videoEl.currentTime = state.trimStart * dur;
        }
        if (videoEl.paused || (playSyncVfcId === null && playSyncRafId === null)) {
            updatePlayhead();
        }
    });

    videoEl.addEventListener("seeked", () => {
        updatePlayhead();
    });

    videoEl.addEventListener("play", () => {
        playBtn.textContent = "⏸";
        startPlaySyncLoop();
    });
    videoEl.addEventListener("pause", () => {
        playBtn.textContent = "▶";
        stopPlaySyncLoop();
        lastMaskRenderSig = "";
        updatePlayhead();
    });
    videoEl.addEventListener("ended", () => {
        playBtn.textContent = "▶";
        stopPlaySyncLoop();
        lastMaskRenderSig = "";
        updatePlayhead();
    });

    playBtn.onclick = () => {
        if (!videoEl.src) return;
        const dur = videoEl.duration || 0;
        if (videoEl.paused) {
            if (dur > 0 && (videoEl.currentTime < state.trimStart * dur || videoEl.currentTime >= state.trimEnd * dur)) {
                videoEl.currentTime = state.trimStart * dur;
            }
            videoEl.play().catch(() => {});
        } else {
            videoEl.pause();
        }
    };

    function stepFrame(deltaFrames) {
        if (!videoEl.src) return;
        const dur = videoEl.duration || state.videoDuration || 0;
        if (dur <= 0 || !Number.isFinite(dur)) return;
        if (!videoEl.paused) {
            videoEl.pause();
        }
        const fps = Math.max(1, Number(state.trackFps || state.fps || 24) || 24);
        const maxF = Math.max(0, Math.round(dur * fps));
        const curF = Math.round((videoEl.currentTime || 0) * fps);
        const nextF = clamp(curF + deltaFrames, 0, maxF);
        const nextT = nextF <= 0 ? 0 : clamp(nextF / fps + 1e-4, 0, dur);
        videoEl.currentTime = nextT;
        updatePlayhead(nextT);
    }

    stepBackBtn.onclick = (e) => {
        e.stopPropagation();
        stepFrame(e.shiftKey ? -5 : -1);
    };
    stepFwdBtn.onclick = (e) => {
        e.stopPropagation();
        stepFrame(e.shiftKey ? 5 : 1);
    };
    markInBtn.onclick = (e) => {
        e.stopPropagation();
        const dur = videoEl.duration || state.videoDuration || 0;
        if (dur <= 0 || !Number.isFinite(dur)) return;
        const fps = Math.max(1, Number(state.trackFps || state.fps || 24) || 24);
        const minGap = Math.max(0.01, 1 / Math.max(1, Math.round(dur * fps)));
        const frac = clamp((videoEl.currentTime || 0) / dur, 0, 1);
        state.trimStart = clamp(frac, 0, Math.max(0, state.trimEnd - minGap));
        updateTrimUI();
        updatePlayhead();
    };
    markOutBtn.onclick = (e) => {
        e.stopPropagation();
        const dur = videoEl.duration || state.videoDuration || 0;
        if (dur <= 0 || !Number.isFinite(dur)) return;
        const fps = Math.max(1, Number(state.trackFps || state.fps || 24) || 24);
        const minGap = Math.max(0.01, 1 / Math.max(1, Math.round(dur * fps)));
        const frac = clamp((videoEl.currentTime || 0) / dur, 0, 1);
        state.trimEnd = clamp(frac, Math.min(1, state.trimStart + minGap), 1);
        updateTrimUI();
        updatePlayhead();
    };
    seekSlider.addEventListener("input", () => {
        isSeekingSlider = true;
        const dur = videoEl.duration || state.videoDuration || 0;
        if (dur > 0) {
            const frac = clamp((Number(seekSlider.value) || 0) / 1000, 0, 1);
            videoEl.currentTime = frac * dur;
            updatePlayhead();
        }
    });
    const endSeekSlider = () => { isSeekingSlider = false; };
    seekSlider.addEventListener("change", endSeekSlider);
    seekSlider.addEventListener("pointerup", endSeekSlider);

    muteBtn.onclick = () => {
        state.muted = !state.muted;
        if (!state.muted && state.volume <= 0.001) {
            state.volume = 1.0;
        }
        syncAudioControls();
        syncStateToWidget();
    };
    volSlider.addEventListener("input", () => {
        const v = clamp((Number(volSlider.value) || 0) / 100, 0.0, 1.0);
        state.volume = v;
        if (v > 0.001 && state.muted) {
            state.muted = false;
        }
        syncAudioControls();
        syncStateToWidget();
    });
    filmToggleBtn.onclick = () => { state.filmstripOn = !state.filmstripOn; updateTrimUI(); drawFilmstrip(); };
    zoomOutBtn.onclick = () => { state.filmstripZoom = clamp(state.filmstripZoom - 0.5, 0.5, 4.0); updateTrimUI(); drawFilmstrip(); };
    zoomResetBtn.onclick = () => { state.filmstripZoom = 1.0; updateTrimUI(); drawFilmstrip(); };
    zoomInBtn.onclick = () => { state.filmstripZoom = clamp(state.filmstripZoom + 0.5, 0.5, 4.0); updateTrimUI(); drawFilmstrip(); };
    allRangeBtn.onclick = () => { state.trimStart = 0.0; state.trimEnd = 1.0; updateTrimUI(); };

    overlayToggleBtn.onclick = () => { state.overlayVisible = !state.overlayVisible; updateTrimUI(); renderMaskOverlay(); };
    opSlider.oninput = () => { state.overlayOpacity = parseFloat(opSlider.value) || 0; syncStateToWidget(); renderMaskOverlay(); };

    let draggingSide = null;
    const onPointerMove = (e) => {
        if (!draggingSide) return;
        const rect = trimArea.getBoundingClientRect();
        const frac = clamp((e.clientX - rect.left) / Math.max(1, rect.width), 0, 1);
        const dur = videoEl.duration || 0;
        if (draggingSide === "left") {
            state.trimStart = Math.min(frac, state.trimEnd - 0.02);
            if (dur > 0) videoEl.currentTime = state.trimStart * dur;
        } else {
            state.trimEnd = Math.max(frac, state.trimStart + 0.02);
            if (dur > 0) videoEl.currentTime = state.trimEnd * dur;
        }
        updateTrimUI();
        updatePlayhead();
    };
    const onPointerUp = () => {
        draggingSide = null;
        window.removeEventListener("pointermove", onPointerMove, true);
        window.removeEventListener("pointerup", onPointerUp, true);
        window.removeEventListener("pointercancel", onPointerUp, true);
    };
    const startDrag = (side, e) => {
        e.stopPropagation();
        e.preventDefault();
        draggingSide = side;
        window.addEventListener("pointermove", onPointerMove, true);
        window.addEventListener("pointerup", onPointerUp, true);
        window.addEventListener("pointercancel", onPointerUp, true);
    };
    for (const h of [leftHandle, rightHandle]) {
        h.addEventListener("mousedown", (e) => e.stopPropagation());
    }
    leftHandle.addEventListener("pointerdown", (e) => startDrag("left", e));
    rightHandle.addEventListener("pointerdown", (e) => startDrag("right", e));

    trimArea.addEventListener("mousedown", (e) => e.stopPropagation());
    trimArea.addEventListener("pointerdown", (e) => {
        if (e.target === leftHandle || e.target === rightHandle) return;
        e.stopPropagation();
        const rect = trimArea.getBoundingClientRect();
        const frac = clamp((e.clientX - rect.left) / Math.max(1, rect.width), 0, 1);
        const dur = videoEl.duration || 0;
        if (e.shiftKey) {
            if (Math.abs(frac - state.trimStart) <= Math.abs(frac - state.trimEnd)) {
                state.trimStart = Math.min(frac, state.trimEnd - 0.02);
            } else {
                state.trimEnd = Math.max(frac, state.trimStart + 0.02);
            }
            updateTrimUI();
        }
        if (dur > 0) {
            videoEl.currentTime = frac * dur;
            updatePlayhead();
        }
    });

    previewMaskBtn.onclick = async () => {
        if (!state.videoName) { samStatus.textContent = "Load video first"; return; }
        const promptStr = samPromptInput.value.trim();
        if (!promptStr) { samStatus.textContent = "Enter SAM prompt"; return; }
        previewMaskBtn.disabled = true;
        samStatus.textContent = "SAM 3.1 preview...";
        try {
            const resp = await fetch(api.apiURL("/h3_edit/sam3_preview"), {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    video_name: state.videoName,
                    time_sec: videoEl.currentTime || 0,
                    sam3_checkpoint: String(getWidget("sam3_checkpoint")?.value ?? "None"),
                    sam3_prompt: promptStr,
                    sam3_threshold: numSamThr.commit(),
                }),
            });
            const data = await resp.json();
            if (!data.ok) throw new Error(data.error || "Preview failed");
            const img = new Image();
            img.onload = () => {
                singleMaskImg = img;
                trackMaskImgs = [];
                state.trackId = "";
                lastSamTrackKey = "";
                lastMaskRenderSig = "";
                maskCacheValid = false;
                samStatus.textContent = `Frame #${data.frame_idx} masked`;
                syncStateToWidget();
                renderMaskOverlay(true);
            };
            img.src = data.mask_png;
        } catch (err) {
            samStatus.textContent = `Err: ${err.message}`;
        } finally {
            previewMaskBtn.disabled = false;
        }
    };

    let isTrackingNow = false;
    let trackCurProgress = 0;
    let samCreepTimerId = null;

    function stopSamCreepTimer() {
        if (samCreepTimerId !== null) {
            clearInterval(samCreepTimerId);
            samCreepTimerId = null;
        }
    }

    function updateTrackProgressUI(msg, progress, color = null) {
        const p = clamp(Number(progress) || 0, 0, 1);
        trackCurProgress = p;
        const pct = Math.round(p * 100);
        const text = String(msg || "Tracking...");
        const col = color || (pct >= 100 ? "#6ee7b7" : "#93c5fd");
        samStatus.textContent = text;
        samStatus.title = text;
        statusText.textContent = text;
        statusText.title = text;
        statusText.style.color = col;
        progFill.style.width = `${pct}%`;
        progFill.style.background = col === "#f87171" ? "#f87171" : (pct >= 100 ? "#10b981" : "#38bdf8");
        progPct.textContent = `${pct}%`;
    }

    async function runAsyncTrackJob(endpoint, payload, label = "Track") {
        const resp = await fetch(api.apiURL(endpoint), {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ ...payload, async_job: true }),
        });
        if (resp.status === 404) {
            throw new Error(`Server missing ${endpoint} (update nodes.py & restart ComfyUI)`);
        }
        const initData = await resp.json();
        if (!resp.ok || !initData.ok) {
            throw new Error(initData.error || `${label} failed (${resp.status})`);
        }
        if (!initData.async || !initData.job_id) {
            return initData;
        }
        const jobUrl = api.apiURL(`/h3_edit/track_job/${encodeURIComponent(initData.job_id)}`);
        while (true) {
            await new Promise((resolve) => setTimeout(resolve, 700));
            const pollResp = await fetch(jobUrl, { cache: "no-store" });
            const pollData = await pollResp.json();
            if (pollData.status === "done" && pollData.result) {
                return pollData.result;
            }
            if (pollData.status === "error" || !pollResp.ok || pollData.ok === false) {
                throw new Error(pollData.error || `${label} failed (${pollResp.status})`);
            }
            if (isTrackingNow && typeof pollData.progress === "number") {
                updateTrackProgressUI(
                    String(pollData.stage || statusText.textContent || "Tracking..."),
                    Math.max(trackCurProgress, pollData.progress)
                );
            }
        }
    }

    trackMaskBtn.onclick = async (e) => {
        e?.stopPropagation?.();
        if (!state.videoName) {
            samStatus.textContent = "Load video first";
            statusText.textContent = "Load video first";
            statusText.style.color = "#fbbf24";
            return;
        }

        const promptStr = samPromptInput.value.trim();
        const manualTrackOn = getWidget("manual_mask_track")?.value !== false;
        if (hasManualPaintPixels) {
            state.manualMaskPng = paintCanvas.toDataURL("image/png");
            if (state.manualMaskRefTime < 0) {
                state.manualMaskRefTime = Number(videoEl.currentTime) || 0;
            }
        }
        const hasManual = Boolean(hasManualPaintPixels || (state.manualMaskPng && state.manualMaskPng.length > 32));
        const canTrackManual = Boolean(hasManual && state.manualMaskPng && manualTrackOn);
        if (!promptStr && !canTrackManual) {
            const warn = hasManual ? "Enable Manual Track" : "Enter SAM prompt or paint mask";
            samStatus.textContent = warn;
            statusText.textContent = warn;
            statusText.style.color = "#fbbf24";
            return;
        }

        isTrackingNow = true;
        trackMaskBtn.disabled = true;
        const summaryParts = [];
        try {
            const samCkpt = String(getWidget("sam3_checkpoint")?.value ?? "None");
            const samThr = numSamThr.commit();
            const samKey = `${state.videoName}|${state.trimStart.toFixed(4)}|${state.trimEnd.toFixed(4)}|${samCkpt}|${promptStr}|${samThr.toFixed(3)}`;
            const forceSam = Boolean(e?.shiftKey);
            const samAlreadyCached = Boolean(
                !forceSam &&
                canTrackManual &&
                trackMaskImgs.length > 0 &&
                state.trackId &&
                lastSamTrackKey === samKey
            );

            const runSam = Boolean(promptStr && !samAlreadyCached);
            const samStart = 0.02;
            const samEnd = canTrackManual ? 0.64 : 0.96;
            const manStart = runSam ? 0.64 : 0.02;
            const manEnd = 0.96;

            updateTrackProgressUI(runSam ? "SAM 3.1: Starting..." : "Edit Mask: Starting...", 0.02);

            if (runSam) {
                const samCreepCeil = samStart + (samEnd - samStart) * 0.74;
                stopSamCreepTimer();
                samCreepTimerId = setInterval(() => {
                    if (!isTrackingNow) { stopSamCreepTimer(); return; }
                    if (trackCurProgress < samCreepCeil) {
                        const nextP = trackCurProgress + Math.max(0.008, (samCreepCeil - trackCurProgress) * 0.14);
                        updateTrackProgressUI(statusText.textContent || "SAM 3.1: Tracking...", Math.min(samCreepCeil, nextP));
                    }
                }, 450);

                let data;
                try {
                    data = await runAsyncTrackJob("/h3_edit/sam3_track", {
                        video_name: state.videoName,
                        trim_start: state.trimStart,
                        trim_end: state.trimEnd,
                        sam3_checkpoint: samCkpt,
                        sam3_prompt: promptStr,
                        sam3_threshold: samThr,
                        node_id: node.id,
                        prog_start: samStart,
                        prog_end: samEnd,
                    }, "SAM track");
                } finally {
                    stopSamCreepTimer();
                }

                state.trackId = data.track_id;
                state.trackStartIdx = data.start_idx;
                state.trackEndIdx = data.end_idx;
                state.trackTotalFrames = data.total_frames;
                state.trackFps = data.fps || 24;
                state.fps = data.fps || state.fps;
                lastSamTrackKey = samKey;
                updateTrackProgressUI("SAM 3.1: Decoding preview...", samEnd);
                trackMaskImgs = createMaskImageList(data.preview_masks);
                const samRel = clamp(getCurrentRelFrameIdx(data.start_idx, data.total_frames), 0, Math.max(0, trackMaskImgs.length - 1));
                await waitImageReady(trackMaskImgs[samRel] || trackMaskImgs[0]);
                warmDecodeMaskList(trackMaskImgs);
                summaryParts.push(`SAM ${data.count}f`);
            } else if (samAlreadyCached) {
                summaryParts.push(`SAM cached`);
            }

            if (canTrackManual) {
                updateTrackProgressUI("Edit Mask: Tracking camera...", manStart);
                const refTime = state.manualMaskRefTime >= 0 ? state.manualMaskRefTime : (Number(videoEl.currentTime) || 0);
                const dataM = await runAsyncTrackJob("/h3_edit/manual_track", {
                    video_name: state.videoName,
                    trim_start: state.trimStart,
                    trim_end: state.trimEnd,
                    manual_mask_png: state.manualMaskPng,
                    ref_time_sec: refTime,
                    node_id: node.id,
                    prog_start: manStart,
                    prog_end: manEnd,
                }, "Manual track");

                state.manualTrackId = dataM.manual_track_id;
                state.manualTrackStartIdx = dataM.start_idx;
                state.manualTrackEndIdx = dataM.end_idx;
                state.manualTrackTotalFrames = dataM.total_frames;
                state.fps = dataM.fps || state.fps;
                updateTrackProgressUI("Edit Mask: Decoding preview...", manEnd);
                manualTrackImgs = createMaskImageList(dataM.preview_masks);
                const manRel = clamp(getCurrentRelFrameIdx(dataM.start_idx, dataM.total_frames), 0, Math.max(0, manualTrackImgs.length - 1));
                await waitImageReady(manualTrackImgs[manRel] || manualTrackImgs[0]);
                warmDecodeMaskList(manualTrackImgs);
                if (state.paintMode) {
                    state.paintMode = false;
                    syncPaintUI();
                }
                summaryParts.push(`Paint ${dataM.count}f (${dataM.max_disp_px ?? 0}px)`);
            }

            if (!state.overlayVisible) {
                state.overlayVisible = true;
            }
            lastMaskRenderSig = "";
            maskCacheValid = false;
            isTrackingNow = false;
            updateTrackProgressUI(`Tracked ${summaryParts.join(" + ")}`, 1.0, "#6ee7b7");
            updateTrimUI();
            renderMaskOverlay(true);
        } catch (err) {
            console.error(`[${EXT_NAME}] Track error:`, err);
            isTrackingNow = false;
            updateTrackProgressUI(`Err: ${err.message}`, 0.0, "#f87171");
        } finally {
            stopSamCreepTimer();
            isTrackingNow = false;
            trackMaskBtn.disabled = false;
        }
    };

    clearMaskBtn.onclick = () => {
        singleMaskImg = null;
        trackMaskImgs = [];
        state.trackId = "";
        lastSamTrackKey = "";
        samPromptInput.value = "";
        if (wSamPrompt) {
            wSamPrompt.value = "";
            wSamPrompt.callback?.("");
        }
        lastMaskRenderSig = "";
        maskCacheValid = false;
        samStatus.textContent = "Mask & prompt cleared";
        syncStateToWidget();
        renderMaskOverlay(true);
    };

    // Collapsible I/O Controller
    const ioCtrl = installCollapsibleIo(node, root, ioBtn, () => syncStateToWidget());

    const prevOnAdded = node.onAdded;
    node.onAdded = function () {
        const r = prevOnAdded?.apply(this, arguments);
        syncSettingsUI();
        ioCtrl.scheduleRestoreCollapse();
        return r;
    };

    const prevOnConnectionsChange = node.onConnectionsChange;
    node.onConnectionsChange = function () {
        const r = prevOnConnectionsChange?.apply(this, arguments);
        ioCtrl.updateButtonLabel();
        syncSettingsUI();
        return r;
    };

    const prevOnResize = node.onResize;
    node.onResize = function () {
        const r = prevOnResize?.apply(this, arguments);
        if (!isVueNodesMode()) ioCtrl.syncCanvasSlotPositions();
        return r;
    };

    const prevOnDrawBackground = node.onDrawBackground;
    node.onDrawBackground = function () {
        if (!isVueNodesMode()) ioCtrl.syncCanvasSlotPositions();
        return prevOnDrawBackground?.apply(this, arguments);
    };

    const prevOnSerialize = node.onSerialize;
    node.onSerialize = function (o) {
        syncStateToWidget();
        cleanseAuxNullProps(this);
        const r = prevOnSerialize?.apply(this, arguments);
        if (o && typeof o === "object") {
            if (this.properties?.[PROP_KEY]) {
                o.properties = o.properties || {};
                o.properties[PROP_KEY] = { ...this.properties[PROP_KEY] };
            }
            if (o.properties) {
                for (const k of ["aux_id", "cnr_id", "ver"]) {
                    if (o.properties[k] === null) delete o.properties[k];
                }
            }
        }
        return r;
    };

    const resetProgressUI = (label = "Idle", color = "#8bbce8") => {
        statusText.textContent = label;
        statusText.title = label;
        statusText.style.color = color;
        progFill.style.width = "0%";
        progFill.style.background = "#38bdf8";
        progPct.textContent = "0%";
    };

    const matchesThisNodeId = (incomingId) => {
        if (incomingId === undefined || incomingId === null) return true;
        if (node.id === undefined || node.id === null) return false;
        const inc = String(incomingId).trim();
        const cur = String(node.id).trim();
        return inc === cur || inc.endsWith(`:${cur}`);
    };

    const onProgress = (ev) => {
        if (!isLiveGraphNode(node)) return;
        const d = ev?.detail || {};
        if (!matchesThisNodeId(d.node_id)) return;
        const pct = Math.round(clamp(Number(d.progress) || 0, 0, 1) * 100);
        const stg = String(d.stage || "Processing...");
        statusText.textContent = stg;
        statusText.title = stg;
        statusText.style.color = pct >= 100 ? "#6ee7b7" : "#93c5fd";
        progFill.style.width = `${pct}%`;
        progFill.style.background = pct >= 100 ? "#10b981" : "#38bdf8";
        progPct.textContent = `${pct}%`;
        if (document.activeElement !== seedInp && wSeed) {
            seedInp.value = String(Math.floor(Number(wSeed.value ?? 0)));
        }
    };
    const onTrackProgress = (ev) => {
        if (!isLiveGraphNode(node) || !isTrackingNow) return;
        const d = ev?.detail || {};
        if (!matchesThisNodeId(d.node_id)) return;
        const p = clamp(Number(d.progress) || 0, 0, 1);
        updateTrackProgressUI(String(d.stage || "Tracking..."), Math.max(trackCurProgress, p));
    };
    const onExecInterrupted = () => {
        if (!isLiveGraphNode(node)) return;
        resetProgressUI("Interrupted", "#fbbf24");
    };
    const onExecError = (ev) => {
        if (!isLiveGraphNode(node)) return;
        const d = ev?.detail || {};
        if (!matchesThisNodeId(d.node_id)) return;
        resetProgressUI("Error", "#f87171");
    };
    api?.addEventListener?.("h3_edit_progress", onProgress);
    api?.addEventListener?.("h3_edit_track_progress", onTrackProgress);
    api?.addEventListener?.("execution_interrupted", onExecInterrupted);
    api?.addEventListener?.("execution_error", onExecError);

    function updateResponsiveLayout() {
        const lh = leftCol.clientHeight || root.clientHeight || 0;
        const lw = leftCol.clientWidth || 0;
        if (lh < 120 || lw < 120) return;
        const filmH = clamp(Math.round(lh * 0.072), 30, 68);
        const slotW = Math.max(40, (lw - 27) / 4);
        const refH = clamp(Math.min(Math.round(lh * 0.112), Math.round(slotW * 0.68)), 38, 112);
        const promptH = clamp(Math.round(lh * 0.115), 40, 160);
        root.style.setProperty("--h3ed-film-h", `${filmH}px`);
        root.style.setProperty("--h3ed-ref-h", `${refH}px`);
        root.style.setProperty("--h3ed-prompt-h", `${promptH}px`);
    }

    const resizeObs = new ResizeObserver(() => {
        updateResponsiveLayout();
        renderMaskOverlay();
        scheduleFilmstripRedraw(140);
    });
    resizeObs.observe(root);

    const prevOnConfigure = node.onConfigure;
    node.onConfigure = function () {
        const r = prevOnConfigure?.apply(this, arguments);
        cleanseAuxNullProps(this);
        for (const wName of HIDDEN_WIDGET_NAMES) hideWidgetSafe(this, wName);
        let loaded = this.properties?.[PROP_KEY];
        if (stateWidget?.value) {
            try { loaded = { ...(loaded || {}), ...JSON.parse(stateWidget.value) }; } catch {}
        }
        state = normalizeState(loaded);
        ioCtrl.setCollapsed(Boolean(state.slotsCollapsed));
        opSlider.value = String(state.overlayOpacity);
        syncAudioControls();
        setTab(state.activeTab);
        syncSettingsUI();
        if (state.videoName) attachVideoByName(state.videoName, { preserveManualMask: true });
        else updateTrimUI();
        loadManualMaskFromDataUrl(state.manualMaskPng);
        renderRefSlots();
        syncPaintUI();
        ioCtrl.scheduleRestoreCollapse();
        return r;
    };

    const prevOnRemoved = node.onRemoved;
    node.onRemoved = function () {
        stripJobId++;
        if (filmResizeTimerId !== null) {
            clearTimeout(filmResizeTimerId);
            filmResizeTimerId = null;
        }
        stopPlaySyncLoop();
        stopSamCreepTimer();
        if (overlayRafId !== null) {
            cancelAnimationFrame(overlayRafId);
            overlayRafId = null;
        }
        try {
            videoEl.pause();
            videoEl.removeAttribute("src");
            videoEl.load();
            stripVideo.pause();
            stripVideo.removeAttribute("src");
            stripVideo.load();
        } catch {}
        onPointerUp();
        ioCtrl.destroy();
        resizeObs.disconnect();
        api?.removeEventListener?.("h3_edit_progress", onProgress);
        api?.removeEventListener?.("h3_edit_track_progress", onTrackProgress);
        api?.removeEventListener?.("execution_interrupted", onExecInterrupted);
        api?.removeEventListener?.("execution_error", onExecError);
        return prevOnRemoved?.apply(this, arguments);
    };

    const domWidget = node.addDOMWidget("h3_edit_ui", "H3_EDIT_UI", root, {
        serialize: false,
        hideOnZoom: false,
    });
    // Constant minimum size (no node.size dependency -> zero infinite-growth loop in Nodes 1.0)
    domWidget.computeSize = (width) => [Math.max(620, Number(width) || 620), 420];
    domWidget.computeLayoutSize = function () {
        if (this.options?.hideOnZoom && app.canvas?.ds?.scale < 0.5) {
            return { minHeight: 0, maxHeight: 0, minWidth: 0 };
        }
        return {
            minHeight: 420,
            maxHeight: undefined,
            minWidth: 620,
            maxWidth: undefined,
        };
    };

    // Nodes 1.0 Canvas height follow: fill remaining vertical space without affecting Nodes 2.0
    const origDraw = domWidget.draw;
    domWidget.draw = function (ctx, n, widgetWidth, y, widgetHeight) {
        if (!isVueNodesMode()) {
            const nodeH = Number(n?.size?.[1]) || 620;
            const availH = Math.max(360, Math.floor(nodeH - y - 10));
            root.style.height = `${availH}px`;
            root.style.width = "100%";
            if (typeof origDraw === "function") {
                return origDraw.call(this, ctx, n, widgetWidth, y, availH);
            }
            return;
        }
        // In Nodes 2.0, let CSS flex stretch handle height cleanly
        root.style.height = "100%";
        root.style.width = "100%";
        if (typeof origDraw === "function") {
            return origDraw.call(this, ctx, n, widgetWidth, y, widgetHeight);
        }
    };

    setTab(state.activeTab);
    syncAudioControls();
    syncSettingsUI();
    if (state.videoName) attachVideoByName(state.videoName, { preserveManualMask: true });
    else updateTrimUI();
    loadManualMaskFromDataUrl(state.manualMaskPng);
    renderRefSlots();
    syncPaintUI();
    ioCtrl.scheduleRestoreCollapse();

    return domWidget;
}

app.registerExtension({
    name: EXT_NAME,
    async beforeRegisterNodeDef(nodeType, nodeData) {
        if (nodeData.name !== TARGET_NODE) return;
        const origOnCreated = nodeType.prototype.onNodeCreated;
        nodeType.prototype.onNodeCreated = function () {
            const r = origOnCreated?.apply(this, arguments);
            createH3EditUI(this);
            this.setSize?.([820, 680]);
            return r;
        };
    },
});
