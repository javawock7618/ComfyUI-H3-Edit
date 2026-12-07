# ComfyUI-H3-Edit

[English](README.md) | **日本語**

ComfyUI 向けのオールインワン **MiniMax-H3** 動画編集カスタムノードです。フィルムストリップ形式のタイムライントリミング、ネイティブ **SAM 3.1** 自動トラッキング、**手動マスクペイント（`Edit Mask`）**、内蔵 Edit LoRA 適用、**ネイティブ Context Windows** ＆ **RefVideo Chunk Stitch**、2パス Latent Upscale、VideoDeflicker、元動画への自動スプライス合成を 1 ノードに統合しています。

---

## v0.1.5 の新機能

### 1. 手動マスク編集モード（`Edit Mask`）＆ SAM 3.1 ハイブリッド補正
- **プレビューバー統合ペイントツール**：SAM バー内の **`Edit Mask`** ボタンを ON にすると、動画プレビュー上の任意のフレームに直接マスクを描画・消去できます。
- **ブラシ・消しゴム・補助ツール**：
  - **`Brush`**：SAM 3.1 を使わない完全手動マスクの作成や、SAM 3.1 で検出したマスクへの加筆ができます。
  - **`Eraser`**：手動ペイントの消去だけでなく、**SAM 3.1 が検出したマスク領域も直接削って補正**できます。
  - **ブラシサイズ（`Size`）**：`4`〜`140` px で調整可能。キャンバス拡大・縮小（ズーム）に完全追従するガイド円をリアルタイム表示します。
  - **Undo（`↶`）＆ 手動ペイント消去（ゴミ箱アイコン）**：最大 20 手までやり直し可能。ゴミ箱ボタンは SAM 3.1 のプロンプト・マスクを保持したまま手動ペイントだけをクリアします。
- **SAM 3.1 と同一仕様のリアルタイムプレビュー**：描いたマスクは SAM 3.1 とまったく同じ描画パイプラインに統合されており、赤半透明オーバーレイ、`Mask: ON/OFF`、`Op`（不透明度）、`Mask Grow`、`Mask Blur`、`Mask Invert` がリアルタイムで反映されます。
- **ワークフロー保存・復元対応**：ペイントしたマスクはノード状態に自動保存され、ワークフローの再読み込みや複製後もそのまま復元されます。

### 2. RefVideo Chunk Stitch（長尺 `refvideo_no_lora` の繰り返し解消）
- **先頭フレーム繰り返しの解消**：`Edit Mode = refvideo_no_lora` かつ `Enable Ctx = ON` で `Ctx Length` を超える長尺動画を処理する際、MiniMax-H3 の `17k+5` フレーム／`5k+2` Latent グリッドに合わせてウィンドウごとに `ref_video_0` を切り出して推論するよう改善しました。
- **重複アンカー＋クロスフェード結合**：前ウィンドウの重複区間 Latent を引き継ぎつつ `MiniMaxH3AddGuide` で繋ぎ目を固定し、重複区間を滑らかにブレンドします。
- **モード連動 UI 表記**：`refvideo_no_lora` 選択時、`Fuse Method` の表示が **`cosine-fade`** / **`linear-fade`** / **`flat-avg`** に切り替わり、ネイティブ Context Windows のステップ内融合（`pyramid` / `overlap-linear` / `flat`）と明確に区別できます。

### 3. SAM 3.1 スレッショルド入力・範囲の修正
- `SAM Threshold` の範囲を標準 `SAM3_VideoTrack` に合わせて `0.00–1.00`（刻み `0.01`）へ統一しました。
- 数値ボックスの水平ドラッグ（スクラブ）、クリック全選択による直接入力、および `0.0` 指定時に `0.50` へ戻ってしまう不具合を修正しました。

---

## 主な機能

- **オールインワン・スマート UI**：
  - **ComfyUI Nodes 2.0（Frontend 1.61+）** と **従来の Nodes 1.0** キャンバスの両方に対応。
  - 上部バーの **`▾ I/O`** ボタンで入出力ソケットを折りたたみ、配線を維持したままワークスペースを広く使えます。
- **フィルムストリップ・タイムライントリミング**：
  - MP4 / MOV / WEBM 動画をプレビュー枠へのドラッグ＆ドロップ、または **`📂 Load Video`** から読み込み可能。
  - サムネイル表示の ON/OFF・ズーム（`0.5x–4.0x`）、トリム範囲指定、シークバー、音声ミュート・音量調整、MiniMax-H3 の **`17k+5`** フレームグリッド（`5, 22, 39, 56, 73, 90, 107, 124, ...`）への自動スナッププレビューを搭載。
- **3種類の編集パイプライン**：
  - `addguide_edit` *（推奨）*：`MiniMaxH3AddGuide`（`frame_idx=0`）で元動画の動きを厳密に維持しながら編集。内蔵 Edit LoRA と `vfx_edit:` 自動プレフィックスに対応。
  - `refvideo_no_lora`：LoRA を使わず `MiniMaxH3ReferenceToVideo` で編集（長尺時は自動で **RefVideo Chunk Stitch** を使用）。
  - `latent_inpaint`：元動画を AV Latent へエンコードし、時空間マスク（`noise_mask`）でインペイント編集。
- **2パス高画質化パイプライン（Draft → Latent Upscale）**：
  - **Pass 1（Draft）**：`auto_960`（長辺 960px 上限）または任意倍率（`0.5`〜`1.0`）で高速にベース生成。
  - **Pass 2（Refine）**：`MiniMaxH3LatentUpscaleWithModel` で元動画解像度へアップスケールしてディテールを再サンプル（音声はクリーンな Pass 1 結果を保護）。
- **ポスト処理 ＆ 元動画へのスプライス合成**：
  - `optical_flow_model` 接続時に `VideoDeflicker` を自動適用。
  - `Mask Apply`：`post_composite`（自然な照明馴染み合成） / `latent_mask` / `both` / `off`
  - `Output Scope`：`splice_full_video`（編集区間を元のフル動画へ自動結合） / `edited_segment_only`（編集区間のみ出力）

---

## インストール方法

### 方法 1：ComfyUI Manager / Comfy Registry からインストール
ComfyUI Manager で **`ComfyUI-H3-Edit`**（`comfyui-h3-edit`）を検索してインストールし、ComfyUI を再起動してください。

### 方法 2：Git Clone による手動インストール
```bash
cd ComfyUI/custom_nodes
git clone https://github.com/javawock7618/ComfyUI-H3-Edit.git
cd ComfyUI-H3-Edit
pip install -r requirements.txt
```
インストール後、**ComfyUI 本体を再起動** してください。

> **前提環境**：本ノードは ComfyUI 標準の MiniMax-H3 ノード群（`MiniMaxH3ReferenceToVideo`, `MiniMaxH3AddGuide`, `MiniMaxH3LatentUpscaleWithModel`, `EmptyMiniMaxH3LatentAV`）およびネイティブ SAM 3.1 ノード群（`SAM3_VideoTrack`, `SAM3_TrackToMask`）を内部で呼び出します。最新の ComfyUI をご使用ください。

---

## 入出力ソケット一覧

### 必須入力（Required）
| ソケット名 | 型 | 説明 |
| :--- | :--- | :--- |
| `model` | `MODEL` | MiniMax-H3 ベースモデル |
| `clip` | `CLIP` | MiniMax-H3 テキストエンコーダー |
| `vae_video` | `VAE` | MiniMax-H3 Video VAE |
| `vae_audio` | `VAE` | MiniMax-H3 Audio VAE |

### 任意入力（Optional）
| ソケット名 | 型 | 説明 |
| :--- | :--- | :--- |
| `prompt_input` | `STRING` | 外部プロンプト入力（接続時はノード内の Edit Prompt 欄を上書きします） |
| `ref_image` | `IMAGE` | 任意の参照画像（1フレーム目編集画像を使う FFP ワークフロー等） |
| `latent_upscale_model` | `LATENT_UPSCALE_MODEL` | Pass 2 高解像度リファイン用の MiniMax-H3 Latent Upscale モデル |
| `optical_flow_model` | `*` | `VideoDeflicker` 用のオプティカルフローモデル（未接続時は自動スキップ） |

### 出力（Outputs）
| ソケット名 | 型 | 説明 |
| :--- | :--- | :--- |
| `images` | `IMAGE` | 元動画へスプライス合成済みのフル動画（`Output Scope` が `edited_segment_only` の場合は編集区間のみ） |
| `audio` | `AUDIO` | 元動画音声・H3 生成音声、またはミュート時は `None` |
| `mask` | `MASK` | 出力フレームに対応する処理済みマスク |
| `edited_segment` | `IMAGE` | スプライス合成前の編集区間のみの映像 |
| `fps` | `FLOAT` | 元動画のフレームレート |

---

## 設定タブ一覧（UI リファレンス）

### 1. `Edit / Mask` タブ
- **Edit Mode**：`addguide_edit` / `refvideo_no_lora` / `latent_inpaint`
- **Edit LoRA / LoRA Str**：内蔵 Edit LoRA の選択と適用強度（`0.00–2.00`、`addguide_edit` 時に有効）
- **SAM 3.1 Ckpt / SAM Threshold**：ネイティブ SAM 3.1 チェックポイントと検出閾値（`0.00–1.00`）
- **Mask Apply**：`post_composite` / `latent_mask` / `both` / `off`
- **Mask Grow / Mask Blur / Mask Invert**：マスクの膨張・収縮（`-64`〜`+64` px）、境界ぼかし（`0.0–64.0`）、マスク反転（プレビューに即時反映）

### 2. `Sampler / Ctx` タブ
- **Draft Scale**：`auto_960` / `0.5` / `0.67` / `0.75` / `1.0`
- **Sampler / Scheduler / Steps / CFG / Denoise / Seed**：Pass 1 のサンプリング設定（シード固定／自動ランダム切替対応）
- **Enable Ctx / Ctx Length / Ctx Overlap / Fuse Method / FreeNoise**：
  - `addguide_edit`・`latent_inpaint`・Pass 2 では ComfyUI ネイティブの `STATIC_STANDARD`（`dim=2`）Context Windows を使用。
  - 長尺の `refvideo_no_lora` では **RefVideo Chunk Stitch**（`cosine-fade` / `linear-fade` / `flat-avg`）を使用。

### 3. `Up / Out` タブ
- **Latent Upscale / Up Steps / Up Denoise**：Pass 2 Latent Upscale の有効化・ステップ数・デノイズ強度
- **Deflicker / Deflicker Str**：フリッカー低減の有効化とブレンド強度（`0.00–1.00`）
- **Audio Mode**：`keep_original`（元動画の音声を維持） / `generated_h3`（H3 生成音声を使用） / `mute`
- **Output Scope**：`splice_full_video`（元動画へ結合） / `edited_segment_only`（編集区間のみ）
- **Snap 17k+5**：トリム区間を MiniMax-H3 の `17k+5` フレームグリッドへ自動パディングして生成し、出力時に元の長さへ正確にトリムバック

---

## 更新履歴（Changelog）

- **v0.1.5**
  - **手動マスク編集モード（`Edit Mask`）** を追加（`Brush` / `Eraser` / `Size` / `Undo` / クリア機能を搭載し、手動単体マスクと SAM 3.1 マスクの加筆・削除補正の両方に対応）。
  - 長尺 `refvideo_no_lora` での先頭繰り返しを解消する **RefVideo Chunk Stitch** を実装し、`Fuse Method` の UI 表記を `cosine-fade` / `linear-fade` / `flat-avg` に動的切替。
  - `SAM Threshold` 数値ボックスの水平ドラッグ・テキスト選択・`0.0` 指定時の挙動を修正。
- **v0.1.3 – v0.1.4**
  - 数値ボックスのポインター捕捉とマスクプレビュー描画の軽量化を実施。
- **v0.1.2**
  - SAM ターゲット未指定時の `Mask Invert` 誤動作修正、HTTP プレビュー時の進捗バー干渉防止、Nodes 2.0 I/O 折りたたみ・Ctrl+C 複製保護を強化。
- **v0.1.0**
  - `ComfyUI-H3-Edit` 初回リリース。
