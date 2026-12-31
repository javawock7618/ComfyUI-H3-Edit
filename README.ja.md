# ComfyUI-H3-Edit

[English](README.md) | **日本語**

ComfyUI 向けのオールインワン **MiniMax-H3** 動画編集カスタムノードです。フィルムストリップ形式のタイムライントリミング、ネイティブ **SAM 3.1** 自動トラッキング、**手動マスクペイント（`Edit Mask`）**、内蔵 Edit LoRA 適用、**ネイティブ Context Windows** ＆ **RefVideo Chunk Stitch**、2パス Latent Upscale、VideoDeflicker、元動画への自動スプライス合成を 1 ノードに統合しています。

---

## v0.2.0 の新機能

### 手動 `Edit Mask` のカメラ移動自動追随（`Manual Track`）＋ フレーム同期プレビュー＆進捗バー対応
- **手動ペイントマスクの双方向カメラ追随（`/h3_edit/manual_track`）**：
  - `Edit / Mask` タブに **`Manual Track`**（既定 ON）を追加し、`Edit Mask` で塗った `Brush`（追加）および `Eraser`（SAM 3.1 マスク削り）を描画フレーム基準で前後双方向へ自動追随できるようになりました。
  - CLAHE コントラスト強調 ＋ Hanning 窓付き位相相関による粗推定 ＋ 初期フロー付きピラミッド LK オプティカルフロー ＋ RANSAC 部分アフィン／ホモグラフィ推定、およびプレマルチプライド補間ワープにより、暗い室内や高速パンのモーションブラー下でも境界を鮮明に保ったまま追随します。
  - **`🎬 Track`** ボタンが SAM 3.1 と手動 `Edit Mask` の両方を統合トラッキングします（SAM 3.1 の設定が未変更なら重い SAM 再推論を自動スキップして手動追随のみ即実行、`Shift + クリック` で強制再実行）。
- **トラック処理のリアルタイム進捗表示（`h3_edit_track_progress`）**：
  - `🎬 Track` 実行中の各フェーズ・フレーム進捗をノード上部のステータス表記とプログレスバーへリアルタイム反映します（Queue 実行状態へ干渉しない専用イベントを使用）。
- **フレーム単位の滑らかなプレビュー同期（`requestVideoFrameCallback`）**：
  - 再生中のマスク更新を従来の `timeupdate`（約 4fps）から `requestVideoFrameCallback`（フォールバック：`requestAnimationFrame`）と全フレーム先行デコードへ移行し、パン移動中のマスクのカクつきを解消しました。
- **完了後の ComfyUI ステータス残留を修正**：
  - ゴースト実行リカバリ時に ComfyUI 上部の進捗バーが `Total: 0%` で再表示されて残る不具合を修正しました。

---

## v0.1.9 の新機能

### `/history` からの下流ノード `executed` 自動復元 ＆ 進捗バー残留対策の強化
- **長時間実行後のプレビュー未表示を自動リカバリ**：
  - 動画ファイルは書き出されているのに WebSocket の最終 `executed` 通知が取りこぼされて「`0 active`・`Total: 95%` のまま下流ノードにビデオが表示されない」状態になった際、`/queue` 完了確認後に `/history/{prompt_id}`（フォールバック：`/history?max_items=1`）を取得します。
  - 未達だった下流出力ノード（`jvX-Preview Video` / `jvX-Video Saver` / 標準 `Save Video` 等）へ `executed` イベントを自動で補完ディスパッチし、二重表示を防ぎつつビデオプレビューを復元します。
- **エンコード待ちリトライ延長 ＆ 進捗バー完全クリア**：
  - 下流ノードの動画エンコード待ちリトライを約 60 秒まで延長し、確定した `prompt_id` で `executing`・`progress_state`・`progress`・`execution_success`・`status` を確実にクリアします。

---

## v0.1.8 の新機能

### 低デノイズ時の `shift_video` 自動クランプ（`≤ 5.0`）＋ Pass 2 の Edit LoRA 分離
- **暗部・夜景での全体ノイズ（粒状ザラつき）を抑制（`_clamp_h3_refine_shift`）**：
  - 上流モデルに高い `shift_video`（例：通常生成用の `12.0`）が設定された状態で低デノイズ（`denoise < 0.85`：Pass 2 の Latent Upscale や低デノイズ Pass 1）を実行する際、クローンしたモデル側だけ自動的に **`shift_video = 5.0`** へクランプします（上流ワークフローの `model` は一切変更せず、`audio_shift` も維持します）。
  - ネイティブの `MiniMaxH3SigmaShift` を優先使用し、適用後のシフト値を再検証した上で未反映時は `model_sampling` のディープコピーパッチへ安全にフォールバックします。
- **Pass 2（Latent Upscale / Refine）での Edit LoRA ＆ `vfx_edit:` プレフィックス分離**：
  - Pass 1 完了後に Edit LoRA 適用済みモデルを解放し、Pass 2 は **Edit LoRA を外した元のベースモデル** ＋ **先頭の `vfx_edit:` を除いた素のプロンプト**（ベース `clip`）でリファインします。これによりガイド映像なしの Pass 2 で Edit LoRA が暗部ノイズを乗せる現象を防止します。
  - `Up Denoise = 0.00` 指定時は Pass 2 サンプラーを安全にバイパスし、アップスケール済み Latent をそのままデコードします。
- **ゴースト実行状態の自動クリア ＆ サブグラフ対応強化**：
  - 長時間実行時に完了イベントが取りこぼされて ComfyUI 上部の進捗バーや青い実行枠が残った場合、`/queue` を裏取りして自動でクリアします。
  - サブグラフ内の `parent:id` 形式ノード ID 照合およびライブグラフ判定ガードを追加しました。

---

## v0.1.6 の新機能

### 生成後・複数ターゲット対応 SAM 3.1 前景パススルー（`FG Passthrough`）＋ 塊単位の低周波差分ゲート
- **日本語の看板・路線図を 100% 無劣化で守りながら、ランダムな人混み・車・バイク・猫を自然に手前通過**：
  - `Mask Apply = post_composite` で駅名標や路線図を保護している状態で、`Edit / Mask` タブの **`FG Targets`** に横切る対象をカンマ区切りで指定（例：`person` や `person, car, motorcycle, cat`）すると、VAE デコード直後・最終合成直前に生成映像へ SAM 3.1 を自動実行します。
  - 各ターゲットを個別に検出して和集合を取るため、ランダムな人混みや複数種類のオブジェクトが看板の手前を横切っても、**トリム分割なしで毎フレーム自動的に前景だけ保護をくり抜いて最前面へ表示**します。
- **塊（シルエット）単位の低周波差分ゲート（`Diff Gate`）**：
  - 元動画と生成動画を強くローパス処理（低周波化）して比較し、SAM 3.1 が検出した**連結シルエット（塊）単位で上位 85 パーセンタイル差分**を判定します。
  - **ポスター内の印刷された人物・動物などの誤検出を防止**：看板やポスター内に印刷された静止オブジェクトは低周波差分が極小のため塊ごと棄却され、元動画の鮮明な文字・絵柄が 100% 保護されます。
  - **背景と同系色でも胴体に穴が空かない**：白い路線図の前を白い服の人が横切っても、頭・髪・ズボン・影などが同一シルエット塊に含まれるため、全身丸ごと穴空きなしで綺麗にパススルーします。
- **タイトな境界ぼかし（`FG Blur`、既定 `1.5` px）**：人の輪郭のすぐ隣にある日本語文字へ生成映像の滲みが出にくい値に設定しています。`FG Targets` が空欄のときは完全 OFF となり、既存ワークフローとも 100% 互換です。
- **Tips（モーションブラーが強い人混み対策）**：タイムラプス風などモーションブラーが強い人混みが看板の前を横切る場合は、**`FG Targets`** に **`person, crowd`** と指定する（既定値 `FG Thresh = 0.50` / `FG Blur = 1.5` / `Diff Gate = 0.08`）と、くっきりした人物とブレた群衆の両方を安定して手前通過させられます。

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
- **CodecOPSD / OPSD LoRA**：公式 `ComfyUI-CodecOPSD` への任意ブリッジ（`Edit Mode = refvideo_no_lora` かつ公式ノード導入時のみ有効、`addguide_edit` / `latent_inpaint` および Pass 2 では自動スキップ）
- **SAM 3.1 Ckpt / SAM Threshold**：ネイティブ SAM 3.1 チェックポイントと検出閾値（`0.00–1.00`）
- **Mask Apply**：`post_composite` / `latent_mask` / `both` / `off`
- **Mask Grow / Mask Blur / Mask Invert**：マスクの膨張・収縮（`-64`〜`+64` px）、境界ぼかし（`0.0–64.0`）、マスク反転（プレビューに即時反映）
- **FG Targets / FG Thresh / FG Blur / Diff Gate**：生成後・複数ターゲット対応の SAM 3.1 前景パススルー（カンマ区切り：`person, car, motorcycle, cat` 等）、検出閾値（`0.00–1.00`）、タイト境界ぼかし（`0.0–16.0` px）、塊単位の低周波差分ゲート（`0.00–0.50`、`0.00` で OFF）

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

- **v0.2.14**
  - **`refvideo_no_lora` モード専用の任意 CodecOPSD ブリッジを追加**：公式 `ComfyUI-CodecOPSD`（`CodecOPSDRef2VAEncode` ＋ `CodecOPSDLoRA`、V3 `io.Autogrow` および V1.5 `lora_scope="auto"` / `picture_size="Official setting"` 対応）を動的検出して呼び出す `CodecOPSD` / `OPSD LoRA` 設定および `GET /h3_edit/codecopsd_status` API を追加しました。単一パス・長尺 `RefVideo Chunk Stitch` の両方の Pass 1 で参照動画トークン削減による高速化が効きます。
  - `addguide_edit` / `latent_inpaint` 選択時および公式ノード未導入時は UI を自動グレーアウトしてスキップし、Pass 2 では適用せず `_release_cloned_patcher()` でクローンを解放、エラー時も通常の `refvideo_no_lora` へ安全にフォールバックします。
- **v0.2.13**
  - **Pass 2 VRAM ガード時の Overlap 自動連動縮小（`_calc_pass2_guard_overlap`）**：16〜24 GB GPU × 高解像度で Pass 2 の `context_length` が自動キャップされた際（例：`124f -> 90f` / `73f`）、H3 格子（`17k + 5`）上で `context_overlap` も実効ウィンドウ長の約 1/3 以下（`90f -> 22f` / `73f -> 22f` / `107f -> 39f`）へ自動縮小するよう修正しました。30 秒 FHD の Pass 2 ウィンドウ数が 24 GB GPU で **14 → 11 ウィンドウ**、16 GB GPU で **20 → 14 ウィンドウ** へ削減されます。
  - **フェーズ境界のモデル解放（`_unload_models_for_phase`）**：Pass 1 コンディショニング完了後に Qwen3-VL / VAE を、FHD VAE デコード直前に DiT をそれぞれアンロードすることで、Dynamic VRAM ステージングによる共有 GPU メモリ張り付きやシステム RAM 逼迫を防ぎます。
- **v0.2.12**
  - **Pass 2（Latent Upscale）を 2〜3 倍高速化**：Pass 1 開始前（CLIP が VRAM に常駐している間）に Pass 2 用クリーン Conditioning（`minimax_refs` 除外・CPU 退避）を事前構築するよう変更し、Pass 1 → Pass 2 間の Qwen3-VL（CLIP）再ロードと MiniMax-H3 追い出しを完全解消。
  - Pass 2 の分割方式を `ComfyUI-H3-Context-Chain` と同じ逐次 **Chained Context Windows（`_sample_pass2_chained_ccw`）** へ刷新し、`cfg == 1.0` 時の `BasicGuider` + `SamplerCustomAdvanced` 高速パスを追加。
- **v0.2.11**
  - 一時クローン `ModelPatcher` のクリーン解放（`_release_cloned_patcher`）および Pass 2（Latent Upscale）直前の Pass 1 中間 Latent・Conditioning 早期解放を追加し、共有 GPU メモリへの VRAM 溢れによる速度低下とフル GC ストールを解消。
  - 事前確保 `torch.empty` バッファ＋インプレース演算＋全範囲指定時のゼロコピー出力、およびフェーズ境界での明示的 `del` + `gc.collect()` により長尺動画処理時のピーク RAM を大幅削減。
- **v0.2.10**
  - キュー実行後に HTTP ワーカースレッドから SAM 3.1 の `🎯 Preview`（`/h3_edit/sam3_preview`）や `🎬 Track`（`/h3_edit/sam3_track`）を実行した際に `RuntimeError: Inference tensors do not track version counter` が発生する不具合を修正：`_load_sam3_checkpoint()`、`_run_native_sam3_track()`、および HTTP プレビュー／トラックワーカーを `torch.inference_mode()` で保護し、戻り値を通常の非 Inference CPU テンソルへ変換して返すように改善。
- **v0.2.9**
  - 参照画像が未設定の状態で `latent_inpaint` を実行した際に白いモザイク状になる不具合を修正：参照画像 0 枚のときも素の `CLIPTextEncode` へフォールバックせず、常に `MiniMaxH3ReferenceToVideo` 経由で MiniMax-H3 正規のコンディショニングとベース AV Latent を構築するよう改善。
- **v0.2.8**
  - `latent_inpaint` でマスク内が白いノイズ塊になる不具合を修正（`nodes.py`）：Latent 空間マスク縮小を `trilinear` から `adaptive_max_pool3d` ＋ハード 0/1 二値化（`_build_h3_latent_binary_mask`）へ変更、Pass 2 のマスク外背景を元動画フル解像度 VAE Latent でピン留め、時間長パディングのゼロ埋めを末尾フレーム複製（`_encode_video_to_h3_latent`）へ修正、非 AddGuide モードでの `vfx_edit:` プレフィックス自動除去を追加。
  - `Edit Mode` 切替時に推奨 `Mask Apply` を自動選択（`latent_inpaint` → `both`、`addguide_edit` / `refvideo_no_lora` → `post_composite`）するよう改善（ワークフロー再読込時の保存値は維持）。
  - `Edit / Mask` タブの `Edit Mode` 直下に、選択中モードの得意分野・推奨設定を色分け表示する **モード別 TIPS ボックス** を追加。
- **v0.2.7**
  - 外部入力ソケット `ref_image` を廃止し、`ComfyUI-H3-Bridge` と同形式の内蔵 **Reference Images（`Pic 1`〜`Pic 4`）** 4 スロット UI を追加（クリック読込・複数枚ドラッグ＆ドロップ・個別／一括クリア・スロット間ドラッグ並び替え・ワークフロー保存対応）。
  - 読み込んだ内蔵参照画像（`ref_image_0`〜`ref_image_3`、EXIF 回転補正対応）を全 3 モード（`addguide_edit` / `refvideo_no_lora` / `latent_inpaint`）の Pass 1 および Pass 2 の `MiniMaxH3ReferenceToVideo` へ引き継ぐよう対応。
  - ノードウィンドウの縦横リサイズに合わせてフィルムストリップ・参照画像スロット（`object-fit: contain`）・`Edit Prompt` 欄（見出しダブルクリックで高さリセット）が滑らかに追随するよう改善し、リサイズ時のフィルムストリップ再描画をデバウンス化。
- **v0.2.6**
  - `web/h3_edit.js` のタイムライントリム表記を、トリム区間の秒数が先頭で一目で分かる形式（`Trim: 6.57s (1.01s–7.58s, 158f)`）へ改善。`Snap 17k+5` が ON かつ実際にパディングが増えるときのみ `→スナップ後フレーム数` を表示し、チェックボックス切替にも即時連動。
- **v0.2.5**
  - バックエンドのマスク後処理（`_postprocess_mask_tensor`）を OpenCV `cv2.dilate`/`cv2.erode`（`BORDER_REPLICATE`、`F.max_pool2d` と完全一致・200f 1080p で約 40〜200 倍高速化、OpenCV 非導入時は 1D 分離 `F.max_pool2d` へフォールバック）へ置換。
  - `19%` マスク後処理の進捗更新および `SAM 3.1 track cache hit` ログを追加し、長尺クリップのキュー実行時に `14%` で停止して見える問題を解消。
- **v0.2.4**
  - `/h3_edit/sam3_track` および `/h3_edit/manual_track` を非同期バックグラウンドジョブ方式（`GET /h3_edit/track_job/{job_id}` のネイティブ `fetch` ポーリング）へ変更し、200 フレーム以上の長尺動画でも `Err: Fetch timeout` が発生しないよう改善。
  - プレビュー用マスク PNG 生成をワーカースレッド内へ移動して `compress_level=1` で高速化し、`onTrackProgress` の完了後上書きガードおよび `waitImageReady()` タイムアウト保護を追加して進捗バーが確実に `100%` 完了するよう修正。
- **v0.2.3**
  - `web/h3_edit.js` の `Mask Grow` プレビューを従来の輝度加算による擬似表示から、バックエンド（`F.max_pool2d`）と同一挙動の 2D モルフォロジー膨張／収縮（`applyFractionalMorph2D`）へ置き換え。
  - プレビュー時のマスク処理順（`Grow → Blur (sigma = blur × 0.5) → Invert`）を `nodes.py` と完全統一し、静止時プレビュー解像度を最大 `480px` へ引き上げて境界変化を正確に確認できるように改善。
- **v0.2.2**
  - Pass 2（Latent Upscale / Refine）でも `MiniMaxH3ReferenceToVideo` の参照コンディショニング（Pass 1 映像の `ref_video_0` および接続済み `ref_image_0`）を構築して引き継ぐよう修正し、Edit LoRA・`vfx_edit:` 分離と `shift_video <= 5.0` クランプを維持したままアップスケール時の顔立ち変化を解消。
  - `Mask Apply` が `latent_mask` / `both`（または `latent_inpaint`）の際、Pass 2 の Latent にも時空間 `noise_mask` を適用するよう対応。
- **v0.2.1**
  - タイムラインバーに 1 フレーム単位のコマ戻し（`◀|`）・コマ送り（`|▶`、`Shift+クリック` で ±5f）、現在フレームをトリム端へ吸着する `[IN` / `OUT]` ボタン、フレーム番号表示（`#番号`）、シアン色の再生ボタン（`▶`）を追加。
  - 長時間実行後に ComfyUI Frontend 1.61+ の Pinia `execution` ストアへ完了済みジョブが残留するケースを `/queue` 裏取りで検出し、上部の `Total: 0%` バーと赤い `×` ボタンを確実にクリアするよう強化。
- **v0.2.0**
  - 手動 `Edit Mask`（`Brush` / `Eraser`）の双方向カメラ移動追随機能（`Manual Track`・`/h3_edit/manual_track`）を追加（CLAHE ＋ Hanning 位相相関初期フロー付き LK ＋ RANSAC 部分アフィン／ホモグラフィ ＋ プレマルチプライド補間ワープ）。
  - `🎬 Track` 実行中のリアルタイム進捗表記＆プログレスバー連動（専用イベント `h3_edit_track_progress`）、および手動編集後の SAM キャッシュ再利用を追加。
  - プレビュー再生時のマスク同期を `requestVideoFrameCallback` ベース＋先行デコードへ刷新し、パン移動中のカクつきを解消。
  - ゴースト実行リカバリ後に ComfyUI 上部の進捗バーが `Total: 0%` で残留する不具合を修正。
- **v0.1.9**
  - 長時間実行時の `executed` 通知取りこぼしに対し、`/history` から未達の下流出力ノード（`jvX-Preview Video` / `jvX-Video Saver` / `Save Video` 等）へ自動で出力を補完復元する機能を追加。
  - `0 active` / `Total: 95%` 張り付き対策として、確定 `prompt_id` での進捗完全クリアおよび下流エンコード待ちリトライ延長（最大約 60 秒）を実装。
- **v0.1.8**
  - 低デノイズ（`< 0.85`）実行時にクローンモデル側の `shift_video` を `5.0` へ自動クランプする処理を追加（上流モデル非破壊）し、Pass 2 リファイン時の暗部・全体ノイズを低減。
  - Pass 2（Latent Upscale / Refine）を内蔵 Edit LoRA および `vfx_edit:` プレフィックスから分離し、クリーンなベースモデル＋ベース CLIP でリファインするよう改善。
  - `Up Denoise = 0.00` 時の安全なバイパス処理、サブグラフ `parent:id` の進捗照合、ライブグラフ判定ガードを追加。
- **v0.1.7**
  - 長時間実行時の完了通知取りこぼし対策として、`/queue` 裏取りによるゴースト実行状態（進捗バー・青枠残留）の自動クリア機能を追加。
- **v0.1.6**
  - **生成後・複数ターゲット対応 SAM 3.1 前景パススルー（`FG Passthrough`）** と **塊単位の低周波差分ゲート（`Diff Gate`）** を追加。保護した日本語看板・路線図を 100% 無劣化で維持しつつ、ランダムに横切る人混み・車・バイク・猫を切り取られずに最前面通過させ、ポスター内の静止人物などの誤検出を自動抑止。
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
