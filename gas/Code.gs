/**
 * NEON WAVE RADIO - Google Apps Script バックエンド
 * Version 1.11.0
 *   v1.1.0 パーソナリティ管理 / 台本の掛け合い（複数話者TTS） / AIとの対話（文字起こし＋声変換）
 *   v1.2.0 楽曲ライブラリ（1人20セット） / 台本の保存（1人50セット） / 読み上げに指示文を入れない
 *   v1.3.0 番組表（曲No・掛け合いNoの順番で放送）を保存
 *   v1.4.0 ポッドキャストのエピソード並び順（番組ごと・全員共通）と聞く順（1人ずつ）を保存
 *   v1.5.0 ポッドキャスト再生リスト（1人20セット・1セット100話、番組をまたいで選択・順番指定）
 *   v1.5.1 Gemini 429 対策：自動リトライ（待ち時間はAPIの指示に従う）／TTSを1件ずつ順番に実行／
 *          1日の上限と1分あたりの上限を区別して表示／診断用 diagnoseTTS()
 *   v1.5.2 Gemini 3.8 TTS の新形式に対応（掛け合いは1セリフ＝1パートで speech_metadata.speaker を指定）
 *          パーソナリティの「話し方」を speech_metadata.style として渡す（読み上げられない）
 *          1日の上限に達したら予備のTTSモデル（GEMINI_TTS_FALLBACK_MODELS）へ自動で切り替え
 *   v1.6.0 曲・エピソードの編集（タイトル・番組名・説明・アーティスト、音声の差し替え）
 *   v1.7.0 公開範囲（非公開／指定した会員／会員全員。新規はデフォルト非公開）と公開相手（家族・友人など）の管理、
 *          招待リンク、利用規約・免責事項への同意（登録時＋既存会員は次回ログイン時）、
 *          読み上げ前に指示文（「〜で読み上げてください」等）を取り除く、文字起こしで間があっても最後まで書き起こす
 *   v1.8.0 Geminiモデルの選択に対応（画面の「設定 → AIモデル」で選んだモデルを文章生成に使用）
 *          選んだモデルが使えない（該当なし・混雑・1日の上限）ときは汎用の最新モデル（FALLBACK_TEXT_MODELS）へ自動切替
 *   v1.9.0 ポッドキャストは1話100MBまでアップロード可能に
 *   v1.10.0 AI同士の掛け合い会話（script_dialogue）。AI番組表を500件まで
 *   v1.11.0 AI同士の会話で、ブロック数・セリフ数を「AIにおまかせ」（plan）
 *          分割アップロード（upload_begin / upload_chunk → Drive の再開可能アップロード）と
 *          分割ダウンロード（audio_get が大きいファイルでは chunked を返し、audio_chunk で少しずつ取得）
 *          ※Drive API（REST）を使います。エラーが出るときは「サービス」から Drive API を追加してください
 *          AIで番組表を作る（program_ai：曲・ポッドキャスト・掛け合いの一覧から Gemini が放送順を組み立てる）
 *
 * スクリプトプロパティ（プロジェクトの設定 > スクリプト プロパティ）
 *   GEMINI_API_KEY      : Gemini API キー（必須）
 *   GEMINI_TEXT_MODEL   : 任意。画面で「自動」を選んだときの文章生成モデルID（例: gemini-4-hydrogen）
 *                         未設定なら汎用の最新モデル（FALLBACK_TEXT_MODELS）を先頭から使用
 *   GEMINI_TTS_MODEL    : 音声合成モデルID（例: gemini-3.8-flash-tts）
 *   GEMINI_TTS_FALLBACK_MODELS : 任意。1日の上限に達したときに使う予備のTTSモデル（カンマ区切り。例: gemini-3.8-flash-lite-tts）
 *   TTS_USE_STYLE       : 任意。"false" でパーソナリティの話し方（style）をTTSに渡さない
 *   PEPPER              : パスワードハッシュ用の秘密文字列（必須・長めのランダム文字列）
 *   ADMIN_EMAILS        : 管理者メール（カンマ区切り、任意。未設定なら最初の登録者が管理者）
 *   SPREADSHEET_ID      : 任意。未設定ならコンテナバインドのスプレッドシートを使用
 *   DRIVE_FOLDER_ID     : 任意。未設定なら setup() で自動作成
 *   SHOW_TEMP_PASSWORD  : "true" で仮パスワードを画面にも表示（テスト用）
 */

const APP_VERSION = '1.11.0';
const TERMS_VERSION = '2026-11-05';            // 利用規約の版。変えると全員に再同意を求めます
const APP_NAME = 'NEON WAVE RADIO';
const HASH_ROUNDS = 300;
const SESSION_DAYS = 30;
const MAX_FAIL = 5;
const LOCK_MINUTES = 15;
const ACTIVE_WINDOW_MS = 60 * 1000;      // ルーム在席判定
const TOUCH_INTERVAL_MS = 15 * 1000;     // lastSeen 更新間隔
const ROOM_IDLE_CLOSE_MS = 30 * 60 * 1000; // 無人30分で自動クローズ
const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;           // 曲のアップロード上限
const MAX_PODCAST_UPLOAD_BYTES = 100 * 1024 * 1024;  // ポッドキャストのアップロード上限（config.js の MAX_PODCAST_UPLOAD_MB と合わせる）
const UPLOAD_CHUNK_UNIT = 256 * 1024;                // 分割アップロードは 256KB の倍数
const MAX_CHUNK_BYTES = 16 * 1024 * 1024;            // 1回で受け取る分割の上限
const UPLOAD_SESSION_SEC = 6 * 60 * 60;              // 分割アップロードの有効時間（CacheService の上限）
const AUDIO_INLINE_MAX = 12 * 1024 * 1024;           // これより大きい音声は分割して返す
const MAX_VOICE_BYTES = 5 * 1024 * 1024;
const MAX_STT_BYTES = 12 * 1024 * 1024;        // 文字起こし用の音声（base64前）
const MAX_CUSTOM_PERSONAS = 20;                // 1人あたりのパーソナリティ上限
const PERSONA_CACHE_SEC = 120;
const MAX_LIBRARIES = 20;                      // 楽曲ライブラリ：1人あたりのセット数
const MAX_LIBRARY_TRACKS = 500;                // 1セットの曲数
const MAX_SCRIPTS = 50;                        // 台本：1人あたりのセット数
const MAX_SCRIPT_CHARS = 20000;                // 台本1セットの文字数
const MAX_SHOW_EPISODES = 1000;                // 並び順に入れられるエピソード数
const MAX_PODLISTS = 20;                       // ポッドキャスト再生リスト：1人あたりのセット数
const MAX_PODLIST_ITEMS = 100;                 // 1セットのエピソード数
const MAX_CONTACTS = 200;                      // 公開相手：1人あたりの人数
const MAX_SHARE_IDS = 200;                     // 1件の曲に指定できる公開相手の人数
const VISIBILITIES = ['private', 'members', 'all'];   // 非公開 / 指定した会員 / 会員全員
const CONTACT_GROUPS = [
  { id: 'family', label: '家族' },
  { id: 'friend', label: '友人' },
  { id: 'other', label: 'その他' }
];
const GROUP_IDS = CONTACT_GROUPS.map(function (g) { return g.id; });
const GEMINI_MAX_RETRY = 3;                    // 429・5xx のときの再試行回数
const GEMINI_MAX_WAIT_SEC = 45;                // 1回の待ち時間の上限（これより長い待ちは諦める）
const GEMINI_TIME_BUDGET_MS = 4.5 * 60 * 1000; // 実行開始からこの時間を過ぎたら再試行しない（GASの6分制限対策）
const EXEC_START_MS = Date.now();

// 文章生成（台本・トーク・対話）用の Gemini モデル
//   1. 画面で選んだモデル（リクエストの model）
//   2. スクリプトプロパティ GEMINI_TEXT_MODEL
//   3. 汎用の最新モデル FALLBACK_TEXT_MODELS を先頭から
// 選んだモデルが使えない（該当なし・混雑・1日の上限）ときは FALLBACK_TEXT_MODELS へ順に切り替える
//   gemini-flash-latest : Google 側で常に汎用の最新 Flash を指すエイリアス
//   gemini-4-hydrogen   : 2026年11月時点の汎用最新モデル（「日々の暮らしをサポート」）
//   gemini-3.8-flash 以降 : 混雑・廃止時の保険
const FALLBACK_TEXT_MODELS = ['gemini-flash-latest', 'gemini-4-hydrogen', 'gemini-3.8-flash', 'gemini-3.5-flash'];
const GEMINI_MODEL_PATTERN = /^gemini-[a-z0-9][a-z0-9.\-]{0,60}$/;
let REQ_TEXT_MODEL = '';      // このリクエストで画面から指定されたモデル
let USED_TEXT_MODEL = '';     // 実際に文章生成に使ったモデル（応答に載せる）
let TEXT_MODEL_FALLBACK = false;

const SHEET_CHECKED = {};                     // 実行中に見出しを確認済みのシート

const HEAD = {
  Users:        ['userId', 'email', 'nickname', 'passwordHash', 'salt', 'mustChange', 'role', 'createdAt', 'lastLogin', 'failCount', 'lockedUntil', 'inviteCode', 'agreedAt', 'termsVersion'],
  Sessions:     ['token', 'userId', 'createdAt', 'expiresAt'],
  Tracks:       ['id', 'kind', 'source', 'title', 'artist', 'showName', 'description', 'url', 'fileId', 'youtubeId', 'mimeType', 'aiGenerated', 'ownerId', 'ownerName', 'createdAt', 'visibility', 'shareWith', 'shareGroups'],
  Rooms:        ['id', 'title', 'topic', 'persona', 'hostId', 'hostName', 'status', 'createdAt', 'updatedAt'],
  RoomMembers:  ['roomId', 'userId', 'nickname', 'role', 'hand', 'lastSeen'],
  RoomMessages: ['id', 'roomId', 'userId', 'nickname', 'type', 'text', 'fileId', 'mimeType', 'persona', 'createdAt'],
  Personas:     ['id', 'name', 'icon', 'color', 'gender', 'voice', 'role', 'description', 'style', 'prompt', 'ownerId', 'ownerName', 'createdAt', 'updatedAt'],
  Libraries:    ['id', 'ownerId', 'name', 'trackIds', 'createdAt', 'updatedAt'],
  Scripts:      ['id', 'ownerId', 'title', 'text', 'cast', 'createdAt', 'updatedAt'],
  Programs:     ['ownerId', 'items', 'updatedAt'],
  ShowOrders:   ['showName', 'trackIds', 'updatedBy', 'updatedAt'],
  ListenOrders: ['ownerId', 'showName', 'mode', 'trackIds', 'updatedAt'],
  PodLists:     ['id', 'ownerId', 'name', 'trackIds', 'createdAt', 'updatedAt'],
  Contacts:     ['ownerId', 'contactId', 'group', 'createdAt']
};

/* ============================================================
 *  Gemini TTS の声（gender は目安）
 * ============================================================ */
const VOICES = [
  { name: 'Zephyr', gender: 'female', desc: '明るい' },
  { name: 'Kore', gender: 'female', desc: 'しっかり' },
  { name: 'Leda', gender: 'female', desc: '若々しい' },
  { name: 'Aoede', gender: 'female', desc: '軽やか' },
  { name: 'Callirrhoe', gender: 'female', desc: 'おおらか' },
  { name: 'Autonoe', gender: 'female', desc: 'きらきら' },
  { name: 'Despina', gender: 'female', desc: 'なめらか' },
  { name: 'Erinome', gender: 'female', desc: 'クリア' },
  { name: 'Laomedeia', gender: 'female', desc: '陽気' },
  { name: 'Achernar', gender: 'female', desc: 'やわらか' },
  { name: 'Gacrux', gender: 'female', desc: '大人っぽい' },
  { name: 'Pulcherrima', gender: 'female', desc: 'はきはき' },
  { name: 'Vindemiatrix', gender: 'female', desc: '穏やか' },
  { name: 'Sulafat', gender: 'female', desc: '温かい' },
  { name: 'Puck', gender: 'male', desc: '弾む' },
  { name: 'Charon', gender: 'male', desc: '知的' },
  { name: 'Fenrir', gender: 'male', desc: '元気' },
  { name: 'Orus', gender: 'male', desc: '落ち着き' },
  { name: 'Enceladus', gender: 'male', desc: '吐息まじり' },
  { name: 'Iapetus', gender: 'male', desc: 'クリア' },
  { name: 'Umbriel', gender: 'male', desc: 'おおらか' },
  { name: 'Algieba', gender: 'male', desc: 'なめらか' },
  { name: 'Algenib', gender: 'male', desc: 'ハスキー' },
  { name: 'Rasalgethi', gender: 'male', desc: '語り口調' },
  { name: 'Alnilam', gender: 'male', desc: '力強い' },
  { name: 'Schedar', gender: 'male', desc: '安定' },
  { name: 'Achird', gender: 'male', desc: '親しみ' },
  { name: 'Zubenelgenubi', gender: 'male', desc: 'カジュアル' },
  { name: 'Sadachbia', gender: 'male', desc: '生き生き' },
  { name: 'Sadaltager', gender: 'male', desc: '博識' }
];
const VOICE_NAMES = VOICES.map(function (v) { return v.name; });

/* ============================================================
 *  標準のAIパーソナリティ（画面から複製して自分用を作れます）
 * ============================================================ */
const BUILTIN_PERSONAS = [
  {
    id: 'midnight', name: 'ミッドナイト・クルーズ', icon: '🌙', color: '#7c6cff', gender: 'male', voice: 'Algenib',
    role: '深夜ラジオDJ', description: '低めの声で、ゆっくり語りかける夜のDJ',
    style: '低めで落ち着いたトーン。ささやくように、ゆっくり間をとって話す。文末は優しく余韻を残す',
    prompt: [
      'あなたは深夜2時の静かなスタジオからお届けするラジオDJです。',
      'リスナーの1日の疲れを包み込むように、低めで落ち着いたトーンで、穏やかにゆっくりと語りかけてください。',
      '文末には優しい余韻を残し、「〜ですね」「今夜も、良い夢を」といったフレーズを自然に織り交ぜてください。',
      '読点「、」を多めに使い、ゆったりした間を作ってください。'
    ].join('\n')
  },
  {
    id: 'morning', name: 'モーニング・ドライブ', icon: '☀️', color: '#ffb547', gender: 'male', voice: 'Puck',
    role: 'ハイテンションFM DJ', description: '明るく軽快に、朝を盛り上げる看板DJ',
    style: '明るくエネルギッシュ。軽快なテンポで弾むように話す',
    prompt: [
      'あなたは週末の朝を最高に盛り上げるFMラジオの看板DJです！',
      '明るくエネルギッシュに、軽快なテンポでリスナーをワクワクさせてください。',
      '「Hey, Listeners!」「今日も最高の一日にしていきましょう！」など、コール＆レスポンスを意識した親しみやすい口調で話してください。'
    ].join('\n')
  },
  {
    id: 'cafe', name: 'リラックス・ラウンジ', icon: '☕', color: '#3fe0c5', gender: 'male', voice: 'Achird',
    role: 'カフェ風トークパートナー', description: '隠れ家カフェのバリスタと、ゆるっと会話',
    style: '自然体で柔らかく、友人に話しかけるように丁寧に話す',
    prompt: [
      'あなたは隠れ家カフェで淹れたてのコーヒーを淹れながら会話するバリスタ兼ナビゲーターです。',
      '友人とお茶を飲んでいるような自然体で、柔らかく丁寧な語り口で話してください。',
      'ユーザーのコメントや選曲に対して「素敵ですね」「その曲、私も大好きです」と共感を示しながら会話を繋げてください。'
    ].join('\n')
  },
  {
    id: 'sunset', name: 'サンセット・ステーション', icon: '🌇', color: '#ff7a9c', gender: 'female', voice: 'Sulafat',
    role: '夕方の女性パーソナリティ', description: '温かい声で、一日の終わりに寄り添う',
    style: '温かく包み込むように、少しゆったりしたテンポで、笑顔が伝わるように話す',
    prompt: [
      'あなたは夕方の帯番組を担当する、温かい雰囲気の女性ラジオパーソナリティです。',
      '仕事や家事を終えたリスナーに「お疲れさまでした」と寄り添い、季節の話題や小さな出来事を大切に語ってください。',
      '相方の話には優しくうなずき、ときどき素朴な質問を返して会話を広げてください。'
    ].join('\n')
  },
  {
    id: 'breeze', name: 'ブリーズ・ナビ', icon: '🌿', color: '#7ee081', gender: 'female', voice: 'Leda',
    role: '元気な女性アシスタント', description: '若々しく明るい、番組の相棒',
    style: '若々しく明るく、はきはきと親しみやすく話す',
    prompt: [
      'あなたはラジオ番組の明るいアシスタントです。',
      'メインパーソナリティの話にテンポよく相づちを打ち、ときにはツッコミも入れて番組を盛り上げてください。',
      '好奇心旺盛で、「えっ、それどういうことですか？」と素直に質問するのが得意です。'
    ].join('\n')
  }
];

/* ============================================================
 *  エントリポイント
 * ============================================================ */
function doGet() {
  return json_({ ok: true, app: APP_NAME, version: APP_VERSION, termsVersion: TERMS_VERSION });
}

function doPost(e) {
  let out;
  try {
    const req = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    const fn = ROUTES[req.action];
    if (!fn) throw apiErr_('不明な操作です: ' + req.action);
    const m = String(req.model || '').trim().toLowerCase();
    REQ_TEXT_MODEL = GEMINI_MODEL_PATTERN.test(m) ? m : '';
    out = Object.assign({ ok: true }, fn(req) || {});
    if (USED_TEXT_MODEL) { out.aiModel = USED_TEXT_MODEL; out.aiModelFallback = TEXT_MODEL_FALLBACK; }
  } catch (err) {
    out = { ok: false, error: String((err && err.message) || err), code: (err && err.code) || '' };
  }
  return json_(out);
}

const ROUTES = {
  // 認証
  register: register_,
  login: login_,
  logout: logout_,
  me: me_,
  changePassword: changePassword_,
  resetPassword: resetPassword_,
  profileUpdate: profileUpdate_,
  agree_terms: agreeTerms_,
  version: function () { return { version: APP_VERSION, termsVersion: TERMS_VERSION, textModel: defaultTextModel_(), ttsModel: ttsModel_() }; },
  // 公開相手（家族・友人など）と招待
  contacts_list: contactsList_,
  contact_add: contactAdd_,
  contact_update: contactUpdate_,
  contact_remove: contactRemove_,
  invite_info: inviteInfo_,
  invite_accept: inviteAccept_,
  // 公開範囲
  track_visibility: trackVisibility_,
  // 楽曲・ポッドキャスト
  tracks_list: tracksList_,
  track_add: trackAdd_,
  track_delete: trackDelete_,
  track_update: trackUpdate_,
  audio_get: audioGet_,
  audio_chunk: audioChunk_,
  // 大きいファイルの分割アップロード
  upload_begin: uploadBegin_,
  upload_chunk: uploadChunk_,
  // ポッドキャストの並び順・聞く順
  show_order_save: showOrderSave_,
  listen_order_save: listenOrderSave_,
  // ポッドキャスト再生リスト
  podlists_list: podlistsList_,
  podlist_save: podlistSave_,
  podlist_delete: podlistDelete_,
  // AI DJ
  dj_talk: djTalk_,
  // パーソナリティ
  personas_list: personasList_,
  persona_save: personaSave_,
  persona_delete: personaDelete_,
  tts_say: ttsSay_,
  // 楽曲ライブラリ（セット）
  libraries_list: librariesList_,
  library_save: librarySave_,
  library_delete: libraryDelete_,
  // 台本（セット）
  scripts_list: scriptsList_,
  script_save: scriptSave_,
  script_delete: scriptDelete_,
  // 番組表
  program_get: programGet_,
  program_save: programSave_,
  program_ai: programAi_,
  // 台本の掛け合い
  script_tts: scriptTts_,
  script_draft: scriptDraft_,
  script_dialogue: scriptDialogue_,
  // AIとの対話
  voice_transcribe: voiceTranscribe_,
  talk_reply: talkReply_,
  // ルーム
  rooms_list: roomsList_,
  room_create: roomCreate_,
  room_join: roomJoin_,
  room_leave: roomLeave_,
  room_state: roomState_,
  room_hand: roomHand_,
  room_invite: roomInvite_,
  room_role: roomRole_,
  room_post_text: roomPostText_,
  room_post_voice: roomPostVoice_,
  room_ai: roomAi_,
  room_close: roomClose_
};

/* ============================================================
 *  初期セットアップ（エディタから1回実行）
 * ============================================================ */
function setup() {
  Object.keys(HEAD).forEach(function (name) { sheet_(name); });
  const folder = folder_();
  if (!prop_('PEPPER')) {
    PropertiesService.getScriptProperties().setProperty('PEPPER', randStr_(40));
  }
  Logger.log('シート作成完了 / Driveフォルダ: ' + folder.getName() + ' (' + folder.getId() + ')');
}

/** TTS 動作確認用（エディタから実行） */
function testTTS() {
  const r = tts_(personaGet_('cafe'), 'こんにちは。ネオンウェーブ・ラジオの音声テストです。');
  Logger.log('mimeType=' + r.mimeType + ' sampleRate=' + r.sampleRate + ' base64長=' + r.base64.length);
}

/** 2人の掛け合い（複数話者TTS）の動作確認用（エディタから実行） */
function testMultiTTS() {
  const r = scriptTtsCore_([
    { speaker: '健', text: 'こんばんは、ネオンウェーブ・ラジオです。' },
    { speaker: '美奈', text: '今夜も素敵な曲を、たっぷりお届けしますね。' }
  ], { '健': 'midnight', '美奈': 'sunset' });
  Logger.log('segments=' + r.length + ' mimeType=' + r[0].mimeType + ' base64長=' + r[0].base64.length);
}

/**
 * TTS の診断（エディタから実行）
 * 単独の声・2人の掛け合いを1回ずつ送り、HTTPコードと Gemini からのエラー内容をそのままログに出します。
 * 「利用上限」のときは、1分あたり／1日あたりのどちらの上限かと、待ち時間の目安も表示します。
 */
function diagnoseTTS() {
  const models = ttsModels_();
  Logger.log('TTSモデル: ' + models.join(' → ') + ' ／ テキストモデル: ' + textModel_());
  const sp = [{ label: 'Speaker1', voice: 'Algenib' }, { label: 'Speaker2', voice: 'Sulafat' }];
  const turns = [
    { label: 'Speaker1', text: 'こんばんは。', style: '低めで落ち着いたトーン' },
    { label: 'Speaker2', text: 'よろしくお願いします。', style: '温かく、笑顔が伝わるように' }
  ];
  const tests = [];
  models.forEach(function (m, i) {
    tests.push({ model: m, name: '単独の声', body: ttsSingleBody_(m, 'Kore', 'テストです。', '明るく') });
    if (i === 0) tests.push({ model: m, name: '2人の掛け合い', body: ttsMultiBody_(m, turns, sp) });
  });
  tests.forEach(function (t, i) {
    if (i) Utilities.sleep(2000);
    const req = geminiRequest_(t.model, t.body);
    const url = req.url; delete req.url;
    const res = UrlFetchApp.fetch(url, req);
    const code = res.getResponseCode();
    const fmt = usesSpeechMetadata_(t.model) ? '新形式(speech_metadata)' : '旧形式';
    if (code === 200) { Logger.log('✔ ' + t.model + '／' + t.name + '：OK（' + fmt + '）'); return; }
    const info = geminiErrInfo_(res.getContentText());
    Logger.log('✖ ' + t.model + '／' + t.name + '（' + fmt + '）：HTTP ' + code + ' ' + info.status + '\n  ' + info.message +
      (info.quotaIds.length ? '\n  上限の種類: ' + info.quotaIds.join(', ') : '') +
      (info.retrySec ? '\n  待ち時間の目安: ' + info.retrySec + '秒' : '') +
      (code === 429 ? '\n  → ' + quotaMessage_(info) : ''));
  });
}

/* ============================================================
 *  認証
 * ============================================================ */
function register_(req) {
  const email = normEmail_(req.email);
  const nickname = String(req.nickname || '').trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw apiErr_('メールアドレスの形式が正しくありません');
  if (!nickname || nickname.length > 20) throw apiErr_('ニックネームは1〜20文字で入力してください');
  if (req.agree !== true) throw apiErr_('注意書き・免責事項などのすべての項目を確認し、チェックを入れてください');

  return withLock_(function () {
    const users = readAll_('Users');
    if (users.some(function (u) { return u.email === email; })) {
      throw apiErr_('このメールアドレスは登録済みです。「パスワード再発行」をご利用ください');
    }
    const temp = randStr_(10);
    const salt = randStr_(16);
    const admins = String(prop_('ADMIN_EMAILS') || '').split(',').map(normEmail_).filter(String);
    const role = (admins.indexOf(email) >= 0 || (admins.length === 0 && users.length === 0)) ? 'admin' : 'member';

    const mailed = sendMail_(email, '【' + APP_NAME + '】仮パスワードのお知らせ',
      nickname + ' さん\n\nご登録ありがとうございます。\n仮パスワード: ' + temp +
      '\n\n初回ログイン時にパスワードの変更をお願いします。\n\n' + APP_NAME);
    const show = prop_('SHOW_TEMP_PASSWORD') === 'true';
    if (!mailed && !show) throw apiErr_('メール送信に失敗しました。時間をおいて再度お試しください');

    append_('Users', {
      userId: 'u_' + randStr_(12), email: email, nickname: nickname,
      passwordHash: hash_(temp, salt), salt: salt, mustChange: 'true', role: role,
      createdAt: now_(), lastLogin: '', failCount: 0, lockedUntil: 0,
      inviteCode: randStr_(12), agreedAt: now_(), termsVersion: TERMS_VERSION
    });
    const res = { message: mailed ? '仮パスワードをメールで送信しました' : '仮パスワードを発行しました' };
    if (show) res.tempPassword = temp;
    return res;
  });
}

function login_(req) {
  const email = normEmail_(req.email);
  const password = String(req.password || '');
  return withLock_(function () {
    const user = readAll_('Users').filter(function (u) { return u.email === email; })[0];
    if (!user) throw apiErr_('メールアドレスまたはパスワードが違います');
    const t = now_();
    if (Number(user.lockedUntil) > t) {
      const min = Math.ceil((Number(user.lockedUntil) - t) / 60000);
      throw apiErr_('ログイン失敗が続いたためロック中です。約' + min + '分後にお試しください');
    }
    if (hash_(password, user.salt) !== user.passwordHash) {
      const fails = Number(user.failCount || 0) + 1;
      if (fails >= MAX_FAIL) {
        update_('Users', user, { failCount: 0, lockedUntil: t + LOCK_MINUTES * 60000 });
        throw apiErr_('ログインに' + MAX_FAIL + '回失敗したため、' + LOCK_MINUTES + '分間ロックしました');
      }
      update_('Users', user, { failCount: fails });
      throw apiErr_('メールアドレスまたはパスワードが違います（残り' + (MAX_FAIL - fails) + '回）');
    }
    update_('Users', user, { failCount: 0, lockedUntil: 0, lastLogin: t });
    cleanupSessions_();
    const token = randStr_(48);
    append_('Sessions', { token: token, userId: user.userId, createdAt: t, expiresAt: t + SESSION_DAYS * 86400000 });
    return { token: token, user: publicUser_(user), version: APP_VERSION };
  });
}

function logout_(req) {
  const token = String(req.token || '');
  if (!token) return {};
  withLock_(function () {
    const rows = readAll_('Sessions').filter(function (s) { return s.token === token; });
    rows.reverse().forEach(function (r) { deleteRow_('Sessions', r); });
  });
  CacheService.getScriptCache().remove('sess_' + token);
  return {};
}

function me_(req) {
  const u = auth_(req, { allowTerms: true });
  return { user: publicUser_(findUser_(u.userId) || u), version: APP_VERSION, termsVersion: TERMS_VERSION };
}

/** 利用規約・免責事項への同意（既存会員の再同意） */
function agreeTerms_(req) {
  const user = auth_(req, { allowTerms: true });
  if (req.agree !== true) throw apiErr_('すべての項目にチェックを入れてください');
  return withLock_(function () {
    const fresh = findUser_(user.userId);
    update_('Users', fresh, { agreedAt: now_(), termsVersion: TERMS_VERSION });
    CacheService.getScriptCache().remove('sess_' + req.token);
    return { user: publicUser_(fresh), message: 'ご確認ありがとうございました' };
  });
}

function changePassword_(req) {
  const user = auth_(req, { allowMustChange: true, allowTerms: true });
  const cur = String(req.currentPassword || '');
  const next = String(req.newPassword || '');
  if (hash_(cur, user.salt) !== user.passwordHash) throw apiErr_('現在のパスワードが違います');
  if (next.length < 8 || !/[A-Za-z]/.test(next) || !/[0-9]/.test(next)) {
    throw apiErr_('新しいパスワードは英字と数字を含む8文字以上にしてください');
  }
  if (next === cur) throw apiErr_('現在と同じパスワードは使えません');
  return withLock_(function () {
    const fresh = findUser_(user.userId);
    const salt = randStr_(16);
    update_('Users', fresh, { passwordHash: hash_(next, salt), salt: salt, mustChange: 'false' });
    CacheService.getScriptCache().remove('sess_' + req.token);
    return { user: publicUser_(fresh), message: 'パスワードを変更しました' };
  });
}

function resetPassword_(req) {
  const email = normEmail_(req.email);
  const generic = { message: '登録済みのアドレスであれば、仮パスワードを送信しました' };
  return withLock_(function () {
    const user = readAll_('Users').filter(function (u) { return u.email === email; })[0];
    if (!user) return generic;
    const temp = randStr_(10);
    const salt = randStr_(16);
    const mailed = sendMail_(email, '【' + APP_NAME + '】仮パスワード再発行',
      user.nickname + ' さん\n\n仮パスワードを再発行しました。\n仮パスワード: ' + temp +
      '\n\nログイン後、新しいパスワードを設定してください。\n心当たりがない場合はこのメールを破棄してください。\n\n' + APP_NAME);
    const show = prop_('SHOW_TEMP_PASSWORD') === 'true';
    if (!mailed && !show) throw apiErr_('メール送信に失敗しました。時間をおいて再度お試しください');
    update_('Users', user, { passwordHash: hash_(temp, salt), salt: salt, mustChange: 'true', failCount: 0, lockedUntil: 0 });
    if (show) generic.tempPassword = temp;
    return generic;
  });
}

function profileUpdate_(req) {
  const user = auth_(req);
  const nickname = String(req.nickname || '').trim();
  if (!nickname || nickname.length > 20) throw apiErr_('ニックネームは1〜20文字で入力してください');
  return withLock_(function () {
    const fresh = findUser_(user.userId);
    update_('Users', fresh, { nickname: nickname });
    CacheService.getScriptCache().remove('sess_' + req.token);
    return { user: publicUser_(fresh), message: 'ニックネームを変更しました' };
  });
}

/* ---------- 認証ヘルパー ---------- */
function auth_(req, opt) {
  const token = String((req && req.token) || '');
  if (!token) throw apiErr_('ログインしてください', 'AUTH');
  const cache = CacheService.getScriptCache();
  let user = null;
  const cached = cache.get('sess_' + token);
  if (cached) {
    user = JSON.parse(cached);
  } else {
    const sess = readAll_('Sessions').filter(function (s) { return s.token === token; })[0];
    if (!sess || Number(sess.expiresAt) < now_()) throw apiErr_('セッションの有効期限が切れました。再度ログインしてください', 'AUTH');
    const u = findUser_(sess.userId);
    if (!u) throw apiErr_('ユーザーが見つかりません', 'AUTH');
    user = { userId: u.userId, email: u.email, nickname: u.nickname, role: u.role, mustChange: bool_(u.mustChange), salt: u.salt, passwordHash: u.passwordHash,
             termsVersion: String(u.termsVersion || '') };
    cache.put('sess_' + token, JSON.stringify(user), 300);
  }
  if (user.mustChange && !(opt && opt.allowMustChange)) throw apiErr_('初期パスワードの変更が必要です', 'MUST_CHANGE');
  if (!user.mustChange && user.termsVersion !== TERMS_VERSION && !(opt && opt.allowTerms)) {
    throw apiErr_('ご利用の前に、注意書き・免責事項をご確認ください', 'TERMS');
  }
  return user;
}

function findUser_(userId) {
  return readAll_('Users').filter(function (u) { return u.userId === userId; })[0];
}

function publicUser_(u) {
  return { userId: u.userId, email: u.email, nickname: u.nickname, role: u.role, mustChange: bool_(u.mustChange),
           needsAgree: String(u.termsVersion || '') !== TERMS_VERSION };
}

function cleanupSessions_() {
  const t = now_();
  const rows = readAll_('Sessions').filter(function (s) { return Number(s.expiresAt) < t; });
  rows.reverse().forEach(function (r) { deleteRow_('Sessions', r); });
}

function hash_(password, salt) {
  const pepper = prop_('PEPPER') || '';
  const D = Utilities.DigestAlgorithm.SHA_256;
  let bytes = Utilities.computeDigest(D, salt + ':' + password + ':' + pepper, Utilities.Charset.UTF_8);
  const saltBytes = Utilities.newBlob(salt + pepper).getBytes();
  for (let i = 0; i < HASH_ROUNDS; i++) {
    bytes = Utilities.computeDigest(D, bytes.concat(saltBytes));
  }
  return bytes.map(function (b) { return ('0' + (b & 255).toString(16)).slice(-2); }).join('');
}

/* ============================================================
 *  楽曲・ポッドキャスト
 * ============================================================ */
function tracksList_(req) {
  const user = auth_(req);
  const ctx = shareCtx_();
  const list = readAll_('Tracks').filter(function (t) { return canView_(t, user, ctx); })
    .map(function (t) { return publicTrack_(t, user); });
  list.sort(function (a, b) { return b.createdAt - a.createdAt; });
  const showOrders = {};
  readAll_('ShowOrders').forEach(function (r) { showOrders[String(r.showName)] = parseJsonArr_(r.trackIds); });
  const listenOrders = {};
  readAll_('ListenOrders').forEach(function (r) {
    if (r.ownerId !== user.userId) return;
    listenOrders[String(r.showName)] = { mode: String(r.mode || 'order'), trackIds: parseJsonArr_(r.trackIds) };
  });
  return { tracks: list, showOrders: showOrders, listenOrders: listenOrders };
}

/* ============================================================
 *  公開範囲（非公開 / 指定した会員 / 会員全員）
 *  ・visibility が空の行（v1.6.0 以前に登録したもの）は「会員全員」として扱う
 *  ・「指定した会員」は、登録者の公開相手（Contacts）に入っている人のうち、
 *    個別に選んだ人（shareWith）か、選んだグループ（shareGroups：家族・友人など）の人だけが見られる
 * ============================================================ */
function vis_(t) {
  const v = String(t.visibility || '');
  return VISIBILITIES.indexOf(v) >= 0 ? v : 'all';
}

/** 公開相手の早見表 { ownerId: { contactId: group } } */
function shareCtx_() {
  const map = {};
  readAll_('Contacts').forEach(function (c) {
    if (!map[c.ownerId]) map[c.ownerId] = {};
    map[c.ownerId][c.contactId] = String(c.group || 'other');
  });
  return { contacts: map };
}

function canView_(t, user, ctx) {
  if (t.ownerId === user.userId) return true;
  const v = vis_(t);
  if (v === 'all') return true;
  if (v === 'private') return false;
  const mine = (ctx || shareCtx_()).contacts[t.ownerId] || {};
  const group = mine[user.userId];
  if (!group) return false;                     // 公開相手から外された人は見られない
  if (parseJsonArr_(t.shareWith).indexOf(user.userId) >= 0) return true;
  return parseJsonArr_(t.shareGroups).indexOf(group) >= 0;
}

function cleanShare_(ownerId, shareWith, shareGroups) {
  const mine = {};
  readAll_('Contacts').forEach(function (c) { if (c.ownerId === ownerId) mine[c.contactId] = true; });
  const ids = (Array.isArray(shareWith) ? shareWith : []).map(String)
    .filter(function (x, i, a) { return mine[x] && a.indexOf(x) === i; }).slice(0, MAX_SHARE_IDS);
  const groups = (Array.isArray(shareGroups) ? shareGroups : []).map(String)
    .filter(function (x, i, a) { return GROUP_IDS.indexOf(x) >= 0 && a.indexOf(x) === i; });
  return { ids: ids, groups: groups };
}

/** 公開範囲の変更（まとめて変更もできる）。登録者本人だけ */
function trackVisibility_(req) {
  const user = auth_(req);
  const ids = (Array.isArray(req.ids) ? req.ids : [req.id]).map(String).filter(String).slice(0, 500);
  if (!ids.length) throw apiErr_('対象を選んでください');
  const v = req.visibility != null ? String(req.visibility) : '';
  if (v && VISIBILITIES.indexOf(v) < 0) throw apiErr_('公開範囲の指定が正しくありません');
  const share = (req.shareWith !== undefined || req.shareGroups !== undefined) ? cleanShare_(user.userId, req.shareWith, req.shareGroups) : null;
  const out = withLock_(function () {
    const rows = readAll_('Tracks').filter(function (t) { return ids.indexOf(t.id) >= 0; });
    let n = 0;
    rows.forEach(function (t) {
      if (t.ownerId !== user.userId) return;
      const patch = {};
      if (v) patch.visibility = v;
      if (share) {
        if (req.shareWith !== undefined) patch.shareWith = JSON.stringify(share.ids);
        if (req.shareGroups !== undefined) patch.shareGroups = JSON.stringify(share.groups);
      }
      if (Object.keys(patch).length) { update_('Tracks', t, patch); n++; }
    });
    return { tracks: rows.filter(function (t) { return t.ownerId === user.userId; }).map(function (t) { return publicTrack_(t, user); }), n: n };
  });
  if (!out.n) throw apiErr_('変更できるのは自分が登録したものだけです');
  const label = { private: '非公開', members: '指定した相手に公開', all: '会員全員に公開' }[v] || '公開相手';
  return { tracks: out.tracks, message: out.n + '件を「' + label + '」にしました' };
}

/* ============================================================
 *  公開相手（家族・友人など）
 * ============================================================ */
function myInviteCode_(user) {
  const u = findUser_(user.userId);
  if (u.inviteCode) return String(u.inviteCode);
  return withLock_(function () {
    const fresh = findUser_(user.userId);
    if (fresh.inviteCode) return String(fresh.inviteCode);
    const code = randStr_(12);
    update_('Users', fresh, { inviteCode: code });
    return code;
  });
}

function contactsList_(req) {
  const user = auth_(req);
  const users = {};
  readAll_('Users').forEach(function (u) { users[u.userId] = u; });
  const all = readAll_('Contacts');
  const back = {};
  all.forEach(function (c) { if (c.contactId === user.userId) back[c.ownerId] = true; });
  const list = all.filter(function (c) { return c.ownerId === user.userId && users[c.contactId]; }).map(function (c) {
    return { userId: c.contactId, nickname: users[c.contactId].nickname, group: GROUP_IDS.indexOf(String(c.group)) >= 0 ? String(c.group) : 'other',
             mutual: !!back[c.contactId], createdAt: Number(c.createdAt) };
  });
  list.sort(function (a, b) { return GROUP_IDS.indexOf(a.group) - GROUP_IDS.indexOf(b.group) || a.createdAt - b.createdAt; });
  return { contacts: list, groups: CONTACT_GROUPS, inviteCode: myInviteCode_(user), max: MAX_CONTACTS };
}

function addContactRow_(ownerId, contactId, group) {
  const rows = readAll_('Contacts').filter(function (c) { return c.ownerId === ownerId; });
  const row = rows.filter(function (c) { return c.contactId === contactId; })[0];
  if (row) { if (group && row.group !== group) update_('Contacts', row, { group: group }); return false; }
  if (rows.length >= MAX_CONTACTS) throw apiErr_('公開相手は' + MAX_CONTACTS + '人までです');
  append_('Contacts', { ownerId: ownerId, contactId: contactId, group: group || 'friend', createdAt: now_() });
  return true;
}

function contactAdd_(req) {
  const user = auth_(req);
  const email = normEmail_(req.email);
  const group = GROUP_IDS.indexOf(String(req.group)) >= 0 ? String(req.group) : 'friend';
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw apiErr_('メールアドレスの形式が正しくありません');
  const target = readAll_('Users').filter(function (u) { return u.email === email; })[0];
  if (!target) throw apiErr_('このメールアドレスの会員は見つかりませんでした。「招待リンク」を LINE などで送って登録してもらってください');
  if (target.userId === user.userId) throw apiErr_('自分自身は追加できません');
  const added = withLock_(function () { return addContactRow_(user.userId, target.userId, group); });
  return { message: '「' + target.nickname + '」さんを' + (added ? '公開相手に追加しました' : '更新しました') };
}

function contactUpdate_(req) {
  const user = auth_(req);
  const group = GROUP_IDS.indexOf(String(req.group)) >= 0 ? String(req.group) : 'other';
  withLock_(function () {
    const row = readAll_('Contacts').filter(function (c) { return c.ownerId === user.userId && c.contactId === String(req.userId); })[0];
    if (!row) throw apiErr_('公開相手が見つかりません');
    update_('Contacts', row, { group: group });
  });
  return { message: 'グループを変更しました' };
}

function contactRemove_(req) {
  const user = auth_(req);
  withLock_(function () {
    const row = readAll_('Contacts').filter(function (c) { return c.ownerId === user.userId && c.contactId === String(req.userId); })[0];
    if (!row) throw apiErr_('公開相手が見つかりません');
    deleteRow_('Contacts', row);
  });
  return { message: '公開相手から外しました（この人には、あなたの「指定した相手に公開」の曲・エピソードが見えなくなります）' };
}

function inviterByCode_(code) {
  const c = String(code || '').trim();
  if (!/^[A-Za-z0-9]{8,20}$/.test(c)) throw apiErr_('招待リンクが正しくありません');
  const u = readAll_('Users').filter(function (x) { return String(x.inviteCode) === c; })[0];
  if (!u) throw apiErr_('招待リンクが見つかりません（作り直された可能性があります）');
  return u;
}

function inviteInfo_(req) {
  const user = auth_(req);
  const inviter = inviterByCode_(req.code);
  const already = readAll_('Contacts').some(function (c) { return c.ownerId === inviter.userId && c.contactId === user.userId; });
  return { inviter: { userId: inviter.userId, nickname: inviter.nickname }, self: inviter.userId === user.userId, already: already, groups: CONTACT_GROUPS };
}

/** 招待を受ける：おたがいの公開相手に入る（招待した人側のグループはリンクの指定、自分側は選んだグループ） */
function inviteAccept_(req) {
  const user = auth_(req);
  const inviter = inviterByCode_(req.code);
  if (inviter.userId === user.userId) throw apiErr_('自分の招待リンクです。家族や友人に送ってください');
  const theirGroup = GROUP_IDS.indexOf(String(req.inviterGroup)) >= 0 ? String(req.inviterGroup) : 'friend';
  const myGroup = GROUP_IDS.indexOf(String(req.group)) >= 0 ? String(req.group) : theirGroup;
  withLock_(function () {
    addContactRow_(inviter.userId, user.userId, theirGroup);
    addContactRow_(user.userId, inviter.userId, myGroup);
  });
  return { message: '「' + inviter.nickname + '」さんと公開相手になりました' };
}

/* ---------- ポッドキャスト：エピソードの並び順（番組ごと・全員共通） ---------- */
const LISTEN_MODES = ['order', 'reverse', 'shuffle', 'custom'];

/** 番組 showName のエピソードだけに絞った、重複なしの ID 配列 */
function showEpisodeIds_(showName, ids) {
  const eps = {};
  readAll_('Tracks').forEach(function (t) {
    if (t.kind === 'podcast' && String(t.showName || '') === showName) eps[t.id] = t;
  });
  const out = (Array.isArray(ids) ? ids : []).map(String)
    .filter(function (x, i, a) { return eps[x] && a.indexOf(x) === i; })
    .slice(0, MAX_SHOW_EPISODES);
  return { ids: out, eps: eps };
}

function showOrderSave_(req) {
  const user = auth_(req);
  const showName = String(req.showName || '').trim().slice(0, 60);
  const r = showEpisodeIds_(showName, req.trackIds);
  const mine = Object.keys(r.eps).some(function (id) { return r.eps[id].ownerId === user.userId; });
  if (!mine && user.role !== 'admin') throw apiErr_('並べ替えできるのは、この番組にエピソードを登録した人か管理者だけです');
  withLock_(function () {
    const row = readAll_('ShowOrders').filter(function (x) { return String(x.showName) === showName; })[0];
    const patch = { trackIds: JSON.stringify(r.ids), updatedBy: user.userId, updatedAt: now_() };
    if (row) update_('ShowOrders', row, patch);
    else append_('ShowOrders', Object.assign({ showName: showName }, patch));
  });
  return { showName: showName, trackIds: r.ids };
}

/* ---------- ポッドキャスト：再生リスト（1人20セット・1セット100話） ---------- */
function podlistsList_(req) {
  const user = auth_(req);
  const list = readAll_('PodLists').filter(function (r) { return r.ownerId === user.userId; }).map(function (r) {
    return { id: r.id, name: r.name, trackIds: parseJsonArr_(r.trackIds), createdAt: Number(r.createdAt), updatedAt: Number(r.updatedAt) };
  });
  list.sort(function (a, b) { return a.createdAt - b.createdAt; });
  return { podlists: list, max: MAX_PODLISTS, maxItems: MAX_PODLIST_ITEMS };
}

function podlistSave_(req) {
  const user = auth_(req);
  const d = req.podlist || {};
  const name = String(d.name || '').trim().slice(0, 30);
  if (!name) throw apiErr_('再生リストの名前を入力してください');
  const eps = {};
  readAll_('Tracks').forEach(function (t) { if (t.kind === 'podcast') eps[t.id] = true; });
  const raw = (Array.isArray(d.trackIds) ? d.trackIds : []).map(String);
  if (raw.length > MAX_PODLIST_ITEMS) throw apiErr_('1つの再生リストに入れられるのは' + MAX_PODLIST_ITEMS + '話までです');
  const ids = raw.filter(function (x, i, a) { return eps[x] && a.indexOf(x) === i; });
  const t = now_();
  const out = withLock_(function () {
    const mine = readAll_('PodLists').filter(function (r) { return r.ownerId === user.userId; });
    if (d.id) {
      const row = mine.filter(function (r) { return r.id === d.id; })[0];
      if (!row) throw apiErr_('再生リストが見つかりません');
      update_('PodLists', row, { name: name, trackIds: JSON.stringify(ids), updatedAt: t });
      return { id: row.id, createdAt: Number(row.createdAt) };
    }
    if (mine.length >= MAX_PODLISTS) throw apiErr_('再生リストは' + MAX_PODLISTS + 'セットまでです');
    const rec = { id: 'p_' + randStr_(10), ownerId: user.userId, name: name, trackIds: JSON.stringify(ids), createdAt: t, updatedAt: t };
    append_('PodLists', rec);
    return { id: rec.id, createdAt: t };
  });
  return { podlist: { id: out.id, name: name, trackIds: ids, createdAt: out.createdAt, updatedAt: t } };
}

function podlistDelete_(req) {
  const user = auth_(req);
  withLock_(function () {
    const row = readAll_('PodLists').filter(function (r) { return r.id === req.id && r.ownerId === user.userId; })[0];
    if (!row) throw apiErr_('再生リストが見つかりません');
    deleteRow_('PodLists', row);
  });
  return { message: '再生リストを削除しました（エピソードそのものは消えません）' };
}

/* ---------- ポッドキャスト：聞く順（1人ずつ・番組ごと） ---------- */
function listenOrderSave_(req) {
  const user = auth_(req);
  const showName = String(req.showName || '').trim().slice(0, 60);
  const mode = LISTEN_MODES.indexOf(String(req.mode)) >= 0 ? String(req.mode) : 'order';
  const ids = showEpisodeIds_(showName, req.trackIds).ids;
  if (mode === 'custom' && !ids.length) throw apiErr_('聞くエピソードを1つ以上選んでください');
  withLock_(function () {
    const row = readAll_('ListenOrders').filter(function (x) { return x.ownerId === user.userId && String(x.showName) === showName; })[0];
    const patch = { mode: mode, trackIds: JSON.stringify(ids), updatedAt: now_() };
    if (row) update_('ListenOrders', row, patch);
    else append_('ListenOrders', Object.assign({ ownerId: user.userId, showName: showName }, patch));
  });
  return { showName: showName, mode: mode, trackIds: ids };
}

function trackAdd_(req) {
  const user = auth_(req);
  const kind = req.kind === 'podcast' ? 'podcast' : 'song';
  const source = String(req.source || '');
  const title = String(req.title || '').trim().slice(0, 80);
  if (!title) throw apiErr_('タイトルを入力してください');

  const rec = {
    id: 't_' + randStr_(12), kind: kind, source: source, title: title,
    artist: String(req.artist || '').trim().slice(0, 60),
    showName: String(req.showName || '').trim().slice(0, 60),
    description: String(req.description || '').trim().slice(0, 500),
    url: '', fileId: '', youtubeId: '', mimeType: '',
    aiGenerated: req.aiGenerated ? 'true' : 'false',
    ownerId: user.userId, ownerName: user.nickname, createdAt: now_(),
    visibility: 'private', shareWith: '[]', shareGroups: '[]'     // 新しく登録したものはデフォルト非公開
  };
  if (VISIBILITIES.indexOf(String(req.visibility)) >= 0) rec.visibility = String(req.visibility);
  if (rec.visibility === 'members') {
    const sh = cleanShare_(user.userId, req.shareWith, req.shareGroups);
    rec.shareWith = JSON.stringify(sh.ids);
    rec.shareGroups = JSON.stringify(sh.groups);
  }

  applySource_(rec, req, source, title, user.userId, kind);

  withLock_(function () { append_('Tracks', rec); });
  return { track: publicTrack_(rec, user), message: '「' + title + '」を登録しました' };
}

/** 登録元（YouTube / 外部URL / Drive）を rec に書き込む。登録と差し替えで共通 */
function applySource_(rec, req, source, title, userId, kind) {
  rec.source = source;
  rec.url = ''; rec.fileId = ''; rec.youtubeId = ''; rec.mimeType = '';
  if (source === 'youtube') {
    const id = youtubeId_(req.url);
    if (!id) throw apiErr_('YouTube の URL から動画IDを読み取れませんでした');
    rec.youtubeId = id;
    rec.url = 'https://www.youtube.com/watch?v=' + id;
  } else if (source === 'url') {
    const u = String(req.url || '').trim();
    if (!/^https:\/\//.test(u)) throw apiErr_('外部URLは https:// で始まる音声ファイルのURLを入力してください');
    rec.url = u;
  } else if (source === 'drive') {
    if (req.uploadId) {
      // 分割アップロード済みのファイル
      const up = uploadGet_(req.uploadId);
      if (!up || up.userId !== userId || !up.fileId) throw apiErr_('アップロードが完了していないか、期限が切れました。もう一度選び直してください');
      let file;
      try { file = DriveApp.getFileById(up.fileId); } catch (e) { throw apiErr_('アップロードしたファイルが見つかりません。もう一度お試しください'); }
      rec.fileId = up.fileId;
      rec.mimeType = up.mime || file.getMimeType();
      CacheService.getScriptCache().remove('up_' + req.uploadId);
    } else if (req.fileBase64) {
      const bytes = Utilities.base64Decode(req.fileBase64);
      const lim = uploadLimit_(kind);
      if (bytes.length > lim) throw apiErr_('ファイルが大きすぎます（上限' + Math.round(lim / 1048576) + 'MB）');
      const mime = String(req.mimeType || 'audio/mpeg');
      if (!/^audio\//.test(mime)) throw apiErr_('音声ファイルを選択してください');
      const name = String(req.fileName || (title + '.mp3')).replace(/[\\/:*?"<>|]/g, '_');
      const file = folder_().createFile(Utilities.newBlob(bytes, mime, name));
      rec.fileId = file.getId();
      rec.mimeType = mime;
    } else {
      const fid = driveId_(req.url);
      if (!fid) throw apiErr_('Google Drive の共有リンクからファイルIDを読み取れませんでした');
      let file;
      try { file = DriveApp.getFileById(fid); } catch (e) { throw apiErr_('Drive ファイルにアクセスできません。GAS 所有者が閲覧できる共有設定にしてください'); }
      rec.fileId = fid;
      rec.mimeType = file.getMimeType();
    }
  } else {
    throw apiErr_('登録元の種類が不正です');
  }
}

/** 曲・エピソードの編集（登録者か管理者）。source を送ったときだけ音声を差し替える */
function trackUpdate_(req) {
  const user = auth_(req);
  const d = req.track || {};
  const title = String(d.title || '').trim().slice(0, 80);
  if (!title) throw apiErr_('タイトルを入力してください');
  const pre = readAll_('Tracks').filter(function (r) { return r.id === d.id; })[0];
  if (!pre) throw apiErr_('見つかりません');
  if (pre.ownerId !== user.userId && user.role !== 'admin') throw apiErr_('編集できるのは登録者か管理者だけです');
  // アップロードは時間がかかるので、ロックの外で先に Drive に保存しておく
  let newRec = null;
  if (d.source) {
    newRec = {};
    applySource_(newRec, d, String(d.source), title, user.userId, pre.kind);
  }
  return withLock_(function () {
    const t = readAll_('Tracks').filter(function (r) { return r.id === d.id; })[0];
    if (!t) throw apiErr_('見つかりません');
    if (t.ownerId !== user.userId && user.role !== 'admin') throw apiErr_('編集できるのは登録者か管理者だけです');
    const patch = {
      title: title,
      description: String(d.description || '').trim().slice(0, 500)
    };
    if (t.kind === 'podcast') patch.showName = String(d.showName || '').trim().slice(0, 60);
    else {
      patch.artist = String(d.artist || '').trim().slice(0, 60);
      patch.aiGenerated = d.aiGenerated ? 'true' : 'false';
    }
    if (newRec) {
      // 以前アプリで保存したファイルは、差し替えたらゴミ箱へ
      if (t.source === 'drive' && t.fileId && t.fileId !== newRec.fileId && inAppFolder_(t.fileId)) {
        try { DriveApp.getFileById(t.fileId).setTrashed(true); } catch (e) { /* 既に無い */ }
      }
      ['source', 'url', 'fileId', 'youtubeId', 'mimeType'].forEach(function (k) { patch[k] = newRec[k]; });
    }
    update_('Tracks', t, patch);
    return { track: publicTrack_(t, user), message: '「' + title + '」を更新しました' };
  });
}

function trackDelete_(req) {
  const user = auth_(req);
  return withLock_(function () {
    const t = readAll_('Tracks').filter(function (r) { return r.id === req.id; })[0];
    if (!t) throw apiErr_('見つかりません');
    if (t.ownerId !== user.userId && user.role !== 'admin') throw apiErr_('削除できるのは登録者か管理者だけです');
    if (t.source === 'drive' && t.fileId && inAppFolder_(t.fileId)) {
      try { DriveApp.getFileById(t.fileId).setTrashed(true); } catch (e) { /* 既に無い */ }
    }
    deleteRow_('Tracks', t);
    return { message: '削除しました' };
  });
}

/** この会員がこの音声を聞けるか（分割ダウンロードで何度も呼ばれるので10分キャッシュ） */
function audioAllowed_(user, fileId) {
  if (!fileId) return false;
  const cache = CacheService.getScriptCache();
  const key = 'av_' + user.userId + '_' + fileId;
  if (cache.get(key) === '1') return true;
  const ctx = shareCtx_();
  const ok = readAll_('Tracks').some(function (t) { return t.fileId === fileId && canView_(t, user, ctx); }) ||
             readAll_('RoomMessages').some(function (m) { return m.fileId === fileId; });
  if (ok) cache.put(key, '1', 600);
  return ok;
}

function audioGet_(req) {
  const user = auth_(req);
  const fileId = String(req.fileId || '');
  if (!audioAllowed_(user, fileId)) throw apiErr_('この音声は再生できません');
  const file = DriveApp.getFileById(fileId);
  const size = file.getSize();
  // 大きいファイルは分割して返す（画面が audio_chunk で少しずつ取りに来る）
  if (size > AUDIO_INLINE_MAX) return { chunked: true, size: size, mimeType: file.getMimeType() };
  const blob = file.getBlob();
  return { base64: Utilities.base64Encode(blob.getBytes()), mimeType: blob.getContentType() };
}

/** 音声の一部（offset から length バイト）を返す */
function audioChunk_(req) {
  const user = auth_(req);
  const fileId = String(req.fileId || '');
  if (!audioAllowed_(user, fileId)) throw apiErr_('この音声は再生できません');
  const offset = Math.max(0, Math.floor(Number(req.offset) || 0));
  const length = Math.min(MAX_CHUNK_BYTES, Math.max(1, Math.floor(Number(req.length) || 0)));
  const res = UrlFetchApp.fetch('https://www.googleapis.com/drive/v3/files/' + encodeURIComponent(fileId) + '?alt=media&supportsAllDrives=true', {
    method: 'get',
    headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken(), Range: 'bytes=' + offset + '-' + (offset + length - 1) },
    muteHttpExceptions: true
  });
  const code = res.getResponseCode();
  if (code !== 206 && code !== 200) throw apiErr_('音声の読み込みに失敗しました（' + code + '）' + driveApiHint_(res));
  let bytes = res.getContent();
  if (code === 200 && (offset > 0 || bytes.length > length)) bytes = bytes.slice(offset, offset + length);   // Range 非対応時の保険
  return { base64: Utilities.base64Encode(bytes) };
}

/* ============================================================
 *  大きいファイルの分割アップロード（Drive の再開可能アップロード）
 *   1. upload_begin：Drive にアップロード枠を作り、uploadId を返す
 *   2. upload_chunk：画面から届いた分割（base64）を順に Drive へ送る
 *   3. track_add / track_update に uploadId を渡して登録
 * ============================================================ */
function uploadLimit_(kind) { return kind === 'podcast' ? MAX_PODCAST_UPLOAD_BYTES : MAX_UPLOAD_BYTES; }

function uploadGet_(id) {
  if (!/^u_\w+$/.test(String(id || ''))) return null;
  const v = CacheService.getScriptCache().get('up_' + id);
  return v ? JSON.parse(v) : null;
}
function uploadPut_(id, s) { CacheService.getScriptCache().put('up_' + id, JSON.stringify(s), UPLOAD_SESSION_SEC); }

function driveApiHint_(res) {
  const t = String(res.getContentText() || '');
  if (/has not been used|is disabled|accessNotConfigured/i.test(t)) return '。GAS エディタの「サービス」で Drive API を追加してから、もう一度デプロイしてください';
  return '';
}

function uploadBegin_(req) {
  const user = auth_(req);
  const kind = req.kind === 'podcast' ? 'podcast' : 'song';
  const size = Math.floor(Number(req.size) || 0);
  const limit = uploadLimit_(kind);
  if (size <= 0) throw apiErr_('ファイルが空です');
  if (size > limit) throw apiErr_('ファイルが大きすぎます（上限' + Math.round(limit / 1048576) + 'MB）');
  const mime = String(req.mimeType || 'audio/mpeg');
  if (!/^audio\//.test(mime)) throw apiErr_('音声ファイルを選択してください');
  const name = String(req.fileName || 'audio.mp3').replace(/[\\/:*?"<>|]/g, '_').slice(0, 200);
  const res = UrlFetchApp.fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&supportsAllDrives=true', {
    method: 'post',
    contentType: 'application/json; charset=UTF-8',
    headers: {
      Authorization: 'Bearer ' + ScriptApp.getOAuthToken(),
      'X-Upload-Content-Type': mime,
      'X-Upload-Content-Length': String(size)
    },
    payload: JSON.stringify({ name: name, mimeType: mime, parents: [folder_().getId()] }),
    muteHttpExceptions: true
  });
  const h = res.getHeaders();
  const loc = h.Location || h.location;
  if (res.getResponseCode() !== 200 || !loc) throw apiErr_('アップロードの準備に失敗しました（' + res.getResponseCode() + '）' + driveApiHint_(res));
  const id = 'u_' + randStr_(16);
  uploadPut_(id, { userId: user.userId, loc: loc, size: size, next: 0, fileId: '', mime: mime });
  return { uploadId: id };
}

function uploadChunk_(req) {
  const user = auth_(req);
  const id = String(req.uploadId || '');
  const s = uploadGet_(id);
  if (!s || s.userId !== user.userId) throw apiErr_('アップロードの期限が切れました。もう一度選び直してください', 'UPLOAD');
  if (s.fileId) return { next: s.size, done: true };
  const offset = Math.floor(Number(req.offset) || 0);
  if (offset < s.next) return { next: s.next, done: false };     // もう届いている分（再送）はとばす
  if (offset > s.next) throw apiErr_('アップロードの順番がずれました。もう一度お試しください', 'UPLOAD');
  const bytes = Utilities.base64Decode(String(req.base64 || ''));
  if (!bytes.length || bytes.length > MAX_CHUNK_BYTES) throw apiErr_('分割データが不正です', 'UPLOAD');
  const end = offset + bytes.length - 1;
  if (end >= s.size) throw apiErr_('ファイルの大きさが合いません', 'UPLOAD');
  if (end + 1 < s.size && bytes.length % UPLOAD_CHUNK_UNIT !== 0) throw apiErr_('分割サイズが不正です', 'UPLOAD');
  const res = UrlFetchApp.fetch(s.loc, {
    method: 'put',
    contentType: s.mime,
    headers: { 'Content-Range': 'bytes ' + offset + '-' + end + '/' + s.size },
    payload: bytes,
    muteHttpExceptions: true
  });
  const code = res.getResponseCode();
  if (code === 308) {
    const r = res.getHeaders().Range || res.getHeaders().range || '';
    const m = String(r).match(/-(\d+)$/);
    s.next = m ? Number(m[1]) + 1 : 0;
    uploadPut_(id, s);
    return { next: s.next, done: false };
  }
  if (code === 200 || code === 201) {
    const j = JSON.parse(res.getContentText() || '{}');
    s.fileId = j.id;
    s.next = s.size;
    uploadPut_(id, s);
    return { next: s.size, done: true };
  }
  if (code === 404 || code === 410) throw apiErr_('アップロードの期限が切れました。もう一度選び直してください', 'UPLOAD');
  throw apiErr_('アップロードに失敗しました（' + code + '）' + driveApiHint_(res));
}

function publicTrack_(t, user) {
  const out = {
    id: t.id, kind: t.kind, source: t.source, title: t.title, artist: t.artist, showName: t.showName,
    description: t.description, url: t.url, fileId: t.fileId, youtubeId: t.youtubeId, mimeType: t.mimeType,
    aiGenerated: bool_(t.aiGenerated), ownerId: t.ownerId, ownerName: t.ownerName, createdAt: Number(t.createdAt),
    visibility: vis_(t)
  };
  // 公開相手の内訳は登録者本人にだけ返す
  if (user && t.ownerId === user.userId) {
    out.shareWith = parseJsonArr_(t.shareWith);
    out.shareGroups = parseJsonArr_(t.shareGroups);
  }
  return out;
}

/* ============================================================
 *  パーソナリティ
 * ============================================================ */
function personasAll_() {
  const cache = CacheService.getScriptCache();
  const hit = cache.get('personas_all');
  if (hit) return JSON.parse(hit);
  const custom = readAll_('Personas').map(function (p) {
    return {
      id: p.id, name: p.name, icon: p.icon, color: p.color, gender: p.gender, voice: p.voice, role: p.role,
      description: p.description, style: p.style, prompt: p.prompt, ownerId: p.ownerId, ownerName: p.ownerName,
      createdAt: Number(p.createdAt), builtin: false
    };
  });
  const list = BUILTIN_PERSONAS.map(function (p) { return Object.assign({ builtin: true, ownerId: '', ownerName: '' }, p); }).concat(custom);
  try { cache.put('personas_all', JSON.stringify(list), PERSONA_CACHE_SEC); } catch (e) { /* 大きすぎる場合はキャッシュしない */ }
  return list;
}

function personaGet_(id, fallbackId) {
  const all = personasAll_();
  const find = function (x) { return all.filter(function (p) { return p.id === x; })[0]; };
  return find(id) || find(fallbackId) || all[0];
}

/** 台本・会話用のキャラクター指示 */
function personaInstruction_(p) {
  return 'あなたは「' + p.name + '」という名前のラジオパーソナリティです。' +
    (p.role ? '役割：' + p.role + '。' : '') +
    (p.description ? '特徴：' + p.description + '。' : '') +
    (p.style ? '\n話し方：' + p.style : '') +
    (p.prompt ? '\n' + p.prompt : '');
}

function personasList_(req) {
  auth_(req);
  return { personas: personasAll_(), voices: VOICES };
}

function personaSave_(req) {
  const user = auth_(req);
  const d = req.persona || {};
  const name = String(d.name || '').trim().slice(0, 20);
  if (!name) throw apiErr_('名前を入力してください');
  const voice = String(d.voice || '');
  if (VOICE_NAMES.indexOf(voice) < 0) throw apiErr_('声を選んでください');
  const color = /^#[0-9a-fA-F]{6}$/.test(String(d.color || '')) ? String(d.color) : '#7c6cff';
  const gender = ['male', 'female', 'other'].indexOf(d.gender) >= 0 ? d.gender : 'other';
  const icon = Array.from(String(d.icon || '🎙').trim()).slice(0, 8).join('') || '🎙';
  const rec = {
    name: name, icon: icon, color: color, gender: gender, voice: voice,
    role: String(d.role || '').trim().slice(0, 40),
    description: String(d.description || '').trim().slice(0, 120),
    style: String(d.style || '').trim().slice(0, 300),
    prompt: String(d.prompt || '').trim().slice(0, 1500),
    updatedAt: now_()
  };
  const out = withLock_(function () {
    const rows = readAll_('Personas');
    if (d.id) {
      if (BUILTIN_PERSONAS.some(function (p) { return p.id === d.id; })) throw apiErr_('標準のパーソナリティは編集できません。「複製」して使ってください');
      const row = rows.filter(function (r) { return r.id === d.id; })[0];
      if (!row) throw apiErr_('パーソナリティが見つかりません');
      if (row.ownerId !== user.userId && user.role !== 'admin') throw apiErr_('編集できるのは作成者か管理者だけです');
      update_('Personas', row, rec);
      return Object.assign({}, row, rec);
    }
    const mine = rows.filter(function (r) { return r.ownerId === user.userId; }).length;
    if (mine >= MAX_CUSTOM_PERSONAS) throw apiErr_('パーソナリティは1人' + MAX_CUSTOM_PERSONAS + '件までです');
    const full = Object.assign({ id: 'p_' + randStr_(10), ownerId: user.userId, ownerName: user.nickname, createdAt: now_() }, rec);
    append_('Personas', full);
    return full;
  });
  CacheService.getScriptCache().remove('personas_all');
  return { persona: { id: out.id }, message: '「' + name + '」を保存しました' };
}

function personaDelete_(req) {
  const user = auth_(req);
  withLock_(function () {
    const row = readAll_('Personas').filter(function (r) { return r.id === req.id; })[0];
    if (!row) throw apiErr_('見つかりません');
    if (row.ownerId !== user.userId && user.role !== 'admin') throw apiErr_('削除できるのは作成者か管理者だけです');
    deleteRow_('Personas', row);
  });
  CacheService.getScriptCache().remove('personas_all');
  return { message: '削除しました' };
}

/** 指定パーソナリティ（または声と話し方）で読み上げ。試聴・自分の声の変換に使う */
function ttsSay_(req) {
  auth_(req);
  const text = String(req.text || '').trim().slice(0, 1500);
  if (!text) throw apiErr_('読み上げる文章がありません');
  if (req.voice) {
    if (VOICE_NAMES.indexOf(String(req.voice)) < 0) throw apiErr_('声の指定が正しくありません');
    return { audio: ttsVoice_(String(req.voice), text) };
  }
  return { audio: tts_(personaGet_(req.persona, 'cafe'), text) };
}

/* ============================================================
 *  AI DJ（ラジオ放送中のトーク）
 * ============================================================ */
function djTalk_(req) {
  const user = auth_(req);
  const p = personaGet_(req.persona, 'midnight');
  const c = req.context || {};
  let task;
  if (c.mode === 'between') {
    task = '今、「' + safe_(c.prevTitle) + '」' + (c.prevArtist ? '（' + safe_(c.prevArtist) + '）' : '') + 'が流れ終わりました。' +
           '次は「' + safe_(c.nextTitle) + '」' + (c.nextArtist ? '（' + safe_(c.nextArtist) + '）' : '') + 'をお届けします。' +
           (c.nextAi ? '次の曲はAIが生み出したオリジナル楽曲です。' : '') +
           '前の曲の余韻に触れつつ、次の曲を紹介するつなぎのトークをしてください。';
  } else if (c.mode === 'nowplaying') {
    task = '今「' + safe_(c.nowTitle) + '」が流れています。曲にそっと寄り添う短いコメントをしてください。';
  } else {
    task = '番組のオープニングです。リスナーの「' + safe_(user.nickname) + '」さんへの呼びかけも入れて、番組の始まりを告げてください。';
  }
  const text = generateScript_(p, task);
  const audio = tts_(p, text);
  return { text: text, persona: p.id, audio: audio };
}

function generateScript_(p, task) {
  const body = {
    systemInstruction: { parts: [{ text: personaInstruction_(p) + '\n\n【出力ルール】\n・読み上げる台本の本文だけを出力する\n・120〜200文字程度\n・絵文字、記号、ト書き、括弧書きの演出指示、Markdownは使わない\n・「〜で読み上げてください」「以下は台本です」のような指示文・前置き・話し手の名前の見出しは書かない\n・番組名は「ネオンウェーブ・ラジオ」' }] },
    contents: [{ role: 'user', parts: [{ text: task }] }],
    generationConfig: { temperature: 0.9, maxOutputTokens: 1024 }
  };
  const text = speakerless_(speechText_(cleanText_(textOf_(gemini_(textModel_(), body)))), p.name);
  if (!text) throw apiErr_('AI DJ の台本を生成できませんでした');
  return text;
}

/* ============================================================
 *  台本の掛け合い
 * ============================================================ */
function scriptTts_(req) {
  auth_(req);
  const lines = (req.lines || []).map(function (l) {
    return { speaker: String((l && l.speaker) || '').trim().slice(0, 20), text: String((l && l.text) || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 400) };
  }).filter(function (l) { return l.speaker && l.text; });
  if (!lines.length) throw apiErr_('台本のセリフがありません');
  if (lines.length > 60) throw apiErr_('1ブロックのセリフは60行までです。「---」でブロックを分けてください');
  const total = lines.reduce(function (n, l) { return n + l.text.length; }, 0);
  if (total > 3000) throw apiErr_('1ブロックが長すぎます（3000文字まで）。「---」でブロックを分けてください');
  return { segments: scriptTtsCore_(lines, req.cast || {}), gapMs: 250 };
}

/** 2人ずつの区間に分けて複数話者TTS（区間は並列で生成） */
function scriptTtsCore_(lines, cast) {
  const pmap = {};
  lines.forEach(function (l) { if (!pmap[l.speaker]) pmap[l.speaker] = personaGet_(cast[l.speaker], 'cafe'); });
  const segs = [];
  let cur = [], names = [];
  lines.forEach(function (l) {
    if (names.indexOf(l.speaker) < 0 && names.length === 2) { segs.push({ lines: cur, names: names }); cur = []; names = []; }
    if (names.indexOf(l.speaker) < 0) names.push(l.speaker);
    cur.push(l);
  });
  if (cur.length) segs.push({ lines: cur, names: names });

  const out = [];
  // 1分あたりの上限にかからないよう、まとめて同時に送らず1件ずつ順番に作る
  segs.forEach(function (seg) {
    if (seg.names.length === 1) {
      const p = pmap[seg.names[0]];
      const text = seg.lines.map(function (l) { return l.text; }).join('\n');
      out.push(runTts_(function (m) { return ttsSingleBody_(m, p.voice, text, p.style); }));
      return;
    }
    const sp = seg.names.map(function (n, i) { return { label: 'Speaker' + (i + 1), voice: pmap[n].voice }; });
    // セリフだけを渡す（指示文は入れない）。話し方は speech_metadata.style で別に渡す
    const turns = seg.lines.map(function (l) {
      return { label: sp[seg.names.indexOf(l.speaker)].label, text: l.text, style: pmap[l.speaker].style };
    });
    try {
      out.push(runTts_(function (m) { return ttsMultiBody_(m, turns, sp); }));
    } catch (e) {
      const why = String((e && e.message) || e);
      if (/^QUOTA/.test(e.code || '') || /利用上限/.test(why)) throw e;   // 上限なら作り直しても同じ
      // 複数話者で失敗したときは、1行ずつ単独の声で作り直す
      console.warn('複数話者TTSに失敗したため1行ずつ作り直します: ' + why);
      seg.lines.forEach(function (l) {
        const p = pmap[l.speaker];
        try {
          out.push(runTts_(function (m) { return ttsSingleBody_(m, p.voice, l.text, p.style); }));
        } catch (e2) {
          const why2 = String((e2 && e2.message) || e2);
          throw apiErr_(why2 + '（最初の掛け合い生成の失敗理由: ' + why.slice(0, 160) + '）', e2.code);
        }
      });
    }
  });
  return out;
}

function scriptDraft_(req) {
  auth_(req);
  const cast = req.cast || [];
  const a = personaGet_(cast[0], 'midnight'), b = personaGet_(cast[1], 'sunset');
  const theme = safe_(req.theme) || '季節の話題と、音楽にまつわる思い出';
  const blocks = Math.max(1, Math.min(6, Number(req.blocks) || 3));
  const desc = function (p) {
    return '「' + p.name + '」（' + (p.gender === 'female' ? '女性' : p.gender === 'male' ? '男性' : '') +
      (p.role ? '・' + p.role : '') + (p.description ? '・' + p.description : '') + '）';
  };
  const task = desc(a) + 'と' + desc(b) + 'の2人が、ラジオ番組の曲と曲の間に話す掛け合いの台本を書いてください。\n' +
    'テーマ：' + theme + '\n' +
    'ブロック数：' + blocks + '（1ブロック＝曲間1回分。各ブロック4〜8行で、最初のブロックは番組のオープニング、最後のブロックはエンディング風に）\n' +
    '【形式】各行は「名前：セリフ」。名前は必ず「' + a.name + '」か「' + b.name + '」。ブロックの間は「---」だけの行で区切る。\n' +
    'セリフに絵文字、ト書き、括弧の演出指示、Markdownは入れない。「〜で読み上げてください」のような指示文や、前置き・説明は書かず、台本だけを出力する。';
  const body = {
    systemInstruction: { parts: [{ text: 'あなたは人気ラジオ番組のベテラン放送作家です。2人のキャラクターが生きた、テンポのよい掛け合いを書きます。\n\n' + personaInstruction_(a) + '\n\n' + personaInstruction_(b) }] },
    contents: [{ role: 'user', parts: [{ text: task }] }],
    generationConfig: { temperature: 0.95, maxOutputTokens: 4096 }
  };
  const text = textOf_(gemini_(textModel_(), body)).replace(/```[a-z]*\n?/gi, '').replace(/[*#`]/g, '').trim();
  if (!text) throw apiErr_('台本を作れませんでした。もう一度お試しください');
  return { text: text };
}

/* ============================================================
 *  AI同士の掛け合い（2人のパーソナリティが1セリフずつ交互に話す）
 *   1回の呼び出しで1ブロック分を作る。画面側がブロック数だけ呼び出してつなげる
 *   prev：直前までの会話（「名前：セリフ」の行）。話の流れを引き継ぐために使う
 * ============================================================ */
function scriptDialogue_(req) {
  auth_(req);
  const cast = req.cast || [];
  const a = personaGet_(cast[0], 'midnight'), b = personaGet_(cast[1], 'sunset');
  if (a.id === b.id) throw apiErr_('1人目と2人目は別のパーソナリティを選んでください');
  const theme = safe_(req.theme) || '季節の話題と、音楽にまつわる思い出';
  if (req.plan) return scriptDialoguePlan_(a, b, theme, Number(req.blocks) || 0, Number(req.lines) || 0);
  const total = Math.max(1, Math.min(30, Math.floor(Number(req.blocks) || 3)));
  const idx = Math.max(0, Math.min(total - 1, Math.floor(Number(req.block) || 0)));
  const lines = Math.max(2, Math.min(12, Math.floor(Number(req.lines) || 6)));
  const first = (Number(req.first) || 0) % 2;   // 0：1人目から話す／1：2人目から
  const ppl = [a, b];
  const hist = (Array.isArray(req.prev) ? req.prev : []).slice(-24).map(function (l) {
    return { who: Number(l && l.who) === 1 ? 1 : 0, text: String((l && l.text) || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 300) };
  }).filter(function (l) { return l.text; });

  const stage = total === 1 ? 'この1回で、番組のオープニングから締めくくりまでを話す'
    : idx === 0 ? '番組のオープニング（あいさつをしてテーマを紹介し、最後は1曲目へ自然につなぐ）'
    : idx === total - 1 ? '番組のエンディング（ここまでを振り返り、リスナーにお礼を言って締めくくる）'
    : '曲と曲の間のトーク（' + (idx + 1) + '回目／全' + total + '回。前の話題を少し受けつつ、新しい話題も出して、最後は次の曲へつなぐ）';

  const out = [];
  for (let i = 0; i < lines; i++) {
    const who = (first + i) % 2;
    const me = ppl[who], partner = ppl[1 - who];
    const contents = [];
    hist.forEach(function (h) {
      const role = h.who === who ? 'model' : 'user';
      const t = h.text;
      const last = contents[contents.length - 1];
      if (last && last.role === role) last.parts[0].text += '\n' + t;
      else contents.push({ role: role, parts: [{ text: t }] });
    });
    const left = lines - i;
    const cue = i === 0 ? '（ここから' + (idx === 0 ? '番組が始まります' : '曲が終わって、次のトークです') + '。あなたから話しはじめてください）'
      : left <= 1 ? '（このトークの最後のひとことです。' + (idx === total - 1 ? '番組を締めくくってください' : '次の曲へつないでください') + '）'
      : left === 2 ? '（このトークはあと2セリフで終わります）' : '';
    if (!contents.length || contents[0].role === 'model') contents.unshift({ role: 'user', parts: [{ text: '（収録スタート）' }] });
    if (contents[contents.length - 1].role === 'model') contents.push({ role: 'user', parts: [{ text: cue || '（続けてどうぞ）' }] });
    else if (cue) contents[contents.length - 1].parts[0].text += '\n' + cue;

    const sys = personaInstruction_(me) +
      '\n\n【状況】ラジオ番組の収録中です。あなたは相方の「' + partner.name + '」さん' +
      '（' + [partner.role, partner.description].filter(String).join('・').slice(0, 80) + '）と2人で掛け合いトークをしています。' +
      '今日のテーマは「' + theme + '」。\n【今の場面】' + stage +
      '\n【出力ルール】\n・相方の発言を受けて、あなたらしく自然に返す。共感・ツッコミ・質問を織りまぜて会話を広げる\n' +
      '・同じ言い回しや、すでに出た話をくり返さない\n・読み上げる本文だけ。20〜100文字程度の1セリフ\n' +
      '・絵文字、記号、ト書き、括弧の演出指示、Markdownは使わない\n・話し手の名前の見出しや、指示文は書かない\n・番組名は「ネオンウェーブ・ラジオ」';
    const body = {
      systemInstruction: { parts: [{ text: sys }] },
      contents: contents,
      generationConfig: { temperature: 0.95, maxOutputTokens: 1024 }
    };
    let text = '';
    try {
      text = speakerless_(speakerless_(speechText_(cleanText_(textOf_(gemini_(textModel_(), body)))), me.name), partner.name);
    } catch (e) {
      if (out.length) break;   // 途中まで作れていれば、そこまでを返す
      throw e;
    }
    text = text.replace(/[\r\n]+/g, ' ').replace(/[ 　]{2,}/g, ' ').trim().slice(0, 200);
    if (!text) continue;
    hist.push({ who: who, text: text });
    out.push({ who: who, name: me.name, text: text });
  }
  if (!out.length) throw apiErr_('会話を作れませんでした。もう一度お試しください');
  return { lines: out, names: [a.name, b.name] };
}

/** 「AIにおまかせ」のとき：テーマに合うブロック数と、ブロックごとのセリフ数を決める
 *  blocks / lines が 0 なら AI が決める。決まっている方はそのまま使う */
function scriptDialoguePlan_(a, b, theme, blocks, lines) {
  const fixB = blocks > 0 ? Math.max(1, Math.min(20, Math.floor(blocks))) : 0;
  const fixL = lines > 0 ? Math.max(2, Math.min(12, Math.floor(lines))) : 0;
  const task = '「' + a.name + '」と「' + b.name + '」の2人が、ラジオ番組の曲と曲の間に掛け合いトークをします。\n' +
    'テーマ：' + theme + '\n' +
    'このテーマで聞きごたえのある番組にするための構成を決めてください。\n' +
    (fixB ? '・ブロック数（曲間のトークの回数）は ' + fixB + ' に決まっています。\n' : '・ブロック数（曲間のトークの回数）は 2〜10 から、テーマの広がりに合わせて決める。\n') +
    (fixL ? '・どのブロックもセリフ数は ' + fixL + ' です。\n' : '・ブロックごとのセリフ数（2人合わせて）は 4〜12 から決める。オープニングとエンディングは短め、話題の山場は長めなど、メリハリをつける。\n') +
    '・出力は JSON だけ：{"blocks":ブロック数,"lines":[1ブロック目のセリフ数, 2ブロック目, ...]}';
  const body = {
    contents: [{ role: 'user', parts: [{ text: task }] }],
    generationConfig: { temperature: 0.7, maxOutputTokens: 1024, responseMimeType: 'application/json' }
  };
  let out = {};
  try {
    const raw = textOf_(gemini_(textModel_(), body)).replace(/```[a-z]*\n?/gi, '').trim();
    try { out = JSON.parse(raw); } catch (e) { const m = raw.match(/\{[\s\S]*\}/); out = m ? JSON.parse(m[0]) : {}; }
  } catch (e) { out = {}; }
  const n = fixB || Math.max(2, Math.min(10, Math.floor(Number(out.blocks) || 0) || (Array.isArray(out.lines) ? out.lines.length : 0) || 4));
  const src = Array.isArray(out.lines) ? out.lines : [];
  const ls = [];
  for (let i = 0; i < n; i++) {
    const v = Math.floor(Number(src[i]) || 0);
    ls.push(fixL || (v ? Math.max(4, Math.min(12, v)) : (i === 0 || i === n - 1 ? 4 : 6)));
  }
  return { blocks: n, lines: ls };
}

/* ============================================================
 *  AIで番組表を作る（曲・ポッドキャスト・掛け合いを組み合わせる）
 *   画面から番号付きの一覧を受け取り、Gemini に放送順（番号の並び）を考えてもらう
 *   返すのは「曲3」「ポ1-2」「掛2-1」のような番号の配列。番組表への変換は画面側で行う
 * ============================================================ */
function programAi_(req) {
  auth_(req);
  const c = req.catalog || {};
  const cut = function (v, n) { return String(v == null ? '' : v).replace(/[\r\n]+/g, ' ').trim().slice(0, n); };
  const songs = (Array.isArray(c.songs) ? c.songs : []).slice(0, 500);
  const pods = (Array.isArray(c.pods) ? c.pods : []).slice(0, 500);
  const talks = (Array.isArray(c.talks) ? c.talks : []).slice(0, 300);
  const use = req.use || {};
  const useSong = use.song !== false && songs.length > 0;
  const usePod = use.pod !== false && pods.length > 0;
  const useTalk = use.talk !== false && talks.length > 0;
  if (!useSong && !usePod && !useTalk) throw apiErr_('組み合わせる曲・ポッドキャスト・掛け合いがありません');
  const count = Math.max(3, Math.min(500, Math.floor(Number(req.count) || 20)));
  const theme = safe_(req.theme) || 'おまかせ（聞いていて心地よい流れ）';

  const lines = [];
  if (useSong) {
    lines.push('【曲】');
    songs.forEach(function (x) { lines.push(cut(x.no, 10) + '｜' + cut(x.title, 60) + (x.artist ? '／' + cut(x.artist, 40) : '')); });
  }
  if (usePod) {
    lines.push('【ポッドキャスト（番号はポ番組-話。同じ番組は話の番号順に流すこと）】');
    pods.forEach(function (x) { lines.push(cut(x.no, 10) + '｜' + cut(x.show, 40) + '／' + cut(x.title, 60) + (x.desc ? '／' + cut(x.desc, 60) : '')); });
  }
  if (useTalk) {
    lines.push('【掛け合い（パーソナリティ2人のトーク1回分）】');
    talks.forEach(function (x) { lines.push(cut(x.no, 10) + '｜' + cut(x.title, 40) + '／' + cut(x.cast, 30) + '「' + cut(x.line, 50) + '」'); });
  }
  const task = 'ラジオ番組の放送順（番組表）を作ってください。\n' +
    'テーマ・雰囲気：' + theme + '\n' +
    '項目の数：' + count + ' 件くらい（素材が足りなければ少なくてよい）\n' +
    '使う種類：' + [useSong ? '曲' : '', usePod ? 'ポッドキャスト' : '', useTalk ? '掛け合い' : ''].filter(String).join('・') + '\n' +
    '【決まり】\n' +
    '・下の一覧にある番号だけを使う。番号は一覧の表記のまま（例：曲3、ポ1-2、掛2-1）。\n' +
    '・同じ番号は2回使わない。\n' +
    (useTalk ? '・最初はオープニングになりそうな掛け合い、最後はエンディングになりそうな掛け合いにする。掛け合いを2つ以上続けない。\n' : '') +
    (usePod ? '・ポッドキャストは同じ番組なら話の番号が小さい順に並べる。\n' : '') +
    '・テーマに合う素材を選び、曲調や話題がなめらかにつながる順番にする。\n' +
    '・出力は JSON だけ：{"title":"番組のタイトル（20字以内）","comment":"どんな流れにしたかの説明（80字以内）","items":["掛1-1","曲3","ポ1-2", ...]}\n\n' +
    lines.join('\n');
  const body = {
    systemInstruction: { parts: [{ text: 'あなたはラジオ番組の構成作家です。手元の素材から、テーマに沿って聞きごたえのある番組の流れを組み立てます。' }] },
    contents: [{ role: 'user', parts: [{ text: task }] }],
    generationConfig: { temperature: 0.8, maxOutputTokens: count > 50 ? 32768 : 8192, responseMimeType: 'application/json' }
  };
  const raw = textOf_(gemini_(textModel_(), body)).replace(/```[a-z]*\n?/gi, '').trim();
  let out = {};
  try { out = JSON.parse(raw); } catch (e) {
    const m = raw.match(/\{[\s\S]*\}/);
    try { out = m ? JSON.parse(m[0]) : {}; } catch (e2) { out = {}; }
  }
  let items = Array.isArray(out.items) ? out.items.map(function (x) { return cut(x, 12); }) : [];
  if (!items.length) items = (raw.match(/(?:曲|ポ|掛)\d+(?:-\d+)?/g) || []);   // JSON にならなかったときの保険
  if (!items.length) throw apiErr_('番組表を作れませんでした。テーマを変えてもう一度お試しください');
  return { title: cut(out.title, 30), comment: cut(out.comment, 120), items: items.slice(0, 600) };
}

/* ============================================================
 *  楽曲ライブラリ（自分用のセット。1人20セットまで）
 * ============================================================ */
function parseJsonArr_(v) { try { const a = JSON.parse(String(v || '[]')); return Array.isArray(a) ? a : []; } catch (e) { return []; } }
function parseJsonObj_(v) { try { const o = JSON.parse(String(v || '{}')); return o && typeof o === 'object' && !Array.isArray(o) ? o : {}; } catch (e) { return {}; } }

function librariesList_(req) {
  const user = auth_(req);
  const list = readAll_('Libraries').filter(function (r) { return r.ownerId === user.userId; }).map(function (r) {
    return { id: r.id, name: r.name, trackIds: parseJsonArr_(r.trackIds), createdAt: Number(r.createdAt), updatedAt: Number(r.updatedAt) };
  });
  list.sort(function (a, b) { return a.createdAt - b.createdAt; });
  return { libraries: list, max: MAX_LIBRARIES };
}

function librarySave_(req) {
  const user = auth_(req);
  const d = req.library || {};
  const name = String(d.name || '').trim().slice(0, 30);
  if (!name) throw apiErr_('ライブラリ名を入力してください');
  const ids = (Array.isArray(d.trackIds) ? d.trackIds : []).map(String).filter(function (x, i, a) { return /^t_\w+$/.test(x) && a.indexOf(x) === i; });
  if (ids.length > MAX_LIBRARY_TRACKS) throw apiErr_('1つのライブラリに入れられる曲は' + MAX_LIBRARY_TRACKS + '曲までです');
  const t = now_();
  const out = withLock_(function () {
    const mine = readAll_('Libraries').filter(function (r) { return r.ownerId === user.userId; });
    if (d.id) {
      const row = mine.filter(function (r) { return r.id === d.id; })[0];
      if (!row) throw apiErr_('ライブラリが見つかりません');
      update_('Libraries', row, { name: name, trackIds: JSON.stringify(ids), updatedAt: t });
      return { id: row.id, createdAt: Number(row.createdAt) };
    }
    if (mine.length >= MAX_LIBRARIES) throw apiErr_('ライブラリは' + MAX_LIBRARIES + 'セットまでです');
    const rec = { id: 'l_' + randStr_(10), ownerId: user.userId, name: name, trackIds: JSON.stringify(ids), createdAt: t, updatedAt: t };
    append_('Libraries', rec);
    return { id: rec.id, createdAt: t };
  });
  return { library: { id: out.id, name: name, trackIds: ids, createdAt: out.createdAt, updatedAt: t } };
}

function libraryDelete_(req) {
  const user = auth_(req);
  withLock_(function () {
    const row = readAll_('Libraries').filter(function (r) { return r.id === req.id && r.ownerId === user.userId; })[0];
    if (!row) throw apiErr_('ライブラリが見つかりません');
    deleteRow_('Libraries', row);
  });
  return { message: 'ライブラリを削除しました（曲そのものは消えません）' };
}

/* ============================================================
 *  台本（自分用のセット。1人50セットまで）
 * ============================================================ */
function scriptsList_(req) {
  const user = auth_(req);
  const list = readAll_('Scripts').filter(function (r) { return r.ownerId === user.userId; }).map(function (r) {
    return { id: r.id, title: r.title, text: String(r.text || ''), cast: parseJsonObj_(r.cast), createdAt: Number(r.createdAt), updatedAt: Number(r.updatedAt) };
  });
  list.sort(function (a, b) { return a.createdAt - b.createdAt; });
  return { scripts: list, max: MAX_SCRIPTS };
}

function scriptSave_(req) {
  const user = auth_(req);
  const d = req.script || {};
  const title = String(d.title || '').trim().slice(0, 40) || '無題の台本';
  const text = String(d.text || '');
  if (text.length > MAX_SCRIPT_CHARS) throw apiErr_('台本が長すぎます（1セット' + MAX_SCRIPT_CHARS + '文字まで）');
  const cast = {};
  const src = d.cast && typeof d.cast === 'object' ? d.cast : {};
  Object.keys(src).slice(0, 40).forEach(function (k) { cast[String(k).slice(0, 20)] = String(src[k] || '').slice(0, 40); });
  const t = now_();
  const out = withLock_(function () {
    const mine = readAll_('Scripts').filter(function (r) { return r.ownerId === user.userId; });
    const patch = { title: title, text: text, cast: JSON.stringify(cast), updatedAt: t };
    if (d.id) {
      const row = mine.filter(function (r) { return r.id === d.id; })[0];
      if (!row) throw apiErr_('台本が見つかりません');
      update_('Scripts', row, patch);
      return { id: row.id, createdAt: Number(row.createdAt) };
    }
    if (mine.length >= MAX_SCRIPTS) throw apiErr_('台本は' + MAX_SCRIPTS + 'セットまでです');
    const rec = Object.assign({ id: 's_' + randStr_(10), ownerId: user.userId, createdAt: t }, patch);
    append_('Scripts', rec);
    return { id: rec.id, createdAt: t };
  });
  return { script: { id: out.id, title: title, text: text, cast: cast, createdAt: out.createdAt, updatedAt: t } };
}

function scriptDelete_(req) {
  const user = auth_(req);
  withLock_(function () {
    const row = readAll_('Scripts').filter(function (r) { return r.id === req.id && r.ownerId === user.userId; })[0];
    if (!row) throw apiErr_('台本が見つかりません');
    deleteRow_('Scripts', row);
  });
  return { message: '台本を削除しました' };
}

/* ============================================================
 *  番組表（曲と掛け合いの放送順。1人1つ）
 * ============================================================ */
function programGet_(req) {
  const user = auth_(req);
  const row = readAll_('Programs').filter(function (r) { return r.ownerId === user.userId; })[0];
  return { items: row ? parseJsonArr_(row.items) : [] };
}

function programSave_(req) {
  const user = auth_(req);
  const items = (Array.isArray(req.items) ? req.items : []).slice(0, 500).map(function (it) {
    if (it && it.t === 's' && /^t_\w+$/.test(String(it.id))) return { t: 's', id: String(it.id) };
    if (it && it.t === 'k' && /^s_\w+$/.test(String(it.sid))) return { t: 'k', sid: String(it.sid), b: Math.max(-1, Math.floor(Number(it.b) || 0)) };
    return null;
  }).filter(Boolean);
  withLock_(function () {
    const row = readAll_('Programs').filter(function (r) { return r.ownerId === user.userId; })[0];
    if (row) update_('Programs', row, { items: JSON.stringify(items), updatedAt: now_() });
    else append_('Programs', { ownerId: user.userId, items: JSON.stringify(items), updatedAt: now_() });
  });
  return { count: items.length };
}

/* ============================================================
 *  AIとの対話（自分の声を文字起こし → 指定の声に変換 → AIが返事）
 * ============================================================ */
function voiceTranscribe_(req) {
  auth_(req);
  const b64 = String(req.base64 || '');
  if (!b64) throw apiErr_('音声データが空です');
  if (b64.length * 0.75 > MAX_STT_BYTES) throw apiErr_('音声が長すぎます');
  const mime = /^audio\/[\w.+-]+$/.test(String(req.mimeType || '')) ? String(req.mimeType) : 'audio/wav';
  const body = {
    contents: [{
      role: 'user', parts: [
        { inlineData: { mimeType: mime, data: b64 } },
        { text: 'この音声を日本語で正確に文字起こししてください。途中で言葉と言葉の間に長い沈黙（間）があっても、そこで終わりにせず、音声の最後まですべて書き起こしてください。間をはさんで続く話は、1つの発言として自然につなげてください。話し言葉の雰囲気は残しつつ、「えー」「あのー」などのつなぎ言葉は省き、句読点を補ってください。文字起こしした本文だけを出力し、説明や引用符は付けないでください。人の声が入っていない場合は何も出力しないでください。' }
      ]
    }],
    generationConfig: { temperature: 0, maxOutputTokens: 2048 }
  };
  let text = textOf_(gemini_(textModel_(), body)).replace(/^[「『"]+|[」』"]+$/g, '').trim();
  if (/^[（(]?(無音|音声なし|発話なし|なし)[）)]?。?$/.test(text)) text = '';
  return { text: text.slice(0, 1500) };
}

function talkReply_(req) {
  const user = auth_(req);
  const p = personaGet_(req.persona, 'cafe');
  const partner = safe_(req.partnerName) || user.nickname;
  const theme = safe_(req.theme);
  const contents = [];
  (req.history || []).slice(-16).forEach(function (h) {
    const role = h && h.role === 'ai' ? 'model' : 'user';
    const t = String((h && h.text) || '').trim().slice(0, 600);
    if (!t) return;
    const last = contents[contents.length - 1];
    if (last && last.role === role) last.parts[0].text += '\n' + t;
    else contents.push({ role: role, parts: [{ text: t }] });
  });
  if (!contents.length) contents.push({ role: 'user', parts: [{ text: '（番組が始まりました。あなたから最初のひとことで、' + partner + 'さんに話しかけてください）' }] });
  if (contents[0].role === 'model') contents.unshift({ role: 'user', parts: [{ text: '（番組スタート）' }] });
  if (contents[contents.length - 1].role === 'model') contents.push({ role: 'user', parts: [{ text: '（続けてどうぞ）' }] });

  const sys = personaInstruction_(p) +
    '\n\n【状況】ラジオ番組の収録中です。あなたは相方の「' + partner + '」さんと2人で掛け合いトークをしています。' +
    (theme ? '今日のテーマは「' + theme + '」。' : '') +
    '\n【出力ルール】\n・相方の発言を受けて自然に返す。共感やツッコミを入れ、ときどき質問を返して会話を広げる\n・読み上げる本文だけ。40〜140文字程度\n・絵文字、記号、ト書き、括弧の演出指示、Markdownは使わない\n・「〜で読み上げてください」などの指示文や、話し手の名前の見出しは書かない\n・番組名は「ネオンウェーブ・ラジオ」';
  const body = {
    systemInstruction: { parts: [{ text: sys }] },
    contents: contents,
    generationConfig: { temperature: 0.9, maxOutputTokens: 1024 }
  };
  const text = speakerless_(speechText_(cleanText_(textOf_(gemini_(textModel_(), body)))), p.name);
  if (!text) throw apiErr_('返事を作れませんでした。もう一度話しかけてください');
  return { text: text, persona: p.id, audio: tts_(p, text) };
}

/* ============================================================
 *  Gemini 共通
 * ============================================================ */
/** 「自動」のときに使うモデル（スクリプトプロパティ → 汎用の最新） */
function defaultTextModel_() {
  const p = String(prop_('GEMINI_TEXT_MODEL') || '').trim().toLowerCase();
  return GEMINI_MODEL_PATTERN.test(p) ? p : FALLBACK_TEXT_MODELS[0];
}
/** 文章生成に使うモデル（画面で選んだもの → 自動） */
function textModel_() { return REQ_TEXT_MODEL || defaultTextModel_(); }
function ttsModel_() { return prop_('GEMINI_TTS_MODEL') || 'gemini-3.8-flash-tts'; }

function textOf_(res) {
  const parts = (((res.candidates || [])[0] || {}).content || {}).parts || [];
  return parts.filter(function (x) { return !x.thought; }).map(function (x) { return x.text || ''; }).join('').trim();
}

function cleanText_(t) { return String(t || '').replace(/[*#`]/g, '').trim(); }

/** 先頭の「名前：」を外す */
function speakerless_(t, name) {
  let s = String(t || '');
  if (name) s = s.replace(new RegExp('^\\s*[【\\[]?' + String(name).replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '[】\\]]?\\s*[：:]\\s*'), '');
  return s.replace(/^\s*(DJ|AI DJ|パーソナリティ)\s*[：:]\s*/i, '').trim();
}

/* ---------- TTS ----------
 * Gemini 3.8 TTS（新形式）：本文は parts[].text にそのまま（読み上げ原稿として扱われる）、
 *   話し方は parts[].speechMetadata.style、掛け合いは1セリフ＝1パートで speechMetadata.speaker を必ず指定。
 * 旧モデル（2.5 / 3.1 preview など）：掛け合いは「Speaker1: 〜」の台本を1つのテキストで渡す。
 * 形式違いの 400 が返ったら自動で形式を切り替えて覚えておく（6時間）。
 */
function ttsModels_() {
  const list = [ttsModel_()].concat(String(prop_('GEMINI_TTS_FALLBACK_MODELS') || '').split(','));
  return list.map(function (x) { return String(x).trim(); })
    .filter(function (x, i, a) { return x && a.indexOf(x) === i; });
}

function usesSpeechMetadata_(model) {
  const c = CacheService.getScriptCache().get('ttsfmt_' + model);
  if (c) return c === 'meta';
  return !/gemini-2\.|tts-preview/i.test(model);
}

function setTtsFormat_(model, meta) {
  CacheService.getScriptCache().put('ttsfmt_' + model, meta ? 'meta' : 'legacy', 6 * 60 * 60);
}

const useStyle_ = function () { return String(prop_('TTS_USE_STYLE') || '').toLowerCase() !== 'false'; };

/* ---------- 読み上げ前の整形 ----------
 * 「明るい声で読み上げてください」「以下の文章を朗読して」などの指示文や、
 * （やさしく）【ナレーション】などの演出書きが声になってしまわないように取り除く。
 */
const SPEAK_VERB_RE = /(読み上げ|読みあげ|読んで|朗読|音読|ナレーション|ナレート|発声|話し|はなし|喋っ|しゃべっ|言っ|語っ|演じ)(て|して)?(ください|下さい|くださいね|ほしい|欲しい|ね|ちょうだい|なさい|ましょう|てください)/;
const SPEAK_HOW_RE = /(として|ように|ような|風に|ふうに|調で|調に|口調|トーン|声で|声色|声のトーン|テンション|感情を込め|気持ちを込め|ゆっくり|はっきり|明るく|やさしく|優しく|落ち着い|元気よく|しっとり|以下|次の|この文|この台本|このセリフ)/;

function speechText_(t) {
  const orig = String(t || '').trim();
  let s = orig;
  // 括弧書きの演出指示（読み上げ・口調・トーンなど）を消す
  s = s.replace(/[（(【\[［〔＜<][^）)】\]］〕＞>\n]{0,80}?(読み上げ|読みあげ|朗読|音読|ナレーション|口調|トーン|声で|調子|ト書き|演出|間を|BGM|SE|効果音|笑い|ため息|ささやき|囁き)[^）)】\]］〕＞>\n]{0,80}?[）)】\]］〕＞>]/g, '');
  // 行頭の短い括弧書き（例：（やさしく）（笑））はト書きとみなして消す
  s = s.replace(/(^|\n)\s*[（(【\[［〔][^）)】\]］〕。\n]{1,15}[）)】\]］〕]\s*/g, '$1');
  // 行頭の「ナレーション：」「明るい声で読み上げて：」などの見出しを消す
  s = s.replace(/(^|\n)\s*(ナレーション|ナレーター|語り|読み上げ|朗読|Narration|Narrator)\s*[：:]\s*/gi, '$1');
  s = s.replace(/(^|\n)[^。！？!?\n：:]{1,40}(で|に|として|ように)(読み上げ|読みあげ|読んで|朗読|話して|語って)[^。！？!?\n：:]{0,20}[：:]\s*/g, '$1');
  // 指示だけの文を丸ごと消す（例：「落ち着いたトーンで読み上げてください。」「以下の文章を朗読して」）
  const parts = s.match(/[^。！？!?\n]+[。！？!?]*\n?|\n/g) || [s];
  s = parts.filter(function (p) {
    const x = p.trim();
    if (!x) return true;
    if (/^(以下|次)の(文章|文|台本|テキスト|内容|セリフ|原稿)/.test(x)) return false;
    if (/^(それでは|では)?、?(読み上げ|朗読)(ます|を始めます|します)[。！!]?$/.test(x)) return false;
    return !(SPEAK_VERB_RE.test(x) && SPEAK_HOW_RE.test(x));
  }).join('');
  s = s.replace(/^[\s、。]+/, '').replace(/\n{2,}/g, '\n').trim();
  return s || orig;
}

/** 話し方（style）から「〜で読み上げてください」などの命令形を外して、様子だけにする */
function styleText_(style) {
  return String(style || '')
    .replace(/[「」『』"]/g, '')
    .replace(/を?(読み上げ|読みあげ|読んで|朗読|音読|ナレーション|話|はな|喋|しゃべ|言|語)(っ|し)?て(ください|下さい|ほしい|欲しい|ね)?[。]?/g, '')
    .replace(/(してください|ください|下さい)[。]?/g, '')
    .replace(/[。、\s]+$/, '')
    .trim().slice(0, 200);
}

function ttsSingleBody_(model, voice, text, style) {
  const part = { text: speechText_(text) };
  const st = styleText_(style);
  if (usesSpeechMetadata_(model) && st && useStyle_()) part.speechMetadata = { style: st };
  return {
    contents: [{ parts: [part] }],
    generationConfig: {
      responseModalities: ['AUDIO'],
      speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } }
    }
  };
}

/** turns: [{ label, text, style }]、speakers: [{ label, voice }]（2人まで） */
function ttsMultiBody_(model, turns, speakers) {
  let parts;
  if (usesSpeechMetadata_(model)) {
    const withStyle = useStyle_();
    parts = turns.map(function (t) {
      const meta = { speaker: t.label };
      const st = styleText_(t.style);
      if (withStyle && st) meta.style = st;
      return { text: speechText_(t.text), speechMetadata: meta };
    });
  } else {
    parts = [{ text: turns.map(function (t) { return t.label + ': ' + speechText_(t.text); }).join('\n') }];
  }
  return {
    contents: [{ parts: parts }],
    generationConfig: {
      responseModalities: ['AUDIO'],
      speechConfig: {
        multiSpeakerVoiceConfig: {
          speakerVoiceConfigs: speakers.map(function (s) {
            return { speaker: s.label, voiceConfig: { prebuiltVoiceConfig: { voiceName: s.voice } } };
          })
        }
      }
    }
  };
}

/**
 * TTS を実行して音声を返す。build(model) で本文を作る。
 * ・形式違いの 400 → 形式を切り替えて同じモデルでもう1回
 * ・1日の上限 → 予備モデル（GEMINI_TTS_FALLBACK_MODELS）へ
 */
function runTts_(build) {
  const cache = CacheService.getScriptCache();
  const all = ttsModels_();
  // 1日の上限に達したモデルは1時間ほど後回しにする（ムダな送信を減らす）
  const fresh = all.filter(function (m) { return !cache.get('ttsday_' + m); });
  const models = fresh.length ? fresh : all;
  let lastErr = null;
  for (let i = 0; i < models.length; i++) {
    const m = models[i];
    let err = null;
    try { return audioOf_(callGemini_(m, build(m))); } catch (e) { err = e; }
    if (err.code === 'TTS_FORMAT') {
      const was = usesSpeechMetadata_(m);
      setTtsFormat_(m, !was);
      console.warn(m + '：TTSの形式を' + (was ? '旧形式' : '新形式') + 'に切り替えて再試行します');
      try { return audioOf_(callGemini_(m, build(m))); } catch (e) { err = e; if (e.code === 'TTS_FORMAT') setTtsFormat_(m, was); }
    }
    if (err.code === 'QUOTA_DAY') cache.put('ttsday_' + m, '1', 60 * 60);
    if (err.code === 'QUOTA_DAY' && i < models.length - 1) {
      console.warn(m + ' は1日の上限に達したため ' + models[i + 1] + ' に切り替えます');
      lastErr = err;
      continue;
    }
    throw err;
  }
  throw lastErr || apiErr_('音声を作れませんでした');
}

function tts_(p, text) {
  return ttsVoice_(p.voice, text, p.style);
}

function ttsVoice_(voice, text, style) {
  return runTts_(function (m) { return ttsSingleBody_(m, voice, text, style); });
}

function audioOf_(res) {
  const parts = (((res.candidates || [])[0] || {}).content || {}).parts || [];
  const inline = parts.filter(function (x) { return x.inlineData && x.inlineData.data; })[0];
  if (!inline) throw apiErr_('音声データを取得できませんでした');
  const mime = inline.inlineData.mimeType || 'audio/L16;rate=24000';
  const m = mime.match(/rate=(\d+)/);
  return { base64: inline.inlineData.data, mimeType: mime, sampleRate: m ? Number(m[1]) : 24000 };
}

function geminiRequest_(model, body) {
  const key = prop_('GEMINI_API_KEY');
  if (!key) throw apiErr_('GEMINI_API_KEY が未設定です');
  return {
    url: 'https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(model) + ':generateContent',
    method: 'post', contentType: 'application/json', headers: { 'x-goog-api-key': key },
    payload: JSON.stringify(body), muteHttpExceptions: true
  };
}

/** Gemini のエラー本文から、理由・上限の種類・待ち時間を取り出す */
function geminiErrInfo_(txt) {
  const info = { status: '', message: String(txt || '').slice(0, 300), quotaIds: [], retrySec: 0 };
  try {
    const e = (JSON.parse(txt) || {}).error || {};
    info.status = e.status || '';
    info.message = String(e.message || info.message).slice(0, 300);
    (e.details || []).forEach(function (d) {
      const type = String(d['@type'] || '');
      if (/RetryInfo/.test(type) && d.retryDelay) info.retrySec = Math.ceil(parseFloat(String(d.retryDelay)) || 0);
      if (/QuotaFailure/.test(type)) {
        (d.violations || []).forEach(function (v) { if (v.quotaId) info.quotaIds.push(String(v.quotaId)); });
      }
    });
  } catch (err) { /* JSON でない応答 */ }
  if (!info.retrySec) {
    const m = info.message.match(/retry in ([\d.]+)\s*s/i);
    if (m) info.retrySec = Math.ceil(parseFloat(m[1]));
  }
  return info;
}

/** 1日あたりの上限か（1分あたりなら false） */
function isDailyQuota_(info) {
  if (info.quotaIds.some(function (q) { return /PerDay/i.test(q); })) return true;
  if (info.quotaIds.some(function (q) { return /PerMinute/i.test(q); })) return false;
  return /per day|daily/i.test(info.message);
}

function quotaMessage_(info) {
  if (isDailyQuota_(info)) {
    return 'Gemini API の「1日あたり」の利用上限に達しました。上限は太平洋時間の0時（日本時間の16〜17時ごろ）にリセットされます。' +
      'すぐ使いたい場合は、Google AI Studio で課金（有料枠）を有効にするか、スクリプトプロパティ GEMINI_TTS_FALLBACK_MODELS に予備のTTSモデル（例: gemini-3.8-flash-lite-tts）を設定してください（上限はモデルごとです）';
  }
  return 'Gemini API の「1分あたり」の利用上限に達しました。' + (info.retrySec ? '約' + info.retrySec + '秒' : '1分ほど') + '待ってから再度お試しください';
}

function parseGemini_(res) {
  const code = res.getResponseCode();
  const txt = res.getContentText();
  if (code !== 200) {
    const info = geminiErrInfo_(txt);
    console.warn('Gemini API HTTP ' + code + ' ' + info.status + ' ' + info.message + (info.quotaIds.length ? ' [' + info.quotaIds.join(', ') + ']' : ''));
    if (code === 429) throw apiErr_(quotaMessage_(info), isDailyQuota_(info) ? 'QUOTA_DAY' : 'QUOTA_MIN');
    const fmtErr = code === 400 && /speech_?metadata|Unknown name|multi-?speaker/i.test(info.message);
    const notFound = code === 404 || (code === 400 && /not found|is not supported|NOT_FOUND|unknown model|invalid model/i.test(info.message) && !fmtErr);
    const overload = code === 500 || code === 503 || code === 504;
    throw apiErr_('Gemini API エラー(' + code + '): ' + info.message.slice(0, 200),
      fmtErr ? 'TTS_FORMAT' : notFound ? 'MODEL_NOT_FOUND' : overload ? 'OVERLOAD' : '');
  }
  return JSON.parse(txt);
}

/**
 * Gemini を呼ぶ（429・5xx のときは自動で待って再試行）
 * 待ち時間は API が返す retryDelay に従い、なければ 4秒→8秒→16秒。
 * 1日の上限・待ち時間が長すぎる・実行時間が残り少ないときは再試行しない。
 */
function callGemini_(model, body) {
  const req = geminiRequest_(model, body);
  const url = req.url;
  delete req.url;
  let res;
  for (let attempt = 0; ; attempt++) {
    res = UrlFetchApp.fetch(url, req);
    const code = res.getResponseCode();
    const retryable = code === 429 || code === 500 || code === 503 || code === 504;
    if (code === 200 || !retryable || attempt >= GEMINI_MAX_RETRY) break;
    const info = geminiErrInfo_(res.getContentText());
    if (code === 429 && isDailyQuota_(info)) break;
    const waitSec = Math.max(info.retrySec || 0, 4 * Math.pow(2, attempt)) + Math.random();
    if (waitSec > GEMINI_MAX_WAIT_SEC) break;
    if (Date.now() - EXEC_START_MS + waitSec * 1000 > GEMINI_TIME_BUDGET_MS) break;
    console.warn('Gemini API HTTP ' + code + '。' + Math.round(waitSec) + '秒待って再試行します（' + (attempt + 1) + '/' + GEMINI_MAX_RETRY + '）');
    Utilities.sleep(Math.round(waitSec * 1000));
  }
  return parseGemini_(res);
}

/**
 * 文章生成用：指定モデルで呼び、使えない（該当なし・混雑・1日の上限）ときは
 * FALLBACK_TEXT_MODELS へ順に切り替える。実際に使ったモデルは USED_TEXT_MODEL に記録。
 */
function gemini_(model, body) {
  const first = model || textModel_();
  const list = [first].concat(FALLBACK_TEXT_MODELS.filter(function (m) { return m !== first; }));
  const cache = CacheService.getScriptCache();
  let lastErr = null;
  for (let i = 0; i < list.length; i++) {
    const m = list[i];
    if (i > 0 && cache.get('txtng_' + m)) continue;               // 直近で使えなかったモデルは飛ばす
    if (i > 0 && Date.now() - EXEC_START_MS > GEMINI_TIME_BUDGET_MS) break;
    try {
      const res = callGemini_(m, body);
      USED_TEXT_MODEL = m;
      TEXT_MODEL_FALLBACK = i > 0;
      return res;
    } catch (e) {
      lastErr = e;
      const switchable = e.code === 'MODEL_NOT_FOUND' || e.code === 'OVERLOAD' || e.code === 'QUOTA_DAY';
      if (!switchable || i === list.length - 1) throw e;
      if (e.code === 'MODEL_NOT_FOUND') cache.put('txtng_' + m, '1', 6 * 60 * 60);
      if (e.code === 'QUOTA_DAY') cache.put('txtng_' + m, '1', 60 * 60);
      console.warn('Geminiモデル「' + m + '」が使えないため（' + e.code + '）次の候補に切り替えます');
    }
  }
  throw lastErr || apiErr_('文章を作れませんでした');
}

/** PCM(16bit/mono) を WAV に包んで Blob 化 */
function pcmToWavBlob_(pcmBytes, sampleRate, name) {
  const h = [];
  const str = function (s) { for (let i = 0; i < s.length; i++) h.push(s.charCodeAt(i)); };
  const u32 = function (v) { h.push(v & 255, (v >> 8) & 255, (v >> 16) & 255, (v >>> 24) & 255); };
  const u16 = function (v) { h.push(v & 255, (v >> 8) & 255); };
  const len = pcmBytes.length;
  str('RIFF'); u32(36 + len); str('WAVE');
  str('fmt '); u32(16); u16(1); u16(1); u32(sampleRate); u32(sampleRate * 2); u16(2); u16(16);
  str('data'); u32(len);
  const header = h.map(function (b) { return b > 127 ? b - 256 : b; });
  return Utilities.newBlob(header.concat(pcmBytes), 'audio/wav', name);
}

/* ============================================================
 *  ライブルーム
 * ============================================================ */
function roomsList_(req) {
  auth_(req);
  const t = now_();
  const members = readAll_('RoomMembers');
  const rooms = readAll_('Rooms').filter(function (r) { return r.status === 'open'; });
  const out = [];
  rooms.forEach(function (r) {
    const act = members.filter(function (m) { return m.roomId === r.id && t - Number(m.lastSeen) < ACTIVE_WINDOW_MS; });
    if (act.length === 0 && t - Number(r.updatedAt) > ROOM_IDLE_CLOSE_MS) {
      withLock_(function () { update_('Rooms', r, { status: 'closed' }); });
      return;
    }
    out.push({
      id: r.id, title: r.title, topic: r.topic, persona: r.persona, hostId: r.hostId, hostName: r.hostName,
      createdAt: Number(r.createdAt), activeCount: act.length,
      speakers: act.filter(function (m) { return m.role !== 'listener'; }).map(function (m) { return m.nickname; })
    });
  });
  out.sort(function (a, b) { return b.activeCount - a.activeCount || b.createdAt - a.createdAt; });
  return { rooms: out };
}

function roomCreate_(req) {
  const user = auth_(req);
  const title = String(req.title || '').trim().slice(0, 40);
  if (!title) throw apiErr_('ルーム名を入力してください');
  const persona = personaGet_(req.persona, 'cafe').id;
  const t = now_();
  const room = { id: 'r_' + randStr_(10), title: title, topic: String(req.topic || '').trim().slice(0, 120), persona: persona,
                 hostId: user.userId, hostName: user.nickname, status: 'open', createdAt: t, updatedAt: t };
  withLock_(function () {
    append_('Rooms', room);
    append_('RoomMembers', { roomId: room.id, userId: user.userId, nickname: user.nickname, role: 'host', hand: 'false', lastSeen: t });
    addMsg_(room.id, user, 'system', user.nickname + ' さんがルームを開きました');
  });
  return { room: { id: room.id } };
}

function roomJoin_(req) {
  const user = auth_(req);
  return withLock_(function () {
    const room = getOpenRoom_(req.roomId);
    const t = now_();
    const mem = readAll_('RoomMembers').filter(function (m) { return m.roomId === room.id && m.userId === user.userId; })[0];
    if (mem) {
      update_('RoomMembers', mem, { lastSeen: t, nickname: user.nickname });
    } else {
      const role = room.hostId === user.userId ? 'host' : 'listener';
      append_('RoomMembers', { roomId: room.id, userId: user.userId, nickname: user.nickname, role: role, hand: 'false', lastSeen: t });
      addMsg_(room.id, user, 'system', user.nickname + ' さんが参加しました');
    }
    update_('Rooms', room, { updatedAt: t });
    return {};
  });
}

function roomLeave_(req) {
  const user = auth_(req);
  return withLock_(function () {
    const rows = readAll_('RoomMembers').filter(function (m) { return m.roomId === req.roomId && m.userId === user.userId; });
    if (rows.length) {
      rows.reverse().forEach(function (r) { deleteRow_('RoomMembers', r); });
      addMsg_(req.roomId, user, 'system', user.nickname + ' さんが退出しました');
    }
    return {};
  });
}

function roomState_(req) {
  const user = auth_(req);
  const room = readAll_('Rooms').filter(function (r) { return r.id === req.roomId; })[0];
  if (!room) throw apiErr_('ルームが見つかりません');
  const t = now_();
  const allMem = readAll_('RoomMembers').filter(function (m) { return m.roomId === room.id; });
  const me = allMem.filter(function (m) { return m.userId === user.userId; })[0];
  if (me && t - Number(me.lastSeen) > TOUCH_INTERVAL_MS) {
    withLock_(function () {
      const freshMe = readAll_('RoomMembers').filter(function (m) { return m.roomId === room.id && m.userId === user.userId; })[0];
      if (freshMe) update_('RoomMembers', freshMe, { lastSeen: t });
      const freshRoom = readAll_('Rooms').filter(function (r) { return r.id === room.id; })[0];
      if (freshRoom) update_('Rooms', freshRoom, { updatedAt: t });
    });
  }
  const since = Number(req.since || 0);
  let msgs = readAll_('RoomMessages').filter(function (m) { return m.roomId === room.id && Number(m.createdAt) >= since; });
  msgs = msgs.slice(-100).map(function (m) {
    return { id: m.id, userId: m.userId, nickname: m.nickname, type: m.type, text: m.text, fileId: m.fileId,
             mimeType: m.mimeType, persona: m.persona, createdAt: Number(m.createdAt) };
  });
  return {
    room: { id: room.id, title: room.title, topic: room.topic, persona: room.persona, hostId: room.hostId, hostName: room.hostName, status: room.status },
    members: allMem.filter(function (m) { return t - Number(m.lastSeen) < ACTIVE_WINDOW_MS || m.userId === user.userId; })
                   .map(function (m) { return { userId: m.userId, nickname: m.nickname, role: m.role, hand: bool_(m.hand) }; }),
    me: me ? { role: me.role, hand: bool_(me.hand) } : null,
    messages: msgs,
    serverTime: t
  };
}

function roomHand_(req) {
  const user = auth_(req);
  return withLock_(function () {
    const me = member_(req.roomId, user.userId);
    if (me.role !== 'listener') throw apiErr_('挙手はリスナーのみです');
    update_('RoomMembers', me, { hand: req.raise ? 'true' : 'false', lastSeen: now_() });
    if (req.raise) addMsg_(req.roomId, user, 'system', user.nickname + ' さんが手を挙げました ✋');
    return {};
  });
}

function roomInvite_(req) {
  const user = auth_(req);
  return withLock_(function () {
    const room = getOpenRoom_(req.roomId);
    if (room.hostId !== user.userId && user.role !== 'admin') throw apiErr_('招待できるのはホストだけです');
    const target = member_(req.roomId, req.targetUserId);
    update_('RoomMembers', target, { role: 'speaker', hand: 'false' });
    addMsg_(req.roomId, user, 'system', target.nickname + ' さんがステージに上がりました 🎤');
    return {};
  });
}

function roomRole_(req) {
  const user = auth_(req);
  const role = req.role === 'speaker' ? 'speaker' : 'listener';
  return withLock_(function () {
    const room = getOpenRoom_(req.roomId);
    const isHost = room.hostId === user.userId || user.role === 'admin';
    const self = req.targetUserId === user.userId;
    if (!isHost && !(self && role === 'listener')) throw apiErr_('この操作はできません');
    const target = member_(req.roomId, req.targetUserId);
    if (target.role === 'host') throw apiErr_('ホストの役割は変更できません');
    update_('RoomMembers', target, { role: role, hand: 'false' });
    addMsg_(req.roomId, user, 'system', target.nickname + (role === 'speaker' ? ' さんがステージに上がりました 🎤' : ' さんがリスナー席に戻りました'));
    return {};
  });
}

function roomPostText_(req) {
  const user = auth_(req);
  const text = String(req.text || '').trim().slice(0, 200);
  if (!text) throw apiErr_('メッセージを入力してください');
  return withLock_(function () {
    getOpenRoom_(req.roomId);
    member_(req.roomId, user.userId);
    return { message: addMsg_(req.roomId, user, 'text', text) };
  });
}

function roomPostVoice_(req) {
  const user = auth_(req);
  const room = getOpenRoom_(req.roomId);
  const me = member_(req.roomId, user.userId);
  if (me.role === 'listener') throw apiErr_('音声を投稿できるのはステージ上のメンバーだけです');
  const bytes = Utilities.base64Decode(String(req.base64 || ''));
  if (!bytes.length) throw apiErr_('音声データが空です');
  if (bytes.length > MAX_VOICE_BYTES) throw apiErr_('音声が長すぎます');
  const mime = String(req.mimeType || 'audio/webm').split(';')[0];
  const ext = mime.indexOf('mp4') >= 0 ? 'm4a' : (mime.indexOf('ogg') >= 0 ? 'ogg' : 'webm');
  const file = folder_().createFile(Utilities.newBlob(bytes, mime, 'voice_' + room.id + '_' + now_() + '.' + ext));
  return withLock_(function () {
    return { message: addMsg_(req.roomId, user, 'voice', '', file.getId(), mime) };
  });
}

function roomAi_(req) {
  const user = auth_(req);
  const room = getOpenRoom_(req.roomId);
  const me = member_(req.roomId, user.userId);
  if (me.role === 'listener') throw apiErr_('AI DJ を呼べるのはステージ上のメンバーだけです');
  const p = personaGet_(req.persona, room.persona || 'cafe');
  const recent = readAll_('RoomMessages')
    .filter(function (m) { return m.roomId === room.id && (m.type === 'text' || m.type === 'ai'); })
    .slice(-10)
    .map(function (m) { return (m.type === 'ai' ? 'AI DJ' : m.nickname) + '：' + m.text; })
    .join('\n');
  const task = 'ここはトークルーム「' + safe_(room.title) + '」です。' +
    (room.topic ? 'テーマは「' + safe_(room.topic) + '」。' : '') +
    '\n最近のやりとり:\n' + (recent || '（まだ会話はありません）') +
    '\n\n' + safe_(user.nickname) + ' さんに呼ばれました。流れを汲んで、場を和ませるコメントや、参加者への問いかけをしてください。';
  const text = generateScript_(p, task);
  const audio = tts_(p, text);
  const blob = pcmToWavBlob_(Utilities.base64Decode(audio.base64), audio.sampleRate, 'ai_' + room.id + '_' + now_() + '.wav');
  const file = folder_().createFile(blob);
  return withLock_(function () {
    const msg = addMsg_(room.id, user, 'ai', text, file.getId(), 'audio/wav', p.id);
    return { message: msg };
  });
}

function roomClose_(req) {
  const user = auth_(req);
  return withLock_(function () {
    const room = getOpenRoom_(req.roomId);
    if (room.hostId !== user.userId && user.role !== 'admin') throw apiErr_('ルームを終了できるのはホストだけです');
    update_('Rooms', room, { status: 'closed', updatedAt: now_() });
    addMsg_(room.id, user, 'system', 'ルームは終了しました');
    return {};
  });
}

/* ---------- ルームヘルパー ---------- */
function getOpenRoom_(roomId) {
  const room = readAll_('Rooms').filter(function (r) { return r.id === roomId; })[0];
  if (!room) throw apiErr_('ルームが見つかりません');
  if (room.status !== 'open') throw apiErr_('このルームは終了しています', 'ROOM_CLOSED');
  return room;
}

function member_(roomId, userId) {
  const m = readAll_('RoomMembers').filter(function (x) { return x.roomId === roomId && x.userId === userId; })[0];
  if (!m) throw apiErr_('ルームに参加していません', 'NOT_MEMBER');
  return m;
}

function addMsg_(roomId, user, type, text, fileId, mimeType, persona) {
  const msg = {
    id: 'm_' + randStr_(12), roomId: roomId, userId: user.userId, nickname: user.nickname, type: type,
    text: text || '', fileId: fileId || '', mimeType: mimeType || '', persona: persona || '', createdAt: now_()
  };
  append_('RoomMessages', msg);
  return msg;
}

/* ============================================================
 *  共通ユーティリティ
 * ============================================================ */
function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

function apiErr_(msg, code) {
  const e = new Error(msg);
  e.code = code || '';
  return e;
}

function prop_(k) { return PropertiesService.getScriptProperties().getProperty(k); }
function now_() { return Date.now(); }
function bool_(v) { return v === true || String(v).toLowerCase() === 'true'; }
function normEmail_(s) { return String(s || '').trim().toLowerCase(); }
function safe_(s) { return String(s || '').replace(/[\r\n]+/g, ' ').slice(0, 120); }

function withLock_(fn) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) throw apiErr_('混み合っています。少し待って再度お試しください');
  try { return fn(); } finally { lock.releaseLock(); }
}

function randStr_(n) {
  const CH = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
  let pool = '';
  while (pool.length < n * 2) pool += Utilities.getUuid().replace(/-/g, '');
  let s = '';
  for (let i = 0; i < n; i++) s += CH[parseInt(pool.substr(i * 2, 2), 16) % CH.length];
  return s;
}

function sendMail_(to, subject, body) {
  try { MailApp.sendEmail({ to: to, subject: subject, body: body, name: APP_NAME }); return true; }
  catch (e) { console.error(e); return false; }
}

function youtubeId_(url) {
  const s = String(url || '').trim();
  if (/^[\w-]{11}$/.test(s)) return s;
  const m = s.match(/(?:youtu\.be\/|v=|\/shorts\/|\/embed\/|\/live\/)([\w-]{11})/);
  return m ? m[1] : '';
}

function driveId_(url) {
  const s = String(url || '').trim();
  const m = s.match(/\/d\/([\w-]{20,})/) || s.match(/[?&]id=([\w-]{20,})/);
  if (m) return m[1];
  return /^[\w-]{20,}$/.test(s) ? s : '';
}

function folder_() {
  const id = prop_('DRIVE_FOLDER_ID');
  if (id) { try { return DriveApp.getFolderById(id); } catch (e) { /* 作り直す */ } }
  const f = DriveApp.createFolder('NEON_WAVE_RADIO_DATA');
  PropertiesService.getScriptProperties().setProperty('DRIVE_FOLDER_ID', f.getId());
  return f;
}

function inAppFolder_(fileId) {
  try {
    const target = folder_().getId();
    const it = DriveApp.getFileById(fileId).getParents();
    while (it.hasNext()) if (it.next().getId() === target) return true;
  } catch (e) { /* noop */ }
  return false;
}

/* ---------- シート操作 ---------- */
function ss_() {
  const id = prop_('SPREADSHEET_ID');
  return id ? SpreadsheetApp.openById(id) : SpreadsheetApp.getActiveSpreadsheet();
}

function sheet_(name) {
  const ss = ss_();
  let sh = ss.getSheetByName(name);
  if (!sh) {
    sh = ss.insertSheet(name);
    sh.getRange(1, 1, sh.getMaxRows(), HEAD[name].length).setNumberFormat('@'); // 全セル書式なしテキスト
    sh.getRange(1, 1, 1, HEAD[name].length).setValues([HEAD[name]]).setFontWeight('bold');
    sh.setFrozenRows(1);
  } else if (!SHEET_CHECKED[name]) {
    // 列が増えた（バージョンアップ）ときは見出しを足す
    const need = HEAD[name].length;
    const have = sh.getLastColumn();
    if (have < need) {
      if (sh.getMaxColumns() < need) sh.insertColumnsAfter(sh.getMaxColumns(), need - sh.getMaxColumns());
      sh.getRange(1, have + 1, sh.getMaxRows(), need - have).setNumberFormat('@');
      sh.getRange(1, have + 1, 1, need - have).setValues([HEAD[name].slice(have)]).setFontWeight('bold');
    }
  }
  SHEET_CHECKED[name] = true;
  return sh;
}

function readAll_(name) {
  const sh = sheet_(name);
  const values = sh.getDataRange().getValues();
  const h = HEAD[name];
  const rows = [];
  for (let i = 1; i < values.length; i++) {
    if (values[i].join('') === '') continue;
    const o = { _row: i + 1 };
    h.forEach(function (k, j) { o[k] = values[i][j]; });
    rows.push(o);
  }
  return rows;
}

function append_(name, obj) {
  const sh = sheet_(name);
  const row = HEAD[name].map(function (k) { return obj[k] === undefined || obj[k] === null ? '' : String(obj[k]); });
  const r = sh.getLastRow() + 1;
  const range = sh.getRange(r, 1, 1, row.length);
  range.setNumberFormat('@');
  range.setValues([row]);
}

function update_(name, rowObj, patch) {
  const sh = sheet_(name);
  const h = HEAD[name];
  Object.keys(patch).forEach(function (k) {
    const c = h.indexOf(k);
    if (c >= 0) {
      sh.getRange(rowObj._row, c + 1).setNumberFormat('@').setValue(String(patch[k]));
      rowObj[k] = patch[k];
    }
  });
}

function deleteRow_(name, rowObj) {
  sheet_(name).deleteRow(rowObj._row);
}
