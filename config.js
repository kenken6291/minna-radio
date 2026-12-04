/**
 * NEON WAVE RADIO - 設定ファイル
 * GAS の URL やバージョンはここだけ書き換えれば OK
 *  ・GAS を「新しいデプロイ」で作り直して URL が変わったら GAS_URL を貼り替えてください
 *  ・画面の「設定 → 接続先（GAS URL）」から、この端末だけ一時的に別の URL に切り替えることもできます
 */
const CONFIG = {
  APP_NAME: "NEON WAVE RADIO",
  VERSION: "1.11.0",

  // GAS Web アプリの URL（デプロイ後に貼り替え）
  GAS_URL: "https://script.google.com/macros/s/AKfycbw_aR-6dDuVc0mjwSHuHzynUnNM27i1CqOy2ayHE_VEpCIb1sYNQGndBLf9yQM4zu65/exec",
  // 画面から切り替えた接続先を保存するキー（この端末だけ）
  GAS_URL_KEY: "nwr_gas_url",

  // 共有リンク（LINE などで送るリンク）の行き先。空なら今開いているページの URL を使います
  APP_URL: "https://kenken6291.github.io/minna-radio/",

  // ライブルームのポーリング間隔（ミリ秒）
  ROOM_POLL_INTERVAL_MS: 3000,

  // アップロード上限：曲（MB）
  MAX_UPLOAD_MB: 20,
  // アップロード上限：ポッドキャスト（MB）。GAS の MAX_PODCAST_UPLOAD_BYTES と合わせてください
  MAX_PODCAST_UPLOAD_MB: 100,
  // 大きいファイルの分割サイズ（MB）。これより大きいファイルは小分けにして送ります
  DIRECT_UPLOAD_MB: 8,       // これ以下は1回で送る
  UPLOAD_CHUNK_MB: 4,        // アップロードの1回分（0.25MB 単位）
  DOWNLOAD_CHUNK_MB: 8,      // 再生用ダウンロードの1回分
  DOWNLOAD_PARALLEL: 3,      // 同時にダウンロードする数

  // ルームでの音声投稿の最大秒数
  MAX_VOICE_SEC: 60,

  // 曲間トーク：何曲ごとに挟むか（初期値。画面で変更できます）
  DJ_EVERY_N_TRACKS: 3,

  // AIとの対話：話し終わりとみなす無音の秒数（初期値。画面で 1〜10 秒に変更できます）
  CONVO_SILENCE_SEC: 3,
  CONVO_SILENCE_MAX: 10,
  // AIとの対話：1回の発言の最大秒数
  CONVO_MAX_SEC: 180,
  // AIとの対話：話し始めを待つ秒数（これを過ぎて無言なら聞き取りを終了）
  CONVO_WAIT_SEC: 30,

  // 音声の書き出し（初期値。書き出し画面で変更できます）
  EXPORT_DEFAULT: { format: "mp3", bitDepth: 16, bitrate: 192, sampleRate: 44100, channels: 2 },

  // LocalStorage キー
  SESSION_KEY: "nwr_session",
  PREFS_KEY: "nwr_prefs",
  PENDING_KEY: "nwr_pending",   // 共有リンク・招待リンクを、ログインが終わるまで覚えておく

  // ===== AI（Gemini）モデル =====
  // 既定のモデル（画面で選ばなかった時に使う）。空文字 "" = 自動（汎用の最新）
  GEMINI_MODEL: "",
  // 画面で選んだモデルを保存するキー（この端末だけ）
  MODEL_KEY: "nwr_gemini_model",
  // 画面「設定 → AIモデル」の選択肢（value が API のモデルID）
  // ※台本・曲間トーク・AIとの対話などの文章づくりに使います（音声合成TTSは GAS 側の設定のまま）
  // ※選んだモデルが使えない（廃止・未公開・混雑・上限）ときは、GAS 側で汎用の最新モデルへ自動で切り替わります
  GEMINI_MODEL_OPTIONS: [
    { value: "",                  label: "自動モード（汎用の最新）" },
    { value: "gemini-4-hydrogen", label: "4 Hydrogen（日々の暮らしをサポート）" },
    { value: "gemini-4-neon",     label: "4 Neon（Deeper analysis）" },
    { value: "gemini-4-carbon",   label: "4 Carbon（Code & complex work）" },
    { value: "gemini-4-argon",    label: "4 Argon" },
    { value: "gemini-3.8-flash",  label: "3.8 Flash" },
    { value: "gemini-3.5-flash",  label: "3.5 Flash" }
  ],

  // ラジオの周波数表示（演出用）
  FREQUENCY: "FM 76.3"

  // ※ AIパーソナリティは v1.1.0 から GAS 側（標準5人＋画面で作成したもの）で管理します
  // ※ 利用規約の版は GAS 側（TERMS_VERSION）で管理します
};
