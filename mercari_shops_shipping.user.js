// ==UserScript==
// @name         メルカリShops → クリックポスト／ヤマト
// @namespace    fc-buppan
// @version      1.8.31
// @description  注文画面からクリックポスト1件申込、またはヤマト（集荷：Web集荷申込／持込：PCは自宅で送り状発行C2・iPhoneはスマホで送る。PCからはQRでiPhoneへ渡すか、拡張機能でPCのまま入力）へ宛先を入力。お届け先の「次へ」・決定・登録・支払いは操作しません。
// @match        https://mercari-shops.com/seller/shops/*
// @match        https://clickpost.jp/*
// @match        https://sp-send.kuronekoyamato.co.jp/*
// @match        https://shuka.kuronekoyamato.co.jp/*
// @match        https://c2.kuronekoyamato.co.jp/*
// @match        https://adsearch.kuronekoyamato.co.jp/*
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_deleteValue
// @grant        GM_listValues
// @grant        GM_openInTab
// @grant        GM.setValue
// @grant        GM.getValue
// @grant        GM.deleteValue
// @grant        GM.listValues
// @grant        GM.openInTab
// @run-at       document-idle
// @updateURL    https://raw.githubusercontent.com/taka5318/mercari-shops-scripts/main/mercari_shops_shipping.user.js
// @downloadURL  https://raw.githubusercontent.com/taka5318/mercari-shops-scripts/main/mercari_shops_shipping.user.js
// ==/UserScript==

(function () {
  'use strict';
  const VERSION = '1.8.31';
  const UPDATE_URL = 'https://raw.githubusercontent.com/taka5318/mercari-shops-scripts/main/mercari_shops_shipping.user.js';
  const HOST_ID = 'fc-shops-clickpost';
  const PREFIX = 'fc_clickpost_transfer_';
  const TTL = 10 * 60 * 1000;
  const SESSION_KEY = 'fc_clickpost_pending_token';
  const ATTEMPT_KEY = 'fc_clickpost_entry_attempt';
  const YAMATO_KEY = 'fc_yamato_pending_token';
  const YAMATO_STAGE = 'fc_yamato_stage';
  const YAMATO_DELIVERY = 'fc_yamato_delivery_default'; // お届け先の入力後、次の画面でお届け希望日時を選ぶ印（時刻のみ）
  const SP_AFTER = 'fc_yamato_sp_after'; // スマホ版でお届け先を入れた時刻。このあとご依頼主の「自宅」を選んで「次へ」へ進む（社長の明示依頼 2026-12-05）
  const SP_AFTER_HOME = 'fc_yamato_sp_after_home'; // 「自宅」を押した印（次の画面で押し直さない）
  // ご依頼主の「自宅」の選択肢（「自宅」「ご自宅 …」「会員情報（自宅）」）。「自宅に集荷」「自宅以外」などは含めない
  const SP_HOME_RE = /(?:^|[(（])(?:ご)?自宅(?:を選択)?(?:$|[\s)）(（:：])/;
  const SP_HARAI = 'fc_yamato_sp_harai'; // スマホ版で「発払い」を自動で選んだ転送（1転送1回。選び直したら押し直さない）
  const SP_NEXT = 'fc_yamato_sp_next'; // スマホ版の荷物設定で自動の「次へ」を押した転送（1転送1回。戻ったときに押し直さない）
  // ヤマト個人向け：PCは「Webで集荷申し込み」、スマホは「宅急便をスマホで送る」（PC・タブレット不可の公式仕様）。
  const YAMATO_PC_URL = 'https://shuka.kuronekoyamato.co.jp/shuka_req/TopAction_doInit.action';
  const YAMATO_SP_URL = 'https://sp-send.kuronekoyamato.co.jp/smpTaqWeb/Viwb1010Action_doInit.action';
  // PCの持込：「自宅で送り状発行（送り状発行システムC2）」。カラー印刷した送り状で営業所・コンビニ・取扱店へ持ち込む。
  // ログイン後に c2.kuronekoyamato.co.jp の「商品・サービス選択」が開く（2026-11-29 実画面で確認）。宅急便コンパクトは対象外。
  const YAMATO_C2_URL = 'https://auth.kms.kuronekoyamato.co.jp/auth/login?serviceId=S17';
  const YAMATO_C2_ENTRY = 'fc_yamato_c2_entry'; // 「宅急便」の入力画面を開いた印（同じ引継ぎで何度も押さない）
  const normalize = value => String(value || '').normalize('NFKC').trim();
  let sjisMap;

  // PC（Tampermonkey）は同期のGM_*、iPhone（Userscriptsアプリ）は非同期のGM.*のみ。
  // 非同期環境では起動時に引継ぎデータを読み込み、以降は手元の写しを同期的に参照する。
  const asyncGM = typeof GM_getValue !== 'function' && typeof GM === 'object' && GM && typeof GM.getValue === 'function';
  const cache = new Map();
  const store = {
    async init() {
      if (!asyncGM) return;
      for (const key of await GM.listValues()) if (key.startsWith(PREFIX) || key.startsWith('fc_order_snapshot_') || key === 'fc_label_settings') cache.set(key, await GM.getValue(key));
    },
    keys: () => asyncGM ? [...cache.keys()] : GM_listValues(),
    get: key => asyncGM ? cache.get(key) : GM_getValue(key),
    set(key, value) { if (!asyncGM) { GM_setValue(key, value); return Promise.resolve(); } cache.set(key, value); return GM.setValue(key, value); },
    remove(key) { if (!asyncGM) { GM_deleteValue(key); return; } cache.delete(key); Promise.resolve(GM.deleteValue(key)).catch(() => {}); }
  };
  // iPhoneでは保存完了を待ってから開く。GM.openInTabはユーザー操作の制限を受けない。
  async function openTransfer(token, value, url = 'https://clickpost.jp/mypage/index#fcship=' + token) {
    await store.set(PREFIX + token, value);
    if (!asyncGM) return GM_openInTab(url, { active: true, insert: true, setParent: true });
    if (typeof GM.openInTab === 'function') { await GM.openInTab(url, false); return true; }
    return window.open(url, '_blank');
  }

  function orderRoute(path) {
    const match = path.match(/^\/seller\/shops\/([^/]+)\/orders\/([^/]+)(?:\/shippings\/([^/]+))?\/?$/);
    return match ? { shopId: match[1], orderId: match[2], shippingId: match[3] || '' } : null;
  }

  // 標準デコーダーの逆引きでShift-JISの可否と文字幅を検証。外部通信不要。
  function sjisLength(text) {
    if (!sjisMap) {
      sjisMap = new Map();
      const decoder = new TextDecoder('shift_jis', { fatal: true });
      const add = bytes => {
        try {
          const char = decoder.decode(Uint8Array.from(bytes));
          if ([...char].length === 1 && !sjisMap.has(char)) sjisMap.set(char, bytes.length);
        } catch { /* 未定義のバイトは使わない */ }
      };
      for (let i = 0; i < 256; i++) add([i]);
      for (let lead = 0x81; lead <= 0xfc; lead++) {
        if (lead > 0x9f && lead < 0xe0) continue;
        for (let trail = 0x40; trail <= 0xfc; trail++) if (trail !== 0x7f) add([lead, trail]);
      }
    }
    let length = 0;
    for (const char of String(text)) {
      if (!sjisMap.has(char)) throw new Error(`クリックポストで使えない文字「${char}」があります。表記を確認してください。`);
      length += sjisMap.get(char);
    }
    return length;
  }

  function splitAddress(address) {
    const lines = [];
    for (const source of String(address || '').trim().split(/\r?\n/).filter(x => x.trim())) {
      let line = '';
      let size = 0;
      for (const char of source.trim()) {
        const width = sjisLength(char);
        if (size + width > 40) { lines.push(line); line = ''; size = 0; }
        line += char;
        size += width;
      }
      if (line) lines.push(line);
    }
    if (lines.length > 4) throw new Error('住所が4行を超えています。住所を省略せず、表記を確認してください。');
    return lines.join('\n');
  }

  function parseRecipient(nameText, addressText) {
    // 氏名・住所本文は正規化しない（異体字・建物名を勝手に変えない）。
    const raw = String(addressText || '').trim();
    const match = raw.match(/^(?:〒\s*)?([0-9０-９]{3})[-‐‑–—ー\s]?([0-9０-９]{4})\s*/);
    return { name: String(nameText || '').trim(), postal: match ? normalize(match[1] + match[2]) : '',
      address: match ? raw.slice(match[0].length).trim() : '' };
  }

  function prepareRecipient(data) {
    const name = String(data.name || '').trim();
    const postal = normalize(data.postal).replace(/[-\s]/g, '');
    const address = splitAddress(data.address);
    const item = String(data.item || '').trim();
    if (!name || !address) throw new Error('注文画面から氏名・住所を読み取れませんでした。再読取してください。');
    if (!/^\d{7}$/.test(postal)) throw new Error('郵便番号は半角数字7桁で入力してください。');
    if (/[\r\n\t]/.test(name) || sjisLength(name) > 40) throw new Error('氏名は全角20文字（半角40文字）以内で入力してください。');
    if (!item || /[\r\n\t]/.test(item) || sjisLength(item) > 30) throw new Error('内容品を全角15文字（半角30文字）以内で入力してください。');
    return { name, postal, address, item };
  }

  // 氏名は最初の空白で姓・名に分ける。空白がなければ全体を姓へ入れる。
  function splitName(name) {
    const parts = String(name || '').trim().split(/[\s　]+/).filter(Boolean);
    const last = parts.shift() || '';
    const first = parts.join(' ');
    if (!last || [...last].length > 20 || [...first].length > 20) throw new Error('氏名は姓・名それぞれ20文字以内で入力してください。');
    return { last, first };
  }
  // 電話番号は数字だけにそろえる（ハイフン・空白・括弧・全角を除く）。0で始まる10〜11桁でなければ空にする。
  function normalizePhone(text) {
    const digits = normalize(text).replace(/[\s\-‐‑–—―ー−()（）]/g, '');
    return /^0\d{9,10}$/.test(digits) ? digits : '';
  }
  function prepareYamato(data) {
    const name = String(data.name || '').trim();
    const postal = normalize(data.postal).replace(/[-\s]/g, '');
    const address = String(data.address || '').trim();
    const item = String(data.item || '').trim();
    if (!name || !address) throw new Error('注文画面から氏名・住所を読み取れませんでした。再読取してください。');
    if (!/^\d{7}$/.test(postal)) throw new Error('郵便番号は半角数字7桁で入力してください。');
    if (/[\r\n\t]/.test(name)) throw new Error('氏名に改行があります。表記を確認してください。');
    splitName(name);
    if (/[\r\n\t]/.test(item) || [...item].length > 17) throw new Error('ヤマトの品名は17文字以内で入力してください。');
    return { name, postal, address, item, phone: normalizePhone(data.phone) };
  }
  // 都道府県名（47件）。「.{2,3}県」だと欄の名前「都道府県」にも当てはまり、候補画面の住所と取り違えた（v1.6.5で修正）。
  const PREF_RE = /^(?:北海道|東京都|京都府|大阪府|(?:青森|岩手|宮城|秋田|山形|福島|茨城|栃木|群馬|埼玉|千葉|神奈川|新潟|富山|石川|福井|山梨|長野|岐阜|静岡|愛知|三重|滋賀|兵庫|奈良|和歌山|鳥取|島根|岡山|広島|山口|徳島|香川|愛媛|高知|福岡|佐賀|長崎|熊本|大分|宮崎|鹿児島|沖縄)県)/;
  const squash = value => String(value || '').normalize('NFKC').replace(/\s+/g, '');
  // 丁目のあとの区切り（NFKC後）。ハイフン・ダッシュ・マイナス・長音のどれで書かれていても同じに扱う。
  const CHOME_DASH = '[-‐‑‒–—―−ー]';
  // 「三丁目」「十二丁目」など漢数字の丁目を算用数字にそろえる（比べるときだけ。入力する番地は注文の表記のまま）。
  const KANJI_DIGITS = '〇一二三四五六七八九';
  function kanjiNumber(text) {
    const [tens, ones, extra] = String(text).split('十');
    if (extra !== undefined) return null;
    if (ones === undefined) return text.length === 1 ? KANJI_DIGITS.indexOf(text) : null; // 「二三」のような並びは扱わない
    if (tens.length > 1 || ones.length > 1) return null;
    return (tens ? KANJI_DIGITS.indexOf(tens) : 1) * 10 + (ones ? KANJI_DIGITS.indexOf(ones) : 0);
  }
  const chomeDigits = text => String(text || '').replace(/([一二三四五六七八九十]+)丁目/g, (all, kanji) => {
    const number = kanjiNumber(kanji);
    return number > 0 ? number + '丁目' : all;
  });
  // 「大字」「字」は住所に書かないことが多い（ヤマトの住所検索は「田村郡三春町字○○」、注文は「田村郡三春町○○」。
  // 2026-12-08 社長の報告で番地を入れられずに止まった）。比べるときは、片方にだけある「大字」「字」を飛ばす。
  const AZA = /^(?:大字|字)/;
  // textの先頭からtargetを（textの空白と、片方にだけある「大字」「字」を無視して）取り除く。
  // 残りと、飛ばした「大字」「字」の数を返す。一致しなければnull。
  function matchPrefix(text, target) {
    const s = [...String(text)];
    const t = [...String(target)];
    let i = 0;
    let j = 0;
    let skips = 0;
    while (j < t.length) {
      while (i < s.length && /\s/.test(s[i])) i++;
      const ta = AZA.exec(s.slice(i, i + 2).join(''))?.[0] || '';
      const ga = AZA.exec(t.slice(j, j + 2).join(''))?.[0] || '';
      if (ta !== ga) { i += ta.length; j += ga.length; skips++; continue; } // 「大字」と「字」の違いも同じに扱う
      if (s[i] !== t[j]) return null;
      i++;
      j++;
    }
    return { rest: s.slice(i).join('').trim(), skips };
  }
  const consumePrefix = (text, target) => matchPrefix(text, target)?.rest ?? null;
  // ヤマトの住所検索結果（都道府県・市区町村[丁目]）を除いた残りを、番地と建物名に分ける。
  function yamatoRest(address, pref, district, prefilled = '') {
    const lines = String(address || '').split(/\r?\n/).map(line => line.normalize('NFKC').trim()).filter(Boolean);
    let head = chomeDigits(lines.shift() || '');
    const p = squash(pref);
    const d = chomeDigits(squash(district));
    const chomeMatch = d.match(/^(.*?)(\d+)丁目$/);
    const base = chomeMatch ? chomeMatch[1] : d;
    const chome = chomeMatch?.[2] || chomeDigits(squash(prefilled)).match(/^(\d+)丁目$/)?.[1] || '';
    const afterTown = text => {
      const rest = consumePrefix(text, p) ?? text;
      return base ? consumePrefix(rest, base) : null;
    };
    let rest = afterTown(head);
    // 「福岡県福岡市南区」と「柏原3-1-2」のように、市区町村と町名・番地で行が分かれていたら次の行とつなげて読む
    while ((rest === null || rest === '') && lines.length) {
      head += chomeDigits(lines.shift());
      rest = afterTown(head);
    }
    if (rest === null) throw new Error('注文の住所が、ヤマトの郵便番号検索の市区町村と一致しません。番地以降を手入力してください。');
    if (chome) {
      const hit = rest.match(new RegExp('^' + chome + '(?:丁目|' + CHOME_DASH + '|\\s+(?=\\d))\\s*'));
      if (!hit) throw new Error(`注文の住所が、選択中の「${chome}丁目」と一致しません。丁目を確認し、番地以降を手入力してください。`);
      rest = rest.slice(hit[0].length);
    }
    rest = rest.trim();
    const space = rest.search(/\s/);
    const banchi = space < 0 ? rest : rest.slice(0, space);
    const building = [space < 0 ? '' : rest.slice(space + 1).trim(), ...lines].filter(Boolean).join(' ');
    return { banchi, building, chome };
  }
  // 「字・丁目」「町域」の候補から、注文の住所に一致する1件を選ぶ。決められなければ-1。
  // 住所の行が分かれていても読めるよう、行をつないで比べる。候補画面の見出しは「〒811-1353」と同じ行でもよいように郵便番号を除く。
  // 複数が当てはまるときは、注文の住所をいちばん先まで読める候補（「大字廿山」より「廿山１丁目」）を選び、同じなら
  // 「大字」「字」を飛ばさずに一致する候補を選ぶ。それでも並べば決めない（同じ文字の候補は1つとみなす）。2026-12-08 社長の依頼。
  function pickBlock(candidates, header, address) {
    const full = chomeDigits(squash(String(address || '').normalize('NFKC').replace(/(\d)\s+(?=\d)/g, '$1-')));
    const h = chomeDigits(squash(header).replace(/^〒?\d{3}-?\d{4}/, ''));
    const fulls = [full, full.replace(PREF_RE, '')];
    const heads = [h, h.replace(PREF_RE, '')].filter(Boolean);
    const hits = candidates.map((text, index) => {
      const block = chomeDigits(squash(candidateText(text)));
      if (!block) return null;
      const chome = block.match(/^(.*?)(\d+)丁目$/); // 「２丁目」「廿山１丁目」は、注文の「2-16」「廿山1-4」の形とも合わせる
      let best = null;
      for (const head of heads) for (const value of fulls) {
        const town = matchPrefix(value, head);
        if (!town) continue;
        let hit = matchPrefix(town.rest, block);
        if (!hit && chome) {
          const name = matchPrefix(town.rest, chome[1]);
          const number = name?.rest.match(new RegExp('^' + chome[2] + '(?:丁目|' + CHOME_DASH + ')'));
          hit = number ? { rest: name.rest.slice(number[0].length), skips: name.skips } : null;
        }
        if (!hit) continue;
        const score = { left: hit.rest.length, skips: town.skips + hit.skips };
        if (!best || score.left < best.left || (score.left === best.left && score.skips < best.skips)) best = score;
      }
      return best && { index, block, ...best };
    }).filter(Boolean).sort((a, b) => a.left - b.left || a.skips - b.skips || a.index - b.index);
    const [top, next] = hits;
    if (!top) return -1;
    if (next && next.left === top.left && next.skips === top.skips && next.block !== top.block) return -1;
    return top.index;
  }
  // 候補の文字（前後の▶・›などの飾りは除く）
  const candidateText = text => String(text || '').normalize('NFKC').trim().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
  // 候補画面の本文から、検索した住所の行（「福岡県福岡市南区柏原」など）を探す。「〒811-1353」と同じ行でもよい。
  function candidateHeader(text) {
    return String(text || '').split('\n').map(line => line.trim().replace(/^〒?\s*[0-9０-９]{3}[-－‐−ー]?[0-9０-９]{4}\s*/, ''))
      .find(line => PREF_RE.test(line)) || '';
  }
  // PC「Webで集荷申し込み」の画面の種類。郵便番号欄（zipcd）は「集荷お伺い先」（自分の住所）にもあるため、
  // 「直接入力する」タブか見出し「お届け先」がある画面だけをお届け先として扱う（2026-11-25 実画面で確認）。
  function yamatoPcPage(info) {
    if (!info || !info.zip) return 'other';
    // 確かな手がかり（集荷先の選択肢・お届け先のタブ）を優先し、見出しはページ先頭の1つだけで判断する
    if (info.pickupFlag) return 'pickup';
    if (info.tab) return 'recipient';
    const heading = String(info.heading || '');
    if (/集荷お伺い先/.test(heading)) return 'pickup';
    if (/お届け先/.test(heading)) return 'recipient';
    return 'other';
  }
  // お届け先の入力の段階。PCの「Webで集荷申し込み」は、住所検索の前は都道府県・市区町村・番地・建物名の欄が
  // まだ無く、郵便番号・氏名と表示用の「ご住所」だけ（2026-11-25 実画面で確認）。検索後に address1〜4 が現れる。
  function yamatoStep(info) {
    if (!info || !info.zip || !info.last || !info.first) return 'missing';
    if (!(info.zipNow === info.postal && info.searched)) return 'search';
    if (!info.addressFields) return 'missing';
    return 'fill';
  }
  // スマホ版「宅急便をスマホで送る」の荷物設定で、自動で「次へ」を押してよいか。
  // 社長の明示依頼（2026-12-05）：送れない物は送らないので「宅急便で送れないものに該当しません」に自動でチェックし、
  // サイズを選んだら次へ進める。画面（2026-11-16・12-05 実画面と viwb2050.js で確認）：サイズは
  // radio viwb2050ActionBean.size（初期は未選択）。宅急便コンパクトは押すと「専用BOXが必要です」のお知らせ（#modal3）が出て、
  // 「OK」を押すまで選ばれない。次へ（a.js-nextBtn）はチェックが入ると「次へ」になり、サイズの確認は画面側にない。
  // 品名の大項目（社長の明示依頼 2026-12-05）。注文の商品名から判定し、上の行ほど優先する。どれにも当たらなければ「雑貨」。
  // パネルの内容品の欄に入れるだけで、送る前に自分で直せる（クリックポストの内容品・ヤマトの品名の両方に使う）。
  const ITEM_RULES = [
    ['雑貨', /段ボール|ダンボール|スーツケース/],
    ['家電', /ゲーム機|Nintendo\s*Switch|ニンテンドースイッチ|スイッチ本体|PS[45]|プレイステーション|プレステ/i],
    ['玩具', /スクイーズ|Mellojoy|メロジョイ|おもちゃ|オモチャ|玩具|フィギュア|ぬいぐるみ|ヌイグルミ|プラモ|ミニカー|トミカ|プラレール|LEGO|レゴ|ブロック|パズル|ガチャ|カプセルトイ|トレカ|トレーディングカード|カードゲーム|ポケカ|ポケモンカード|遊戯王|ボードゲーム|ゲームソフト|人形|ドール|シルバニア|リカちゃん|アクスタ|アクリルスタンド|缶バッジ|ラジコン|知育|スライム|ポップイット|けん玉/i],
    ['家電', /家電|イヤホン|イヤフォン|ヘッドホン|ヘッドフォン|スピーカー|充電器|モバイルバッテリー|ドライヤー|ヘアアイロン|シェーバー|電動|扇風機|サーキュレーター|ヒーター|加湿器|除湿機|空気清浄機|掃除機|炊飯器|電子レンジ|トースター|ケトル|コーヒーメーカー|ミキサー|ブレンダー|ホットプレート|カメラ|プロジェクター|テレビ|モニター|ルーター|キーボード|マウス|タブレット|iPad|スマートウォッチ|Apple\s*Watch|AirPods|Bluetooth|ワイヤレス|美顔器|マッサージ|体重計|体組成計|電卓|LED/i],
    ['スポーツ用品', /スポーツ|ボール|ラケット|バット|グローブ|ゴルフ|テニス|バドミントン|卓球|サッカー|野球|バスケ|ヨガ|ダンベル|トレーニング|フィットネス|ランニング|水着|ゴーグル|スノーボード|スノボ|スキー|サポーター|スパイク|釣り|キャンプ|アウトドア|自転車/i],
    ['アパレル', /衣類|服|Tシャツ|シャツ|ブラウス|ニット|セーター|カーディガン|パーカー|スウェット|トレーナー|ジャケット|コート|ダウン|パンツ|ズボン|ジーンズ|デニム|スカート|ワンピース|ドレス|スーツ|靴下|ソックス|タイツ|レギンス|下着|インナー|パジャマ|ルームウェア|帽子|キャップ|ハット|マフラー|ストール|手袋|ベルト|ネクタイ|スニーカー|シューズ|ブーツ|サンダル|パンプス|ローファー|バッグ|リュック|財布/i],
    ['書籍', /書籍|雑誌|コミック|漫画|マンガ|小説|絵本|写真集|単行本|文庫|参考書|図鑑|全巻/],
    ['化粧品', /コスメ|化粧品|化粧水|乳液|美容液|ファンデ|リップ|口紅|アイシャドウ|マスカラ|香水|ネイル/],
  ];
  function itemCategory(product) {
    const text = String(product || '').normalize('NFKC');
    if (!text.trim()) return '';
    return ITEM_RULES.find(([, re]) => re.test(text))?.[0] || '雑貨';
  }
  function spNextStep(info) {
    if (!info || info.done) return 'done';
    if (!info.item) return 'item';
    if (!info.size) return 'size';
    if (info.modal) return 'modal';
    if (!info.agreed) return 'agree';
    if (info.nextDisabled || info.nextText !== '次へ') return 'wait';
    return 'next';
  }
  // ---- 新しい版のお知らせ ----
  // Tampermonkey が配信元（Gist）を自動で確認するのは既定で1日1回（2026-11-26 実機の設定で確認）。
  // 直した版を早く届けるため、配信元の @version を1時間に1回まで確かめ、新しければ画面右下で知らせる。
  const UPDATE_CHECK_EVERY = 60 * 60 * 1000; // 配信元の確認は1時間に1回まで
  const UPDATE_SNOOZE = 24 * 60 * 60 * 1000; // ×で閉じた版は1日出さない
  function isNewerVersion(candidate, current) {
    const parse = value => {
      const text = String(value == null ? '' : value).trim();
      return /^\d+(\.\d+)*$/.test(text) ? text.split('.').map(Number) : null;
    };
    const a = parse(candidate);
    const b = parse(current);
    if (!a || !b) return false;
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
      const x = a[i] || 0;
      const y = b[i] || 0;
      if (x !== y) return x > y;
    }
    return false;
  }
  // 配信元のファイルから「// @version x.y.z」を読む（見出し以外の行は無視）
  function userscriptVersion(text) {
    const match = /^\/\/\s*@version\s+(\d+(?:\.\d+)*)\s*$/m.exec(String(text == null ? '' : text));
    return match ? match[1] : '';
  }
  // 保存した状態から、今確認しに行くか（due）と、知らせる版（notify）を決める
  function updatePlan(state, current, now) {
    const s = state && typeof state === 'object' ? state : {};
    const checkedAt = Number(s.checkedAt);
    const due = !(Number.isFinite(checkedAt) && checkedAt <= now && now - checkedAt < UPDATE_CHECK_EVERY);
    const latest = typeof s.latest === 'string' ? s.latest : '';
    const snoozed = s.snoozedVersion === latest && Number(s.snoozedUntil) > now;
    return { due, notify: !snoozed && isNewerVersion(latest, current) ? latest : '' };
  }
  // お届け希望日時：未選択の欄だけ、日にちは先頭（最短日）、時間帯は「指定なし」を選ぶ（2026-11-26 実画面で確認：
  // deliveryDate の先頭が最短日、deliveryTime に「指定なし」）。選択肢がまだ無ければ null（待つ）。
  function yamatoDeliveryDefault(dateOptions, dateValue, timeOptions, timeValue) {
    const dates = (dateOptions || []).filter(o => o && o.value);
    const none = (timeOptions || []).find(o => o && o.value && String(o.text || '').trim() === '指定なし');
    if (!dates.length || !none) return null;
    return {
      date: dateValue ? '' : dates[0].value,
      dateText: dateValue ? '' : String(dates[0].text || '').trim(),
      time: timeValue ? '' : none.value,
    };
  }
  const isPhone = ua => /iPhone|iPod|Android.*Mobile/.test(String(ua || ''));
  // ヤマトの入力先：集荷はどの端末も「Webで集荷申し込み」。持込はスマホが「スマホで送る」、PC・iPadが「自宅で送り状発行（C2）」。
  const yamatoSite = (mode, ua) => mode === 'dropoff' ? (isPhone(ua) ? 'sp' : 'c2') : 'shuka';
  // C2の電話番号欄は3つ（6・4・4桁）。区切りが確実な番号だけ分ける：携帯・IP電話（0X0＋8桁）と東京03・大阪06の固定電話。
  // それ以外の固定電話は市外局番の長さが番号ごとに違うため入れない（手入力）。
  function c2Phone(phone) {
    const digits = String(phone || '');
    if (/^0[5789]0\d{8}$/.test(digits)) return [digits.slice(0, 3), digits.slice(3, 7), digits.slice(7)];
    if (/^0[36]\d{8}$/.test(digits)) return [digits.slice(0, 2), digits.slice(2, 6), digits.slice(6)];
    return null;
  }
  function validTransfer(data, now = Date.now()) {
    return !!data && data.version === 1 && typeof data.created === 'number' && Number.isFinite(data.created)
      && now >= data.created && now - data.created < TTL && typeof data.orderId === 'string'
      && /^[A-Za-z0-9_-]+$/.test(data.orderId) && typeof data.name === 'string' && typeof data.address === 'string'
      && typeof data.postal === 'string' && typeof data.item === 'string'
      && (data.phone === undefined || typeof data.phone === 'string');
  }
  const tokenFromHash = (hash, key = 'fcship') => new RegExp('^#' + key + '=([a-f0-9]{32})$').exec(hash)?.[1] || '';
  // ---- QRコード（QR Code Generator for JavaScript, Copyright (c) 2009 Kazuhiko Arase, MIT license, http://www.d-project.com/）----
  // apps/shomohin_zaiko/qrcode.js から、8bitバイトモードでの生成に要る部分だけを抜き出した（表示用の関数・GIF・漢字などは除く）。
  // The word 'QR Code' is registered trademark of DENSO WAVE INCORPORATED.
  const qrcode = (function () {
  var qrcode = function(typeNumber, errorCorrectionLevel) {
    var PAD0 = 0xEC;
    var PAD1 = 0x11;
    var _typeNumber = typeNumber;
    var _errorCorrectionLevel = QRErrorCorrectionLevel[errorCorrectionLevel];
    var _modules = null;
    var _moduleCount = 0;
    var _dataCache = null;
    var _dataList = [];
    var _this = {};
    var makeImpl = function(test, maskPattern) {
      _moduleCount = _typeNumber * 4 + 17;
      _modules = function(moduleCount) {
        var modules = new Array(moduleCount);
        for (var row = 0; row < moduleCount; row += 1) {
          modules[row] = new Array(moduleCount);
          for (var col = 0; col < moduleCount; col += 1) {
            modules[row][col] = null;
          }
        }
        return modules;
      }(_moduleCount);
      setupPositionProbePattern(0, 0);
      setupPositionProbePattern(_moduleCount - 7, 0);
      setupPositionProbePattern(0, _moduleCount - 7);
      setupPositionAdjustPattern();
      setupTimingPattern();
      setupTypeInfo(test, maskPattern);
      if (_typeNumber >= 7) {
        setupTypeNumber(test);
      }
      if (_dataCache == null) {
        _dataCache = createData(_typeNumber, _errorCorrectionLevel, _dataList);
      }
      mapData(_dataCache, maskPattern);
    };
    var setupPositionProbePattern = function(row, col) {
      for (var r = -1; r <= 7; r += 1) {
        if (row + r <= -1 || _moduleCount <= row + r) continue;
        for (var c = -1; c <= 7; c += 1) {
          if (col + c <= -1 || _moduleCount <= col + c) continue;
          if ( (0 <= r && r <= 6 && (c == 0 || c == 6) )
              || (0 <= c && c <= 6 && (r == 0 || r == 6) )
              || (2 <= r && r <= 4 && 2 <= c && c <= 4) ) {
            _modules[row + r][col + c] = true;
          } else {
            _modules[row + r][col + c] = false;
          }
        }
      }
    };
    var getBestMaskPattern = function() {
      var minLostPoint = 0;
      var pattern = 0;
      for (var i = 0; i < 8; i += 1) {
        makeImpl(true, i);
        var lostPoint = QRUtil.getLostPoint(_this);
        if (i == 0 || minLostPoint > lostPoint) {
          minLostPoint = lostPoint;
          pattern = i;
        }
      }
      return pattern;
    };
    var setupTimingPattern = function() {
      for (var r = 8; r < _moduleCount - 8; r += 1) {
        if (_modules[r][6] != null) {
          continue;
        }
        _modules[r][6] = (r % 2 == 0);
      }
      for (var c = 8; c < _moduleCount - 8; c += 1) {
        if (_modules[6][c] != null) {
          continue;
        }
        _modules[6][c] = (c % 2 == 0);
      }
    };
    var setupPositionAdjustPattern = function() {
      var pos = QRUtil.getPatternPosition(_typeNumber);
      for (var i = 0; i < pos.length; i += 1) {
        for (var j = 0; j < pos.length; j += 1) {
          var row = pos[i];
          var col = pos[j];
          if (_modules[row][col] != null) {
            continue;
          }
          for (var r = -2; r <= 2; r += 1) {
            for (var c = -2; c <= 2; c += 1) {
              if (r == -2 || r == 2 || c == -2 || c == 2
                  || (r == 0 && c == 0) ) {
                _modules[row + r][col + c] = true;
              } else {
                _modules[row + r][col + c] = false;
              }
            }
          }
        }
      }
    };
    var setupTypeNumber = function(test) {
      var bits = QRUtil.getBCHTypeNumber(_typeNumber);
      for (var i = 0; i < 18; i += 1) {
        var mod = (!test && ( (bits >> i) & 1) == 1);
        _modules[Math.floor(i / 3)][i % 3 + _moduleCount - 8 - 3] = mod;
      }
      for (var i = 0; i < 18; i += 1) {
        var mod = (!test && ( (bits >> i) & 1) == 1);
        _modules[i % 3 + _moduleCount - 8 - 3][Math.floor(i / 3)] = mod;
      }
    };
    var setupTypeInfo = function(test, maskPattern) {
      var data = (_errorCorrectionLevel << 3) | maskPattern;
      var bits = QRUtil.getBCHTypeInfo(data);
      for (var i = 0; i < 15; i += 1) {
        var mod = (!test && ( (bits >> i) & 1) == 1);
        if (i < 6) {
          _modules[i][8] = mod;
        } else if (i < 8) {
          _modules[i + 1][8] = mod;
        } else {
          _modules[_moduleCount - 15 + i][8] = mod;
        }
      }
      for (var i = 0; i < 15; i += 1) {
        var mod = (!test && ( (bits >> i) & 1) == 1);
        if (i < 8) {
          _modules[8][_moduleCount - i - 1] = mod;
        } else if (i < 9) {
          _modules[8][15 - i - 1 + 1] = mod;
        } else {
          _modules[8][15 - i - 1] = mod;
        }
      }
      _modules[_moduleCount - 8][8] = (!test);
    };
    var mapData = function(data, maskPattern) {
      var inc = -1;
      var row = _moduleCount - 1;
      var bitIndex = 7;
      var byteIndex = 0;
      var maskFunc = QRUtil.getMaskFunction(maskPattern);
      for (var col = _moduleCount - 1; col > 0; col -= 2) {
        if (col == 6) col -= 1;
        while (true) {
          for (var c = 0; c < 2; c += 1) {
            if (_modules[row][col - c] == null) {
              var dark = false;
              if (byteIndex < data.length) {
                dark = ( ( (data[byteIndex] >>> bitIndex) & 1) == 1);
              }
              var mask = maskFunc(row, col - c);
              if (mask) {
                dark = !dark;
              }
              _modules[row][col - c] = dark;
              bitIndex -= 1;
              if (bitIndex == -1) {
                byteIndex += 1;
                bitIndex = 7;
              }
            }
          }
          row += inc;
          if (row < 0 || _moduleCount <= row) {
            row -= inc;
            inc = -inc;
            break;
          }
        }
      }
    };
    var createBytes = function(buffer, rsBlocks) {
      var offset = 0;
      var maxDcCount = 0;
      var maxEcCount = 0;
      var dcdata = new Array(rsBlocks.length);
      var ecdata = new Array(rsBlocks.length);
      for (var r = 0; r < rsBlocks.length; r += 1) {
        var dcCount = rsBlocks[r].dataCount;
        var ecCount = rsBlocks[r].totalCount - dcCount;
        maxDcCount = Math.max(maxDcCount, dcCount);
        maxEcCount = Math.max(maxEcCount, ecCount);
        dcdata[r] = new Array(dcCount);
        for (var i = 0; i < dcdata[r].length; i += 1) {
          dcdata[r][i] = 0xff & buffer.getBuffer()[i + offset];
        }
        offset += dcCount;
        var rsPoly = QRUtil.getErrorCorrectPolynomial(ecCount);
        var rawPoly = qrPolynomial(dcdata[r], rsPoly.getLength() - 1);
        var modPoly = rawPoly.mod(rsPoly);
        ecdata[r] = new Array(rsPoly.getLength() - 1);
        for (var i = 0; i < ecdata[r].length; i += 1) {
          var modIndex = i + modPoly.getLength() - ecdata[r].length;
          ecdata[r][i] = (modIndex >= 0)? modPoly.getAt(modIndex) : 0;
        }
      }
      var totalCodeCount = 0;
      for (var i = 0; i < rsBlocks.length; i += 1) {
        totalCodeCount += rsBlocks[i].totalCount;
      }
      var data = new Array(totalCodeCount);
      var index = 0;
      for (var i = 0; i < maxDcCount; i += 1) {
        for (var r = 0; r < rsBlocks.length; r += 1) {
          if (i < dcdata[r].length) {
            data[index] = dcdata[r][i];
            index += 1;
          }
        }
      }
      for (var i = 0; i < maxEcCount; i += 1) {
        for (var r = 0; r < rsBlocks.length; r += 1) {
          if (i < ecdata[r].length) {
            data[index] = ecdata[r][i];
            index += 1;
          }
        }
      }
      return data;
    };
    var createData = function(typeNumber, errorCorrectionLevel, dataList) {
      var rsBlocks = QRRSBlock.getRSBlocks(typeNumber, errorCorrectionLevel);
      var buffer = qrBitBuffer();
      for (var i = 0; i < dataList.length; i += 1) {
        var data = dataList[i];
        buffer.put(data.getMode(), 4);
        buffer.put(data.getLength(), QRUtil.getLengthInBits(data.getMode(), typeNumber) );
        data.write(buffer);
      }
      var totalDataCount = 0;
      for (var i = 0; i < rsBlocks.length; i += 1) {
        totalDataCount += rsBlocks[i].dataCount;
      }
      if (buffer.getLengthInBits() > totalDataCount * 8) {
        throw 'code length overflow. ('
          + buffer.getLengthInBits()
          + '>'
          + totalDataCount * 8
          + ')';
      }
      if (buffer.getLengthInBits() + 4 <= totalDataCount * 8) {
        buffer.put(0, 4);
      }
      while (buffer.getLengthInBits() % 8 != 0) {
        buffer.putBit(false);
      }
      while (true) {
        if (buffer.getLengthInBits() >= totalDataCount * 8) {
          break;
        }
        buffer.put(PAD0, 8);
        if (buffer.getLengthInBits() >= totalDataCount * 8) {
          break;
        }
        buffer.put(PAD1, 8);
      }
      return createBytes(buffer, rsBlocks);
    };
    _this.addData = function(data, mode) {
      mode = mode || 'Byte';
      var newData = null;
      if (mode !== 'Byte') throw 'mode:' + mode;
      newData = qr8BitByte(data);
      _dataList.push(newData);
      _dataCache = null;
    };
    _this.isDark = function(row, col) {
      if (row < 0 || _moduleCount <= row || col < 0 || _moduleCount <= col) {
        throw row + ',' + col;
      }
      return _modules[row][col];
    };
    _this.getModuleCount = function() {
      return _moduleCount;
    };
    _this.make = function() {
      if (_typeNumber < 1) {
        var typeNumber = 1;
        for (; typeNumber < 40; typeNumber++) {
          var rsBlocks = QRRSBlock.getRSBlocks(typeNumber, _errorCorrectionLevel);
          var buffer = qrBitBuffer();
          for (var i = 0; i < _dataList.length; i++) {
            var data = _dataList[i];
            buffer.put(data.getMode(), 4);
            buffer.put(data.getLength(), QRUtil.getLengthInBits(data.getMode(), typeNumber) );
            data.write(buffer);
          }
          var totalDataCount = 0;
          for (var i = 0; i < rsBlocks.length; i++) {
            totalDataCount += rsBlocks[i].dataCount;
          }
          if (buffer.getLengthInBits() <= totalDataCount * 8) {
            break;
          }
        }
        _typeNumber = typeNumber;
      }
      makeImpl(false, getBestMaskPattern() );
    };
    return _this;
  };
  qrcode.stringToBytesFuncs = {
    'default' : function(s) {
      var bytes = [];
      for (var i = 0; i < s.length; i += 1) {
        var c = s.charCodeAt(i);
        bytes.push(c & 0xff);
      }
      return bytes;
    }
  };
  qrcode.stringToBytes = qrcode.stringToBytesFuncs['default'];
  var QRMode = {
    MODE_NUMBER :    1 << 0,
    MODE_ALPHA_NUM : 1 << 1,
    MODE_8BIT_BYTE : 1 << 2,
    MODE_KANJI :     1 << 3
  };
  var QRErrorCorrectionLevel = {
    L : 1,
    M : 0,
    Q : 3,
    H : 2
  };
  var QRMaskPattern = {
    PATTERN000 : 0,
    PATTERN001 : 1,
    PATTERN010 : 2,
    PATTERN011 : 3,
    PATTERN100 : 4,
    PATTERN101 : 5,
    PATTERN110 : 6,
    PATTERN111 : 7
  };
  var QRUtil = function() {
    var PATTERN_POSITION_TABLE = [
      [],
      [6, 18],
      [6, 22],
      [6, 26],
      [6, 30],
      [6, 34],
      [6, 22, 38],
      [6, 24, 42],
      [6, 26, 46],
      [6, 28, 50],
      [6, 30, 54],
      [6, 32, 58],
      [6, 34, 62],
      [6, 26, 46, 66],
      [6, 26, 48, 70],
      [6, 26, 50, 74],
      [6, 30, 54, 78],
      [6, 30, 56, 82],
      [6, 30, 58, 86],
      [6, 34, 62, 90],
      [6, 28, 50, 72, 94],
      [6, 26, 50, 74, 98],
      [6, 30, 54, 78, 102],
      [6, 28, 54, 80, 106],
      [6, 32, 58, 84, 110],
      [6, 30, 58, 86, 114],
      [6, 34, 62, 90, 118],
      [6, 26, 50, 74, 98, 122],
      [6, 30, 54, 78, 102, 126],
      [6, 26, 52, 78, 104, 130],
      [6, 30, 56, 82, 108, 134],
      [6, 34, 60, 86, 112, 138],
      [6, 30, 58, 86, 114, 142],
      [6, 34, 62, 90, 118, 146],
      [6, 30, 54, 78, 102, 126, 150],
      [6, 24, 50, 76, 102, 128, 154],
      [6, 28, 54, 80, 106, 132, 158],
      [6, 32, 58, 84, 110, 136, 162],
      [6, 26, 54, 82, 110, 138, 166],
      [6, 30, 58, 86, 114, 142, 170]
    ];
    var G15 = (1 << 10) | (1 << 8) | (1 << 5) | (1 << 4) | (1 << 2) | (1 << 1) | (1 << 0);
    var G18 = (1 << 12) | (1 << 11) | (1 << 10) | (1 << 9) | (1 << 8) | (1 << 5) | (1 << 2) | (1 << 0);
    var G15_MASK = (1 << 14) | (1 << 12) | (1 << 10) | (1 << 4) | (1 << 1);
    var _this = {};
    var getBCHDigit = function(data) {
      var digit = 0;
      while (data != 0) {
        digit += 1;
        data >>>= 1;
      }
      return digit;
    };
    _this.getBCHTypeInfo = function(data) {
      var d = data << 10;
      while (getBCHDigit(d) - getBCHDigit(G15) >= 0) {
        d ^= (G15 << (getBCHDigit(d) - getBCHDigit(G15) ) );
      }
      return ( (data << 10) | d) ^ G15_MASK;
    };
    _this.getBCHTypeNumber = function(data) {
      var d = data << 12;
      while (getBCHDigit(d) - getBCHDigit(G18) >= 0) {
        d ^= (G18 << (getBCHDigit(d) - getBCHDigit(G18) ) );
      }
      return (data << 12) | d;
    };
    _this.getPatternPosition = function(typeNumber) {
      return PATTERN_POSITION_TABLE[typeNumber - 1];
    };
    _this.getMaskFunction = function(maskPattern) {
      switch (maskPattern) {
      case QRMaskPattern.PATTERN000 :
        return function(i, j) { return (i + j) % 2 == 0; };
      case QRMaskPattern.PATTERN001 :
        return function(i, j) { return i % 2 == 0; };
      case QRMaskPattern.PATTERN010 :
        return function(i, j) { return j % 3 == 0; };
      case QRMaskPattern.PATTERN011 :
        return function(i, j) { return (i + j) % 3 == 0; };
      case QRMaskPattern.PATTERN100 :
        return function(i, j) { return (Math.floor(i / 2) + Math.floor(j / 3) ) % 2 == 0; };
      case QRMaskPattern.PATTERN101 :
        return function(i, j) { return (i * j) % 2 + (i * j) % 3 == 0; };
      case QRMaskPattern.PATTERN110 :
        return function(i, j) { return ( (i * j) % 2 + (i * j) % 3) % 2 == 0; };
      case QRMaskPattern.PATTERN111 :
        return function(i, j) { return ( (i * j) % 3 + (i + j) % 2) % 2 == 0; };
      default :
        throw 'bad maskPattern:' + maskPattern;
      }
    };
    _this.getErrorCorrectPolynomial = function(errorCorrectLength) {
      var a = qrPolynomial([1], 0);
      for (var i = 0; i < errorCorrectLength; i += 1) {
        a = a.multiply(qrPolynomial([1, QRMath.gexp(i)], 0) );
      }
      return a;
    };
    _this.getLengthInBits = function(mode, type) {
      if (1 <= type && type < 10) {
        switch(mode) {
        case QRMode.MODE_NUMBER    : return 10;
        case QRMode.MODE_ALPHA_NUM : return 9;
        case QRMode.MODE_8BIT_BYTE : return 8;
        case QRMode.MODE_KANJI     : return 8;
        default :
          throw 'mode:' + mode;
        }
      } else if (type < 27) {
        switch(mode) {
        case QRMode.MODE_NUMBER    : return 12;
        case QRMode.MODE_ALPHA_NUM : return 11;
        case QRMode.MODE_8BIT_BYTE : return 16;
        case QRMode.MODE_KANJI     : return 10;
        default :
          throw 'mode:' + mode;
        }
      } else if (type < 41) {
        switch(mode) {
        case QRMode.MODE_NUMBER    : return 14;
        case QRMode.MODE_ALPHA_NUM : return 13;
        case QRMode.MODE_8BIT_BYTE : return 16;
        case QRMode.MODE_KANJI     : return 12;
        default :
          throw 'mode:' + mode;
        }
      } else {
        throw 'type:' + type;
      }
    };
    _this.getLostPoint = function(qrcode) {
      var moduleCount = qrcode.getModuleCount();
      var lostPoint = 0;
      for (var row = 0; row < moduleCount; row += 1) {
        for (var col = 0; col < moduleCount; col += 1) {
          var sameCount = 0;
          var dark = qrcode.isDark(row, col);
          for (var r = -1; r <= 1; r += 1) {
            if (row + r < 0 || moduleCount <= row + r) {
              continue;
            }
            for (var c = -1; c <= 1; c += 1) {
              if (col + c < 0 || moduleCount <= col + c) {
                continue;
              }
              if (r == 0 && c == 0) {
                continue;
              }
              if (dark == qrcode.isDark(row + r, col + c) ) {
                sameCount += 1;
              }
            }
          }
          if (sameCount > 5) {
            lostPoint += (3 + sameCount - 5);
          }
        }
      };
      for (var row = 0; row < moduleCount - 1; row += 1) {
        for (var col = 0; col < moduleCount - 1; col += 1) {
          var count = 0;
          if (qrcode.isDark(row, col) ) count += 1;
          if (qrcode.isDark(row + 1, col) ) count += 1;
          if (qrcode.isDark(row, col + 1) ) count += 1;
          if (qrcode.isDark(row + 1, col + 1) ) count += 1;
          if (count == 0 || count == 4) {
            lostPoint += 3;
          }
        }
      }
      for (var row = 0; row < moduleCount; row += 1) {
        for (var col = 0; col < moduleCount - 6; col += 1) {
          if (qrcode.isDark(row, col)
              && !qrcode.isDark(row, col + 1)
              &&  qrcode.isDark(row, col + 2)
              &&  qrcode.isDark(row, col + 3)
              &&  qrcode.isDark(row, col + 4)
              && !qrcode.isDark(row, col + 5)
              &&  qrcode.isDark(row, col + 6) ) {
            lostPoint += 40;
          }
        }
      }
      for (var col = 0; col < moduleCount; col += 1) {
        for (var row = 0; row < moduleCount - 6; row += 1) {
          if (qrcode.isDark(row, col)
              && !qrcode.isDark(row + 1, col)
              &&  qrcode.isDark(row + 2, col)
              &&  qrcode.isDark(row + 3, col)
              &&  qrcode.isDark(row + 4, col)
              && !qrcode.isDark(row + 5, col)
              &&  qrcode.isDark(row + 6, col) ) {
            lostPoint += 40;
          }
        }
      }
      var darkCount = 0;
      for (var col = 0; col < moduleCount; col += 1) {
        for (var row = 0; row < moduleCount; row += 1) {
          if (qrcode.isDark(row, col) ) {
            darkCount += 1;
          }
        }
      }
      var ratio = Math.abs(100 * darkCount / moduleCount / moduleCount - 50) / 5;
      lostPoint += ratio * 10;
      return lostPoint;
    };
    return _this;
  }();
  var QRMath = function() {
    var EXP_TABLE = new Array(256);
    var LOG_TABLE = new Array(256);
    for (var i = 0; i < 8; i += 1) {
      EXP_TABLE[i] = 1 << i;
    }
    for (var i = 8; i < 256; i += 1) {
      EXP_TABLE[i] = EXP_TABLE[i - 4]
        ^ EXP_TABLE[i - 5]
        ^ EXP_TABLE[i - 6]
        ^ EXP_TABLE[i - 8];
    }
    for (var i = 0; i < 255; i += 1) {
      LOG_TABLE[EXP_TABLE[i] ] = i;
    }
    var _this = {};
    _this.glog = function(n) {
      if (n < 1) {
        throw 'glog(' + n + ')';
      }
      return LOG_TABLE[n];
    };
    _this.gexp = function(n) {
      while (n < 0) {
        n += 255;
      }
      while (n >= 256) {
        n -= 255;
      }
      return EXP_TABLE[n];
    };
    return _this;
  }();
  function qrPolynomial(num, shift) {
    if (typeof num.length == 'undefined') {
      throw num.length + '/' + shift;
    }
    var _num = function() {
      var offset = 0;
      while (offset < num.length && num[offset] == 0) {
        offset += 1;
      }
      var _num = new Array(num.length - offset + shift);
      for (var i = 0; i < num.length - offset; i += 1) {
        _num[i] = num[i + offset];
      }
      return _num;
    }();
    var _this = {};
    _this.getAt = function(index) {
      return _num[index];
    };
    _this.getLength = function() {
      return _num.length;
    };
    _this.multiply = function(e) {
      var num = new Array(_this.getLength() + e.getLength() - 1);
      for (var i = 0; i < _this.getLength(); i += 1) {
        for (var j = 0; j < e.getLength(); j += 1) {
          num[i + j] ^= QRMath.gexp(QRMath.glog(_this.getAt(i) ) + QRMath.glog(e.getAt(j) ) );
        }
      }
      return qrPolynomial(num, 0);
    };
    _this.mod = function(e) {
      if (_this.getLength() - e.getLength() < 0) {
        return _this;
      }
      var ratio = QRMath.glog(_this.getAt(0) ) - QRMath.glog(e.getAt(0) );
      var num = new Array(_this.getLength() );
      for (var i = 0; i < _this.getLength(); i += 1) {
        num[i] = _this.getAt(i);
      }
      for (var i = 0; i < e.getLength(); i += 1) {
        num[i] ^= QRMath.gexp(QRMath.glog(e.getAt(i) ) + ratio);
      }
      return qrPolynomial(num, 0).mod(e);
    };
    return _this;
  };
  var QRRSBlock = function() {
    var RS_BLOCK_TABLE = [
      [1, 26, 19],
      [1, 26, 16],
      [1, 26, 13],
      [1, 26, 9],
      [1, 44, 34],
      [1, 44, 28],
      [1, 44, 22],
      [1, 44, 16],
      [1, 70, 55],
      [1, 70, 44],
      [2, 35, 17],
      [2, 35, 13],
      [1, 100, 80],
      [2, 50, 32],
      [2, 50, 24],
      [4, 25, 9],
      [1, 134, 108],
      [2, 67, 43],
      [2, 33, 15, 2, 34, 16],
      [2, 33, 11, 2, 34, 12],
      [2, 86, 68],
      [4, 43, 27],
      [4, 43, 19],
      [4, 43, 15],
      [2, 98, 78],
      [4, 49, 31],
      [2, 32, 14, 4, 33, 15],
      [4, 39, 13, 1, 40, 14],
      [2, 121, 97],
      [2, 60, 38, 2, 61, 39],
      [4, 40, 18, 2, 41, 19],
      [4, 40, 14, 2, 41, 15],
      [2, 146, 116],
      [3, 58, 36, 2, 59, 37],
      [4, 36, 16, 4, 37, 17],
      [4, 36, 12, 4, 37, 13],
      [2, 86, 68, 2, 87, 69],
      [4, 69, 43, 1, 70, 44],
      [6, 43, 19, 2, 44, 20],
      [6, 43, 15, 2, 44, 16],
      [4, 101, 81],
      [1, 80, 50, 4, 81, 51],
      [4, 50, 22, 4, 51, 23],
      [3, 36, 12, 8, 37, 13],
      [2, 116, 92, 2, 117, 93],
      [6, 58, 36, 2, 59, 37],
      [4, 46, 20, 6, 47, 21],
      [7, 42, 14, 4, 43, 15],
      [4, 133, 107],
      [8, 59, 37, 1, 60, 38],
      [8, 44, 20, 4, 45, 21],
      [12, 33, 11, 4, 34, 12],
      [3, 145, 115, 1, 146, 116],
      [4, 64, 40, 5, 65, 41],
      [11, 36, 16, 5, 37, 17],
      [11, 36, 12, 5, 37, 13],
      [5, 109, 87, 1, 110, 88],
      [5, 65, 41, 5, 66, 42],
      [5, 54, 24, 7, 55, 25],
      [11, 36, 12, 7, 37, 13],
      [5, 122, 98, 1, 123, 99],
      [7, 73, 45, 3, 74, 46],
      [15, 43, 19, 2, 44, 20],
      [3, 45, 15, 13, 46, 16],
      [1, 135, 107, 5, 136, 108],
      [10, 74, 46, 1, 75, 47],
      [1, 50, 22, 15, 51, 23],
      [2, 42, 14, 17, 43, 15],
      [5, 150, 120, 1, 151, 121],
      [9, 69, 43, 4, 70, 44],
      [17, 50, 22, 1, 51, 23],
      [2, 42, 14, 19, 43, 15],
      [3, 141, 113, 4, 142, 114],
      [3, 70, 44, 11, 71, 45],
      [17, 47, 21, 4, 48, 22],
      [9, 39, 13, 16, 40, 14],
      [3, 135, 107, 5, 136, 108],
      [3, 67, 41, 13, 68, 42],
      [15, 54, 24, 5, 55, 25],
      [15, 43, 15, 10, 44, 16],
      [4, 144, 116, 4, 145, 117],
      [17, 68, 42],
      [17, 50, 22, 6, 51, 23],
      [19, 46, 16, 6, 47, 17],
      [2, 139, 111, 7, 140, 112],
      [17, 74, 46],
      [7, 54, 24, 16, 55, 25],
      [34, 37, 13],
      [4, 151, 121, 5, 152, 122],
      [4, 75, 47, 14, 76, 48],
      [11, 54, 24, 14, 55, 25],
      [16, 45, 15, 14, 46, 16],
      [6, 147, 117, 4, 148, 118],
      [6, 73, 45, 14, 74, 46],
      [11, 54, 24, 16, 55, 25],
      [30, 46, 16, 2, 47, 17],
      [8, 132, 106, 4, 133, 107],
      [8, 75, 47, 13, 76, 48],
      [7, 54, 24, 22, 55, 25],
      [22, 45, 15, 13, 46, 16],
      [10, 142, 114, 2, 143, 115],
      [19, 74, 46, 4, 75, 47],
      [28, 50, 22, 6, 51, 23],
      [33, 46, 16, 4, 47, 17],
      [8, 152, 122, 4, 153, 123],
      [22, 73, 45, 3, 74, 46],
      [8, 53, 23, 26, 54, 24],
      [12, 45, 15, 28, 46, 16],
      [3, 147, 117, 10, 148, 118],
      [3, 73, 45, 23, 74, 46],
      [4, 54, 24, 31, 55, 25],
      [11, 45, 15, 31, 46, 16],
      [7, 146, 116, 7, 147, 117],
      [21, 73, 45, 7, 74, 46],
      [1, 53, 23, 37, 54, 24],
      [19, 45, 15, 26, 46, 16],
      [5, 145, 115, 10, 146, 116],
      [19, 75, 47, 10, 76, 48],
      [15, 54, 24, 25, 55, 25],
      [23, 45, 15, 25, 46, 16],
      [13, 145, 115, 3, 146, 116],
      [2, 74, 46, 29, 75, 47],
      [42, 54, 24, 1, 55, 25],
      [23, 45, 15, 28, 46, 16],
      [17, 145, 115],
      [10, 74, 46, 23, 75, 47],
      [10, 54, 24, 35, 55, 25],
      [19, 45, 15, 35, 46, 16],
      [17, 145, 115, 1, 146, 116],
      [14, 74, 46, 21, 75, 47],
      [29, 54, 24, 19, 55, 25],
      [11, 45, 15, 46, 46, 16],
      [13, 145, 115, 6, 146, 116],
      [14, 74, 46, 23, 75, 47],
      [44, 54, 24, 7, 55, 25],
      [59, 46, 16, 1, 47, 17],
      [12, 151, 121, 7, 152, 122],
      [12, 75, 47, 26, 76, 48],
      [39, 54, 24, 14, 55, 25],
      [22, 45, 15, 41, 46, 16],
      [6, 151, 121, 14, 152, 122],
      [6, 75, 47, 34, 76, 48],
      [46, 54, 24, 10, 55, 25],
      [2, 45, 15, 64, 46, 16],
      [17, 152, 122, 4, 153, 123],
      [29, 74, 46, 14, 75, 47],
      [49, 54, 24, 10, 55, 25],
      [24, 45, 15, 46, 46, 16],
      [4, 152, 122, 18, 153, 123],
      [13, 74, 46, 32, 75, 47],
      [48, 54, 24, 14, 55, 25],
      [42, 45, 15, 32, 46, 16],
      [20, 147, 117, 4, 148, 118],
      [40, 75, 47, 7, 76, 48],
      [43, 54, 24, 22, 55, 25],
      [10, 45, 15, 67, 46, 16],
      [19, 148, 118, 6, 149, 119],
      [18, 75, 47, 31, 76, 48],
      [34, 54, 24, 34, 55, 25],
      [20, 45, 15, 61, 46, 16]
    ];
    var qrRSBlock = function(totalCount, dataCount) {
      var _this = {};
      _this.totalCount = totalCount;
      _this.dataCount = dataCount;
      return _this;
    };
    var _this = {};
    var getRsBlockTable = function(typeNumber, errorCorrectionLevel) {
      switch(errorCorrectionLevel) {
      case QRErrorCorrectionLevel.L :
        return RS_BLOCK_TABLE[(typeNumber - 1) * 4 + 0];
      case QRErrorCorrectionLevel.M :
        return RS_BLOCK_TABLE[(typeNumber - 1) * 4 + 1];
      case QRErrorCorrectionLevel.Q :
        return RS_BLOCK_TABLE[(typeNumber - 1) * 4 + 2];
      case QRErrorCorrectionLevel.H :
        return RS_BLOCK_TABLE[(typeNumber - 1) * 4 + 3];
      default :
        return undefined;
      }
    };
    _this.getRSBlocks = function(typeNumber, errorCorrectionLevel) {
      var rsBlock = getRsBlockTable(typeNumber, errorCorrectionLevel);
      if (typeof rsBlock == 'undefined') {
        throw 'bad rs block @ typeNumber:' + typeNumber +
            '/errorCorrectionLevel:' + errorCorrectionLevel;
      }
      var length = rsBlock.length / 3;
      var list = [];
      for (var i = 0; i < length; i += 1) {
        var count = rsBlock[i * 3 + 0];
        var totalCount = rsBlock[i * 3 + 1];
        var dataCount = rsBlock[i * 3 + 2];
        for (var j = 0; j < count; j += 1) {
          list.push(qrRSBlock(totalCount, dataCount) );
        }
      }
      return list;
    };
    return _this;
  }();
  var qrBitBuffer = function() {
    var _buffer = [];
    var _length = 0;
    var _this = {};
    _this.getBuffer = function() {
      return _buffer;
    };
    _this.getAt = function(index) {
      var bufIndex = Math.floor(index / 8);
      return ( (_buffer[bufIndex] >>> (7 - index % 8) ) & 1) == 1;
    };
    _this.put = function(num, length) {
      for (var i = 0; i < length; i += 1) {
        _this.putBit( ( (num >>> (length - i - 1) ) & 1) == 1);
      }
    };
    _this.getLengthInBits = function() {
      return _length;
    };
    _this.putBit = function(bit) {
      var bufIndex = Math.floor(_length / 8);
      if (_buffer.length <= bufIndex) {
        _buffer.push(0);
      }
      if (bit) {
        _buffer[bufIndex] |= (0x80 >>> (_length % 8) );
      }
      _length += 1;
    };
    return _this;
  };
  var qr8BitByte = function(data) {
    var _mode = QRMode.MODE_8BIT_BYTE;
    var _data = data;
    var _bytes = qrcode.stringToBytes(data);
    var _this = {};
    _this.getMode = function() {
      return _mode;
    };
    _this.getLength = function(buffer) {
      return _bytes.length;
    };
    _this.write = function(buffer) {
      for (var i = 0; i < _bytes.length; i += 1) {
        buffer.put(_bytes[i], 8);
      }
    };
    return _this;
  };
    return qrcode;
  })();

  // PCの注文画面から、iPhoneの「宅急便をスマホで送る」へ渡すためのQRコード。
  // 中身は注文ID・配送IDと内容品だけ。氏名・住所・電話番号は入れない。
  // 注文画面のURL（/seller/shops/*/orders/*）はiPhoneでメルカリアプリが開く（ユニバーサルリンク、2026-12-05 apple-app-site-association で確認）。
  // そのためQRはアプリの対象外の注文一覧（/seller/shops/<ショップ>/orders）を開き、一覧からSafariのまま注文画面へ移る。
  const SP_HASH = 'fcsp';
  const SP_REST = /^[A-Za-z0-9_-]+(?:\/shippings\/[A-Za-z0-9_-]+)?$/;
  function spHandoffUrl(pageUrl, item) {
    const url = new URL(pageUrl);
    const route = orderRoute(url.pathname);
    const rest = route ? route.orderId + (route.shippingId ? '/shippings/' + route.shippingId : '') : '';
    if (!SP_REST.test(rest)) throw new Error('注文画面を開き直してください。');
    return url.origin + '/seller/shops/' + route.shopId + '/orders#' + SP_HASH + '=' + encodeURIComponent(String(item || '').trim()) + '&to=' + rest;
  }
  // QRの中身。safari なら x-safari-https:// にして、iPhoneの既定のブラウザやアプリではなくSafariで開かせる
  // （Userscriptsが動くのはSafariだけ）。Appleの公式文書には無く、iOS 17以降で使えるという報告に基づく（2026-12-05 調べ）。
  function spQrText(pageUrl, item, safari) {
    const url = spHandoffUrl(pageUrl, item);
    return safari ? 'x-safari-' + url : url;
  }
  function spItem(text) {
    let item;
    try { item = decodeURIComponent(text); } catch (_) { return null; }
    return /[\r\n\t]/.test(item) || [...item].length > 17 ? null : item;
  }
  // 注文一覧で開いたURLの #fcsp=内容品&to=注文ID[/shippings/配送ID] を読む。形式が違えば null。
  function spHandoffLink(hash) {
    const match = new RegExp('^#' + SP_HASH + '=([^&]*)&to=([^&]*)$').exec(String(hash || ''));
    if (!match || !SP_REST.test(match[2])) return null;
    const item = spItem(match[1]);
    return item === null ? null : { item, rest: match[2] };
  }
  // 一覧から移った注文画面の #fcsp=内容品 を読む。形式が違えば null（内容品は空でもよい）。
  function spHandoffItem(hash) {
    const match = new RegExp('^#' + SP_HASH + '=([^&]*)$').exec(String(hash || ''));
    return match ? spItem(match[1]) : null;
  }
  // QRコードの白黒の並び（行ごとの文字列、1＝黒）。誤り訂正は画面の読み取りに強いM。
  function qrRows(text) {
    const q = qrcode(0, 'M');
    q.addData(String(text));
    q.make();
    const n = q.getModuleCount();
    return Array.from({ length: n }, (_, r) => Array.from({ length: n }, (_, c) => q.isDark(r, c) ? '1' : '0').join(''));
  }
  const core = { VERSION, UPDATE_URL, isNewerVersion, userscriptVersion, updatePlan, TTL, orderRoute, sjisLength, splitAddress, parseRecipient, prepareRecipient, validTransfer, tokenFromHash, listRecipient,
    splitName, normalizePhone, yamatoDeliveryDefault, prepareYamato, yamatoRest, pickBlock, candidateHeader, candidateText, chomeDigits, PREF_RE, yamatoPcPage, yamatoStep, spNextStep, itemCategory, SP_HOME_RE, isPhone, yamatoSite, c2Phone, spHandoffUrl, spQrText, spHandoffLink, spHandoffItem, qrRows };
  if (typeof module === 'object' && module.exports) module.exports = core;
  if (typeof document === 'undefined') return;

  function el(tag, text, parent, attrs = {}) {
    const node = document.createElement(tag);
    if (text) node.textContent = text;
    for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
    if (parent) parent.append(node);
    return node;
  }
  function panel(anchor, title = '📦 クリックポスト／ヤマトへ入力') {
    const host = el('section', '', null, { id: HOST_ID });
    const root = host.attachShadow({ mode: 'open' });
    el('style', `
      :host{display:block;margin:16px 0;font:14px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;color:#1b3531}
      *{box-sizing:border-box}.panel{padding:16px 18px;border:1px solid #b9d7ce;border-radius:12px;background:#f3faf7}
      header{display:flex;gap:12px;align-items:center;justify-content:space-between}h2{font-size:16px;margin:0}.version{font-size:12px;white-space:nowrap;color:#49665b}
      .recipient{white-space:pre-wrap;margin:10px 0;overflow-wrap:anywhere}.note{font-size:12px;color:#52645d;margin:8px 0}
      input{font-family:inherit;font-size:14px;padding:8px;border:1px solid #b4c8bf;border-radius:6px;width:100%;background:#fff;color:#1b3531}
      label{display:block;font-size:12px;margin:10px 0}.actions{display:flex;flex-wrap:wrap;gap:8px;margin:12px 0 0}
      button{font-family:inherit;font-size:13px;border:1px solid #afc8bc;border-radius:6px;padding:9px 12px;cursor:pointer;background:#fff;color:#20503b}
      button.primary{background:#176743;color:#fff;border-color:#176743}button:hover{filter:brightness(.96)}button:disabled{opacity:.5;cursor:not-allowed}
      .status{font-size:12px;white-space:pre-wrap;margin-top:10px}.error{color:#a02c1f}.order{font-size:11px;overflow-wrap:anywhere;color:#52645d}
    `, root);
    const box = el('div', '', root, { class: 'panel' });
    const head = el('header', '', box);
    el('h2', title, head);
    el('span', 'v' + VERSION, head, { class: 'version' });
    const status = el('div', '', box, { class: 'status', role: 'status', 'aria-live': 'polite' });
    const report = (text, error = false) => { status.textContent = text; status.className = 'status' + (error ? ' error' : ''); };
    if (anchor) anchor.after(host); else document.body.prepend(host);
    return { host, root, box, report };
  }
  const newToken = () => [...crypto.getRandomValues(new Uint8Array(16))].map(x => x.toString(16).padStart(2, '0')).join('');
  const yamatoUrl = (site, token) => ({ sp: YAMATO_SP_URL, c2: YAMATO_C2_URL }[site] || YAMATO_PC_URL) + '#fcyamato=' + token;
  const yamatoOpened = site => ({
    sp: 'ヤマト「スマホで送る」（持込）を開きました。荷物設定（品名は自動入力）→お届け先「直接住所を入力する」で宛先を入力します。',
    c2: 'ヤマト「自宅で送り状発行（C2）」（持込）を開きました。「発払い」の「宅急便」の入力画面で宛先を入力します。登録後、送り状をカラー印刷（A4普通紙2枚）して営業所・コンビニへ持ち込みます。宅急便コンパクトはC2では使えないため「ヤマト集荷」を使ってください。',
  }[site] || 'ヤマト「Webで集荷申し込み」を開きました。サービス・集荷日時を選び、送り状「こちらから入力する」→「お届け先を設定する」で宛先を入力します。');
  // PC用の拡張機能「ヤマト「スマホで送る」PC入力」（sp-send-pc）が入っているかを、版番号の返事だけで確かめる（入っていなければ ''）
  const SP_PC_MISSING = 'PC用の拡張機能「ヤマト「スマホで送る」PC入力」が見つかりません。READMEの手順でChromeに入れてから押してください（入れないとヤマトの「PCではご利用いただけません」の画面になります）。';
  const SP_PC_OPENED = 'ヤマト「宅急便をスマホで送る」をPC（スマホとして表示）で開きました。荷物設定（品名は自動入力）→お届け先「直接住所を入力する」で宛先を入力します。できた2次元コードは、iPhoneでクロネコメンバーズにログインし［作成した送り状を見る］から表示できます。';
  function spSendPcVersion(timeout = 800) {
    return new Promise(resolve => {
      let timer;
      const onMessage = event => { if (event.origin === location.origin && event.data?.type === 'fc-sp-send-pc-pong') done(String(event.data.version || '?')); };
      const done = version => { clearTimeout(timer); window.removeEventListener('message', onMessage); resolve(version); };
      timer = setTimeout(() => done(''), timeout);
      window.addEventListener('message', onMessage);
      window.postMessage({ type: 'fc-sp-send-pc-ping' }, location.origin);
    });
  }
  function action(title, parent, handler, primary = false) {
    const button = el('button', title, parent, { type: 'button', class: primary ? 'primary' : '' });
    button.addEventListener('click', handler);
    return button;
  }
  const labelsIn = (root, label) => [...root.querySelectorAll('p,dt,th,label,span')].filter(node =>
    !node.closest('#' + HOST_ID) && node.textContent.trim() === label);
  function valueBeside(label) {
    let node = label;
    for (let depth = 0; depth < 5 && node.parentElement; depth++) {
      const parent = node.parentElement;
      const value = [...parent.children].filter(peer => peer !== node).map(peer => peer.innerText || '').join('\n').trim();
      if (value) return value;
      node = parent;
    }
    return '';
  }
  // 宛先の氏名は「配送先住所」と同じまとまりにある「氏名」だけを読む。
  // らくらくメルカリ便などの集荷画面は「集荷用情報」に出品者自身の氏名・発送元住所しかないため、読まない。
  function readRecipientFields() {
    const addresses = labelsIn(document, '配送先住所');
    if (addresses.length !== 1) return { name: '', address: '' };
    const address = valueBeside(addresses[0]);
    for (let scope = addresses[0].parentElement; scope && scope !== document.body; scope = scope.parentElement) {
      if (labelsIn(scope, '発送元住所').length) break;
      const names = labelsIn(scope, '氏名');
      if (names.length === 1) {
        // 同じまとまり（氏名・配送先住所・電話番号）の電話番号だけを読む。出品者の連絡先は読まない。
        const tels = labelsIn(scope, '電話番号');
        return { name: valueBeside(names[0]), address, phone: tels.length === 1 ? valueBeside(tels[0]) : '' };
      }
      if (names.length > 1) break;
    }
    return { name: '', address };
  }
  const isAnonymousPage = () => !labelsIn(document, '配送先住所').length &&
    /らくらくメルカリ便|ゆうゆうメルカリ便|匿名配送|集荷用情報|発送元住所/.test(document.querySelector('main')?.innerText || document.body.innerText);

  // 注文画面から購入者ニックネームを拾う（「購入者」見出しの近くにある短いテキスト）
  function readNickname() {
    const els = [...document.querySelectorAll('h1,h2,h3,div,span,p,td,th')].filter(n => n.children.length === 0);
    const head = els.find(n => n.textContent.trim() === '購入者');
    if (!head) return '';
    const scope = head.closest('section,div') || document.body;
    const cand = [...scope.querySelectorAll('a,span,div,p')].map(n => n.textContent.trim())
      .filter(t => t && t.length <= 30 && !/購入者|氏名|配送先|住所|電話|〒|様|さま/.test(t));
    return cand[0] || '';
  }
  function readOrder() {
    const fields = readRecipientFields();
    const recipient = parseRecipient(fields.name, fields.address);
    const names = [...document.querySelectorAll('img[alt]')].map(img => img.alt).filter(name => name && !/^(avatar|logo|Monica)$/i.test(name));
    const qtyLine = (document.body ? document.body.innerText : '').split('\n').map(s => s.trim()).find(s => /^数量[:：]?\s*\d+$/.test(s));
    const qtyM = qtyLine ? qtyLine.match(/(\d+)/) : null;
    return { ...recipient, nick: readNickname(), phone: normalizePhone(fields.phone), route: orderRoute(location.pathname), product: names.find(n => /mellojoy|メロジョイ|スフレ|クッキークラブ|もこもこ|クリームわん|ミルクパフ|ドリアン|ショートケーキ|抹茶アイス|トースト|メロイア|極み/i.test(n)) || names[0] || '', qty: qtyM ? Math.min(9, parseInt(qtyM[1], 10)) : 1, anonymous: isAnonymousPage() };
  }
  const keyOf = route => route ? [route.shopId, route.orderId, route.shippingId].join('/') : '';
  const printOf = order => JSON.stringify([order.name, order.postal, order.address, order.phone || '', order.product]);
  function cleanupTransfers() {
    for (const key of store.keys()) {
      if (key.startsWith(PREFIX) && !validTransfer(store.get(key))) store.remove(key);
    }
  }

  function startSource() {
    let mounted;
    let key = '';
    let fingerprint = '';
    let hasSeenOrder = false;
    let uncertain = false;
    let pending = false; // 見出しだけ先に出て、宛先がまだ表示されていない
    let seen = null; // 採用した注文の内容（読み込み途中は空）
    let settlePrint = '';
    let settleAt = 0;
    let autoItem = '';
    let recipient;
    let item;
    let send;
    let sendPickup;
    let sendDropoff;
    let sendQr;
    let sendSpPc;
    let qrBox;
    let lastSent = '';
    const phone = isPhone(navigator.userAgent);
    // PCのQRコードから開いた注文画面（#fcsp=内容品）。読んだらURLから消す（宛先はもともと入っていない）。
    let handoff = spHandoffItem(location.hash);
    if (location.hash.startsWith('#' + SP_HASH + '=')) history.replaceState(history.state, '', location.pathname + location.search);
    if (!phone) handoff = null; // PCで開いた場合は何もしない
    const setDisabled = value => {
      send.disabled = sendPickup.disabled = sendDropoff.disabled = value;
      if (sendQr) sendQr.disabled = value;
      if (sendSpPc) sendSpPc.disabled = value;
      if (value && qrBox) { qrBox.hidden = true; qrBox.replaceChildren(); }
    };
    // QRコードをSVGで描く（白い余白4マス込み）
    function qrSvg(text) {
      const rows = qrRows(text);
      const margin = 4;
      const size = rows.length + margin * 2;
      const ns = 'http://www.w3.org/2000/svg';
      const svg = document.createElementNS(ns, 'svg');
      svg.setAttribute('viewBox', `0 0 ${size} ${size}`);
      svg.setAttribute('shape-rendering', 'crispEdges');
      svg.setAttribute('role', 'img');
      svg.setAttribute('aria-label', 'iPhoneで読み取るQRコード');
      const bg = document.createElementNS(ns, 'rect');
      bg.setAttribute('width', size); bg.setAttribute('height', size); bg.setAttribute('fill', '#fff');
      const path = document.createElementNS(ns, 'path');
      let d = '';
      rows.forEach((row, r) => { for (let c = 0; c < row.length; c++) if (row[c] === '1') d += `M${c + margin},${r + margin}h1v1h-1z`; });
      path.setAttribute('d', d); path.setAttribute('fill', '#000');
      svg.append(bg, path);
      return svg;
    }
    function display(order) {
      const anonymous = order.anonymous && !order.address;
      if (!uncertain && !pending && !anonymous) saveOrderSnapshot(order);
      recipient.textContent = anonymous ? '宛先なし（匿名配送）'
        : `〒${order.postal || '未取得'}\n${order.address || '住所未取得'}\n${order.name || '氏名未取得'} 様${order.phone ? '\n電話 ' + order.phone : ''}`;
      setDisabled(uncertain || pending || anonymous || !order.name || !order.postal || !order.address);
      mounted.report(uncertain ? '注文切替中です。読み込み後に「宛先を再読取」を押してください。'
        : anonymous ? 'この注文はらくらくメルカリ便などの匿名配送です。購入者の住所は表示されないため、自動入力は使えません。この画面の送り状・集荷の案内どおりに発送してください。'
        : pending ? '宛先の表示を待っています。表示されると自動で読み込みます。しばらく変わらない場合は「宛先を再読取」を押してください。'
        : '宛先を確認してから自動入力ボタンを押してください。', uncertain || anonymous);
    }
    const isBlank = order => !order.name && !order.address;
    const isComplete = order => !!(order.name && order.postal && order.address);
    function render() {
      const order = readOrder();
      const nextKey = keyOf(order.route);
      if (!nextKey || !document.querySelector('h1')) {
        mounted?.host.remove(); mounted = null; key = ''; return;
      }
      const print = printOf(order);
      const switched = nextKey !== key;
      const before = `${pending}/${uncertain}`;
      let adopt = false;
      if (switched) {
        // URLだけ・商品だけ先に更新されるSPAでも旧宛先を引き継がない。宛先が空なら旧宛先は残っていないので、表示を待つ。
        pending = isBlank(order) || (!hasSeenOrder && !isComplete(order));
        uncertain = hasSeenOrder && !pending;
        hasSeenOrder = true;
        key = nextKey; fingerprint = print; seen = order; lastSent = ''; settlePrint = '';
      } else if (isBlank(order)) {
        pending = true; uncertain = false; fingerprint = print; seen = order; settlePrint = '';
      } else if (pending || (!uncertain && !seen.product && printOf({ ...order, product: '' }) === fingerprint && print !== fingerprint)) {
        // この注文のURLのまま空から表示された宛先（または後から出た商品名）。0.5秒変わらなければ採用する。
        if (settlePrint !== print) { settlePrint = print; settleAt = Date.now(); }
        if (isComplete(order) && Date.now() - settleAt >= 500) {
          adopt = true; pending = false; fingerprint = print; seen = order; settlePrint = '';
        } else if (isComplete(order)) setTimeout(render, 520);
      } else if (print !== fingerprint) uncertain = true;
      if (switched || adopt || !mounted?.host.isConnected) {
        const typed = !switched && item && item.value !== autoItem ? item.value : null; // 手で直した内容品は残す
        mounted?.host.remove();
        let anchor = [...document.querySelectorAll('p')].find(node => node.textContent.trim() === '氏名');
        while (anchor && !anchor.querySelector?.('h2')) anchor = anchor.parentElement;
        if (!anchor || anchor === document.body || anchor.tagName === 'HTML') anchor = document.querySelector('h1');
        mounted = panel(anchor);
        el('div', '注文 ' + order.route.orderId, mounted.box, { class: 'order' });
        recipient = el('div', '', mounted.box, { class: 'recipient' });
        const label = el('label', '内容品・品名（全角15文字まで。商品名から大項目を自動で入れます）', mounted.box);
        item = el('input', '', label, { type: 'text', 'aria-label': '内容品', autocomplete: 'off', placeholder: '例：玩具、家電、スポーツ用品、アパレル' });
        autoItem = itemCategory(order.product);
        item.value = typed ?? autoItem;
        const actions = el('div', '', mounted.box, { class: 'actions' });
        // carrier：'clickpost' か、ヤマトの 'pickup'（集荷）／'dropoff'（持込）／'spsend'（PCでスマホで送る。拡張機能が必要）
        const sendTo = carrier => async () => {
          try {
            const current = readOrder();
            if (uncertain || keyOf(current.route) !== key || printOf(current) !== fingerprint) throw new Error('注文の表示が変わりました。「宛先を再読取」で確認してください。');
            const yamato = carrier !== 'clickpost';
            const site = yamato ? (carrier === 'spsend' ? 'sp' : yamatoSite(carrier, navigator.userAgent)) : '';
            const data = yamato ? prepareYamato({ ...current, item: item.value }) : prepareRecipient({ ...current, item: item.value });
            if (carrier === 'spsend' && !(await spSendPcVersion())) throw new Error(SP_PC_MISSING);
            if (lastSent && !window.confirm('この画面から入力先を開いています。もう一度開きますか？二重申込にご注意ください。')) return;
            const token = newToken();
            lastSent = token;
            const opened = await openTransfer(token, { version: 1, ...data, ...(yamato ? { carrier: 'yamato', site } : {}), orderId: current.route.orderId, created: Date.now() },
              yamato ? yamatoUrl(site, token) : undefined);
            if (!opened) { lastSent = ''; store.remove(PREFIX + token); throw new Error('入力先を開けませんでした。再度お試しください。'); }
            setTimeout(() => store.remove(PREFIX + token), TTL + 1000);
            mounted.report(yamato ? (carrier === 'spsend' ? SP_PC_OPENED : yamatoOpened(site)) : 'クリックポストを開きました。ログインが必要な場合は、ログイン後に戻ってもう一度押してください。');
          } catch (error) { mounted.report(error.message, true); }
        };
        send = action('クリックポストに自動入力 ↗', actions, sendTo('clickpost'), true);
        sendPickup = action('ヤマト集荷に自動入力 ↗', actions, sendTo('pickup'), true);
        sendDropoff = action(phone ? 'ヤマト持込（スマホで送る）↗' : 'ヤマト持込（C2で印刷）↗', actions, sendTo('dropoff'), true);
        sendQr = null;
        sendSpPc = null;
        qrBox = null;
        if (!phone) {
          // PCでも、拡張機能でsp-sendだけスマホとして開けば「宅急便をスマホで送る」に入力できる（ヤマトの公式の対応環境ではない）
          sendSpPc = action('スマホで送る（PCで入力）↗', actions, sendTo('spsend'), true);
          // 「宅急便をスマホで送る」はPCでは使えないため、この注文画面をiPhoneで開くQRコードを出す。
          el('style', `.qr{margin:12px 0 0;padding:12px;background:#fff;border:1px solid #b9d7ce;border-radius:8px;text-align:center}
            .qr svg{width:220px;height:220px;display:block;margin:0 auto 8px}.qr .note{text-align:left}`, mounted.root);
          qrBox = el('div', '', null, { class: 'qr' });
          qrBox.hidden = true;
          let qrSafari = true; // 既定はSafariを指定したQR。開けない機種向けに通常のQRへ切り替えられる
          const showQr = () => {
            try {
              const current = readOrder();
              if (uncertain || keyOf(current.route) !== key || printOf(current) !== fingerprint) throw new Error('注文の表示が変わりました。「宛先を再読取」で確認してください。');
              prepareYamato({ ...current, item: item.value }); // 宛先と内容品（17文字まで）を確かめるだけ
              qrBox.replaceChildren(qrSvg(spQrText(location.href, item.value, qrSafari)));
              el('p', qrSafari
                ? 'Safari指定のQRです。iPhoneのカメラで読み取り、出てきた表示をタップするとSafariで注文一覧が開き、すぐにこの注文画面へ移ります。そこで「ヤマト持込（スマホで送る）」を押すと、「宅急便をスマホで送る」に宛先が入ります。'
                : '通常のQRです。iPhoneのカメラで読み取り、出てきた表示をタップすると注文一覧が開き、すぐにこの注文画面へ移ります。Safari以外（メルカリアプリや別のブラウザ）で開いた場合は、Safari指定のQRに戻してください。', qrBox, { class: 'note' });
              el('p', 'QRに入っているのは注文の番号と内容品だけで、氏名・住所・電話番号は入っていません。', qrBox, { class: 'note' });
              action(qrSafari ? '開けないときは通常のQRに切り替え' : 'Safari指定のQRに戻す', qrBox, () => { qrSafari = !qrSafari; showQr(); });
              action('QRを閉じる', qrBox, () => { qrBox.hidden = true; qrBox.replaceChildren(); });
              qrBox.hidden = false;
              mounted.report(qrSafari ? 'Safari指定のQRコードを表示しました。iPhoneのカメラで読み取ってください。' : '通常のQRコードを表示しました。iPhoneのカメラで読み取ってください。');
            } catch (error) { qrBox.hidden = true; qrBox.replaceChildren(); mounted.report(error.message, true); }
          };
          sendQr = action('スマホで送る（iPhoneへQR）📱', actions, showQr, true);
          // 内容品を変えたら、表示中のQRも作り直す
          item.addEventListener('input', () => { if (!qrBox.hidden) showQr(); });
        }
        action('宛先を再読取', actions, () => {
          try {
            const fresh = readOrder();
            if (keyOf(fresh.route) !== key) { render(); return; }
            if (uncertain && !window.confirm('現在表示中の氏名・住所が、この注文の宛先であることを確認しましたか？')) return;
            fingerprint = printOf(fresh); seen = fresh; uncertain = false; pending = !isComplete(fresh); settlePrint = ''; display(fresh);
            if (pending && !fresh.anonymous) mounted.report('氏名・住所をまだ読み取れません。画面に宛先が表示されているか確認してください。', true);
          } catch (error) { mounted.report('再読取できませんでした: ' + error.message, true); }
        });
        el('p', 'クリックポスト：郵便番号・住所・氏名・敬称「様」・内容品を入力します。「次へ」・支払い・発送通知は操作しません。', mounted.box, { class: 'note' });
        if (qrBox) actions.after(qrBox);
        el('p', phone
          ? 'ヤマト集荷：「Webで集荷申し込み」（ドライバーが自宅へ集荷）。ヤマト持込：「宅急便をスマホで送る」（2次元コードで営業所・コンビニへ）。お届け先を入力するだけで、決定・次へ・申込・支払いは操作しません。'
          : 'ヤマト集荷：「Webで集荷申し込み」（ドライバーが自宅へ集荷）。ヤマト持込：「自宅で送り状発行（C2）」（カラー印刷して営業所・コンビニへ。宅急便コンパクト不可）。スマホで送る（PCで入力）：PC用の拡張機能でsp-sendだけスマホとして開き、PCで入力します（ヤマトの公式の対応環境ではありません）。スマホで送る（iPhoneへQR）：QRコードでこの注文をiPhoneに開きます。お届け先を入力するだけで、決定・登録・申込・支払いは操作しません。', mounted.box, { class: 'note' });
        el('p', '引き継ぎの有効期限は10分です。宛先は入力時に削除し、期限切れデータは次回起動時にも削除します。', mounted.box, { class: 'note' });
        display(order);
        if (handoff !== null && !pending) {
          // PCのQRコードから開いた：内容品を入れ、「ヤマト持込（スマホで送る）」を目立たせる（押すのは本人）
          if (handoff) item.value = handoff;
          handoff = null;
          if (!sendDropoff.disabled) {
            sendDropoff.classList.add('focus');
            el('style', 'button.focus{outline:3px solid #f59e0b;outline-offset:2px}', mounted.root);
            mounted.report('PCのQRコードから開きました。宛先と内容品を確認して「ヤマト持込（スマホで送る）」を押してください。');
            mounted.host.scrollIntoView?.({ block: 'center' });
          }
        }
      } else if (before !== `${pending}/${uncertain}`) {
        if (pending) { display(order); return; }
        setDisabled(true);
        mounted.report('注文の表示が変わりました。「宛先を再読取」で確認してください。', true);
      }
    }
    let timer;
    const schedule = () => { clearTimeout(timer); timer = setTimeout(render, 150); };
    new MutationObserver(schedule).observe(document.body, { childList: true, subtree: true, characterData: true });
    window.addEventListener('popstate', schedule);
    setInterval(() => { if (keyOf(orderRoute(location.pathname)) !== key) schedule(); }, 600);
    render();
  }


  // お届け先一覧は注文リンクの直後に氏名・住所のセルが並ぶ。
  function listRecipient(link) {
    const cell = link.closest('td');
    const nameCell = cell?.nextElementSibling;
    const addressCell = nameCell?.nextElementSibling;
    const phoneCell = addressCell?.nextElementSibling; // 列は 注文番号／氏名／住所／電話番号（2026-11-26 確認）
    return { ...parseRecipient(nameCell?.innerText || '', addressCell?.innerText || ''), phone: normalizePhone(phoneCell?.innerText || '') };
  }
  function startList() {
    let ui;
    let item;
    const openedOrders = new Set();
    function renderList() {
      const listRoute = /^\/seller\/shops\/([^/]+)\/orders\/?$/.exec(location.pathname);
      if (!listRoute) {
        ui?.host.remove(); ui = null;
        for (const node of document.querySelectorAll('[data-fc-clickpost-row]')) node.remove();
        return;
      }
      if (!document.querySelector('h1')) return;
      if (!ui?.host.isConnected) {
        ui = panel(document.querySelector('h1'));
        el('p', '「お届け先」タブの注文ごとに自動入力を開けます。内容品を入力し、対象の注文のボタンを押してください。', ui.box, { class: 'note' });
        const label = el('label', 'この一覧から送る内容品（全角15文字まで）', ui.box);
        item = el('input', '', label, { type: 'text', 'aria-label': '一覧の内容品', placeholder: '例：玩具、家電、スポーツ用品、アパレル', autocomplete: 'off' });
      }
      for (const link of document.querySelectorAll('table a[href]')) {
        const url = new URL(link.href, location.href);
        const route = orderRoute(url.pathname);
        if (url.origin !== location.origin || !route || route.shippingId || route.shopId !== listRoute[1]) continue;
        const row = link.closest('tr');
        const table = link.closest('table');
        const headings = table?.querySelector('tr')?.innerText || '';
        if (!row || !headings.includes('氏名') || !headings.includes('住所')) continue;
        const existing = row.querySelector('[data-fc-clickpost-row]');
        if (existing?.getAttribute('data-fc-clickpost-row') === route.orderId) continue;
        existing?.remove();
        const wrap = el('span', '', link.parentElement, { 'data-fc-clickpost-row': route.orderId, style: 'display:block' });
        const sendTo = carrier => async () => {
          try {
            if (!row.isConnected || location.pathname.replace(/\/$/,'') !== '/seller/shops/' + route.shopId + '/orders') throw new Error('一覧を読み込み直してください。');
            const freshUrl = new URL(link.href, location.href);
            if (freshUrl.pathname !== url.pathname) throw new Error('注文が切り替わりました。一覧を読み込み直してください。');
            const yamato = carrier !== 'clickpost';
            const site = yamato ? yamatoSite(carrier, navigator.userAgent) : '';
            const data = yamato ? prepareYamato({ ...listRecipient(link), item: item.value }) : prepareRecipient({ ...listRecipient(link), item: item.value });
            const sentKey = (yamato ? 'yamato' : carrier) + ':' + route.orderId;
            if (openedOrders.has(sentKey) && !window.confirm('この注文の入力先を開いています。もう一度開きますか？二重申込にご注意ください。')) return;
            const token = newToken();
            openedOrders.add(sentKey);
            const opened = await openTransfer(token, { version: 1, ...data, ...(yamato ? { carrier: 'yamato', site } : {}), orderId: route.orderId, created: Date.now() },
              yamato ? yamatoUrl(site, token) : undefined);
            if (!opened) { openedOrders.delete(sentKey); store.remove(PREFIX + token); throw new Error('入力先を開けませんでした。'); }
            setTimeout(() => store.remove(PREFIX + token), TTL + 1000);
            ui.report(yamato ? yamatoOpened(site) : '選んだ注文の宛先をクリックポストへ引き継ぎました。「次へ」は自動で押しません。');
          } catch (error) { ui.report(error.message, true); }
        };
        const rowStyle = 'display:inline-block;margin:8px 6px 0 0;padding:6px 9px;border:1px solid #176743;border-radius:6px;background:#edf7f2;color:#176743;cursor:pointer';
        action('クリックポストへ入力', wrap, sendTo('clickpost')).setAttribute('style', rowStyle);
        action('ヤマト集荷', wrap, sendTo('pickup')).setAttribute('style', rowStyle);
        action('ヤマト持込', wrap, sendTo('dropoff')).setAttribute('style', rowStyle);
      }
    }
    let timer;
    const schedule = () => { clearTimeout(timer); timer = setTimeout(renderList, 180); };
    new MutationObserver(schedule).observe(document.body, { childList: true, subtree: true });
    window.addEventListener('popstate', schedule);
    let priorPath = location.pathname;
    setInterval(() => { if (location.pathname !== priorPath) { priorPath = location.pathname; schedule(); } }, 600);
    renderList();
  }

  // クリックポストはTurbo Driveで画面を差し替えるため、userscriptは最初の1回しか起動しない。
  // turbo:load と本文要素の差し替え検知で、遷移先ごとに処理を再実行する。
  function startTarget() {
    let lastBody = null;
    let lastPath = '';
    const run = () => {
      if (document.documentElement?.hasAttribute?.('data-turbo-preview')) return; // キャッシュの仮表示には入力しない
      if (document.body === lastBody && location.pathname === lastPath) return;
      lastBody = document.body; lastPath = location.pathname;
      runTarget();
    };
    document.addEventListener?.('turbo:load', run);
    document.addEventListener?.('turbo:before-cache', () => document.querySelector('#' + HOST_ID)?.remove());
    setInterval(run, 500);
    run();
  }
  function targetPanel() {
    document.querySelector('#' + HOST_ID)?.remove();
    const ui = panel(null); // bodyの先頭。PCでは非表示のスマホ用h1の隣には置かない。
    const container = [document.querySelector('#content'), document.querySelector('main')].find(node => node && node.offsetParent !== null);
    if (container) container.prepend(ui.host);
    return ui;
  }
  function runTarget() {
    const token = tokenFromHash(location.hash) || tokenFromHash('#fcship=' + (sessionStorage.getItem(SESSION_KEY) || ''));
    if (!token) return;
    const transfer = store.get(PREFIX + token);
    const ui = targetPanel();
    if (!validTransfer(transfer) || transfer.carrier) {
      store.remove(PREFIX + token);
      sessionStorage.removeItem(SESSION_KEY);
      sessionStorage.removeItem(ATTEMPT_KEY);
      ui.report('期限切れ、または入力済みです。元の注文画面からもう一度開いてください。', true);
      return;
    }
    // ログイン・マイページから公式ボタンへ進んでも、同じタブ内で識別子を保持する。
    sessionStorage.setItem(SESSION_KEY, token);
    if (location.pathname === '/mypage/index') {
      const entry = document.querySelector('input[data-action="click->mypage#visit"][data-url="/packages/new"]');
      if (!entry || entry.value !== '1件申込' || entry.disabled) {
        ui.report('「1件申込」ボタンを見つけられませんでした。公式の「1件申込」を押してください。', true);
        return;
      }
      const page = document.body;
      let retryShown = false;
      const showRetry = message => {
        ui.report(message, true);
        if (!retryShown) { retryShown = true; action('1件申込へ進む', ui.box, proceed, true); }
      };
      function proceed() {
        if (!validTransfer(store.get(PREFIX + token))) { ui.report('期限切れです。注文画面からやり直してください。', true); return; }
        sessionStorage.setItem(ATTEMPT_KEY, token);
        entry.click(); // 申込確定ではなく、公式の空の入力画面を開くだけ。
        // 画面の部品の準備前に押して反応しなかった場合は、手動の再試行を出す。
        setTimeout(() => {
          if (document.body === page && location.pathname === '/mypage/index') showRetry('入力画面が開きませんでした。「1件申込へ進む」か公式の「1件申込」を押してください。');
        }, 2500);
      }
      if (sessionStorage.getItem(ATTEMPT_KEY) !== token) {
        ui.report('公式の「1件申込」から入力画面を開いています。');
        proceed();
      } else {
        showRetry('入力画面への移動が戻されました。もう一度進むか、公式の「1件申込」を押してください。');
      }
      return;
    }
    if (location.pathname !== '/packages/new') {
      ui.report('ログイン後に「1件申込」へ進むと、自動入力を再開します。有効期限は10分です。');
      return;
    }
    let data;
    try { data = prepareRecipient(transfer); } catch (error) { store.remove(PREFIX + token); ui.report(error.message, true); return; }
    el('div', `注文 ${transfer.orderId}\n${data.name} 様 ／ 〒${data.postal}\n${data.address}\n内容品：${data.item}`, ui.box, { class: 'recipient' });
    const selectors = { postal: '#zip', address: '#package_receiver_address', name: '#package_receiver_name', item: '#package_print_title' };
    let consumed = false;
    function fill(overwrite = false) {
      try {
        if (consumed || !validTransfer(store.get(PREFIX + token))) throw new Error('入力済みまたは期限切れです。元の注文画面からやり直してください。');
        const targets = Object.entries(selectors).map(([key, selector]) => [key, document.querySelector(selector)]);
        const honorific = document.querySelector('#package_receiver_honorific');
        if (targets.some(([, field]) => !field || field.disabled || field.readOnly) || !honorific || ![...honorific.options].some(o => o.value === '様')) throw new Error('入力欄を特定できませんでした。「1件申込」を開いてください。');
        if (targets.some(([, field]) => field.value.trim()) && !overwrite) {
          ui.report('入力済みの欄があります。確認後に上書きボタンを押してください。', true);
          action('確認して4項目を上書き入力', ui.box, () => { if (window.confirm('入力中の4項目を、表示中の注文の内容に置き換えますか？')) fill(true); }, true);
          return;
        }
        // 1回限り。入力前に引き継ぎを消し、再読込で再利用させない。
        store.remove(PREFIX + token);
        consumed = true;
        sessionStorage.removeItem(SESSION_KEY);
        sessionStorage.removeItem(ATTEMPT_KEY);
        for (const [key, field] of targets) {
          const prototype = field.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
          Object.getOwnPropertyDescriptor(prototype, 'value').set.call(field, data[key]);
          field.dispatchEvent(new Event('input', { bubbles: true }));
          field.dispatchEvent(new Event('change', { bubbles: true }));
        }
        honorific.value = '様';
        honorific.dispatchEvent(new Event('change', { bubbles: true }));
        if (!targets.every(([key, field]) => field.value === data[key]) || honorific.value !== '様') throw new Error('入力内容が画面側で変更されました。4項目を確認してください。');
        history.replaceState(history.state, '', location.pathname + location.search);
        ui.report('4項目を入力しました。内容を確認してから「次へ」を押してください。申込・支払いは行っていません。');
        // 郵便番号入力後などの遅れた自動補完で変わっても、勝手に再入力しない。
        let userEdited = false;
        for (const [, field] of targets) field.addEventListener('input', event => { if (event.isTrusted) userEdited = true; });
        for (const delay of [300, 1000, 2500]) setTimeout(() => {
          if (!userEdited && !targets.every(([key, field]) => field.value === data[key])) ui.report('画面側の自動補完で入力内容が変わりました。元の宛先と4項目を照合してください。', true);
        }, delay);
      } catch (error) { ui.report(error.message, true); }
    }
    fill();
  }
  // ---- ヤマト（PC：shuka＝Webで集荷申し込み／スマホ：sp-send＝宅急便をスマホで送る） ----
  // 対象はこのツールが開いたタブだけ。お届け先の入力欄を埋めるだけで、決定・次へ・申込は押さない。
  // 引継ぎの入力先がこの画面（site：shuka／sp／c2）か。1.4.0より前の引継ぎ（siteなし）は集荷・スマホで送る用。
  const forSite = (value, site) => value?.carrier === 'yamato' && (value.site ? value.site === site : site !== 'c2');
  const adsearchPending = values => values.filter(value => validTransfer(value) && value.searching && (forSite(value, 'c2') || forSite(value, 'sp')));
  function yamatoToken(site) {
    const fromHash = tokenFromHash(location.hash, 'fcyamato');
    if (fromHash) return fromHash;
    const saved = tokenFromHash('#fcyamato=' + (sessionStorage.getItem(YAMATO_KEY) || ''), 'fcyamato');
    if (saved) return saved;
    // ログイン画面の送信でURLの識別子が消えた場合、この画面向けの有効なヤマト引継ぎが1件だけならそれを使う。
    const pending = store.keys().filter(key => key.startsWith(PREFIX)).filter(key => {
      const value = store.get(key);
      return validTransfer(value) && forSite(value, site);
    });
    return pending.length === 1 ? pending[0].slice(PREFIX.length) : '';
  }
  // 「字・丁目を選択」の候補を、見出しの入った箱の中だけから読む（ページのほかの欄名・選択肢を住所と取り違えないように）。
  // 画面そのものと、同じサイトの枠（iframe）の中を探す。見つからなければ null。
  const CHOME_CLICKABLE = 'a, button, li, label, [onclick], [role="button"], input[type="button"], input[type="submit"]';
  function shownNode(node) {
    if (!node || !node.getClientRects().length) return false;
    return typeof node.checkVisibility === 'function' ? node.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) : true;
  }
  const CHOOSER_HEADING = /^(?:(?:字・)?丁目|町域|大?字)を選択/;
  const KANA_ROW = /^[あかさたなはまやらわ]行$/; // 候補の分け方の見出し（押しても住所は決まらない）
  function chomeChooserIn(doc) {
    const body = doc?.body;
    if (!body) return null;
    const walker = doc.createTreeWalker(body, NodeFilter.SHOW_TEXT);
    let heading = null;
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      // 見出し（「字・丁目を選択してください」「町域を選択してください」）で始まる文字だけ。案内文の途中に出てくる語には反応しない
      if (CHOOSER_HEADING.test(node.nodeValue.normalize('NFKC').trim()) && shownNode(node.parentElement)) { heading = node.parentElement; break; }
    }
    if (!heading) return null;
    for (let box = heading.parentElement, depth = 0; box && box !== body && depth < 8; box = box.parentElement, depth++) {
      const header = candidateHeader(box.innerText);
      if (!header) continue;
      // 「あ行」「た行」などで分けて閉じてある候補（見えていない）も数える（2026-12-08「町域を選択」で、正しい候補が閉じた「た行」の中にあった）
      const items = [...box.querySelectorAll(CHOME_CLICKABLE)].filter(node => !node.contains(heading) && !node.closest('#' + HOST_ID))
        .map(node => [node, candidateText(node.innerText || node.textContent || node.value)]).filter(([, text]) => text && !KANA_ROW.test(text));
      // 同じ文字の入れ子（li の中の a など）は内側だけにする（押すのも内側）
      const inner = items.filter(([node, text]) => !items.some(([other, otherText]) => other !== node && node.contains(other) && squash(otherText) === squash(text)));
      if (inner.length >= 2) return { header, items: inner }; // 候補が2つ以上ある箱（閉じるだけの箱などは除く）
    }
    return null;
  }
  // 画面の中の、見えているボタン・リンク・選択肢のうち、文字（▶などの飾りは除く）が条件に合うもの（入れ子は内側だけ）
  function clickablesByText(test) {
    const items = [...document.querySelectorAll(CHOME_CLICKABLE)].filter(node => !node.closest('#' + HOST_ID) && shownNode(node))
      .map(node => [node, candidateText(node.innerText || node.value)]).filter(([, text]) => text && test(text));
    return items.filter(([node]) => !items.some(([other]) => other !== node && node.contains(other))).map(([node]) => node);
  }
  // チェックボックスの名前（囲む label、label for、すぐ外側の短い文字の順）と、押す場所（label があれば label）
  function checkboxLabel(box) {
    const label = box.closest('label') || (box.id ? document.querySelector(`label[for="${CSS.escape(box.id)}"]`) : null);
    const near = box.parentElement && box.parentElement.innerText.length <= 30 ? box.parentElement.innerText : '';
    return { target: label || box, text: String(label?.innerText || near || box.value || '').normalize('NFKC') };
  }
  // お届け先は「アドレス帳に登録」しない（社長の明示依頼 2026-12-05「発送先は基本的にアドレス上には登録しない」）。
  // 「アドレス帳に登録する」などのチェックが入っていれば1回だけ外し、「登録しない」のチェック・選択肢があれば1回だけ入れる（本人が選び直したらそのまま）。
  // 「登録済みの住所」などの欄には触れない。
  function spNoAddressBook() {
    let changed = false;
    for (const box of document.querySelectorAll('input[type="checkbox"]')) {
      if (box.disabled || box.dataset.fcAddressBook || box.closest('#' + HOST_ID)) continue;
      const { target, text } = checkboxLabel(box);
      if (!/アドレス帳/.test(text)) continue;
      const refuse = /(?:登録|保存)(?:しない|せず)/.test(text);
      const register = !refuse && /(?:登録|保存)(?!済)/.test(text);
      if (!(register && box.checked) && !(refuse && !box.checked)) continue;
      box.dataset.fcAddressBook = '1';
      const addressBookBox = target;
      addressBookBox.click(); // 「アドレス帳に登録する」を外す／「登録しない」を入れる
      changed = true;
    }
    if (/アドレス帳/.test(document.body?.innerText || '')) {
      for (const node of clickablesByText(value => /^(?:アドレス帳に)?(?:登録|保存)しない$/.test(value))) {
        const control = node.control || node.querySelector?.('input');
        if (node.dataset.fcPicked || node.checked || control?.checked) continue;
        node.dataset.fcPicked = '1';
        const noRegister = node;
        noRegister.click(); // 「登録しない」を選ぶ
        changed = true;
      }
    }
    return changed;
  }
  function chomeChooser() {
    const found = chomeChooserIn(document);
    if (found) return found;
    for (const frame of document.querySelectorAll('iframe')) {
      if (!shownNode(frame)) continue;
      let doc = null;
      try { doc = frame.contentDocument; } catch (error) { doc = null; } // 別のサイトの枠は読まない
      const inner = doc && chomeChooserIn(doc);
      if (inner) return inner;
    }
    return null;
  }
  // 番地が欄の文字数を超えるとき、「12-4-6」の最後の区切り以降を「号」へ分ける（番地は5文字まで）。
  // 分けても収まらなければnull（手入力に回す）。
  function splitBanchi(banchi, limit, goLimit) {
    if ([...banchi].length <= limit) return { banchi, go: '' };
    const m = String(banchi).match(new RegExp('^(.+?)' + CHOME_DASH + '(\\d+)$'));
    if (!m) return null;
    if ([...m[1]].length > limit || [...m[2]].length > goLimit) return null;
    return { banchi: m[1], go: m[2] };
  }
  // 「号」欄を探す（sp-sendは番地・号・建物名の3欄。欄名が分からないため見出し「号」の直後の入力欄で探す）
  function goField() {
    for (const node of document.querySelectorAll('label, p, div, span, th, td, dt, h1, h2, h3, h4')) {
      if (node.children.length || node.textContent.trim() !== '号') continue;
      const scope = node.closest('div, li, tr, dl') || node.parentElement;
      const field = scope?.querySelector('input:not([type="hidden"])');
      if (field) return field;
    }
    return null;
  }
  function yamatoForm(sp) {
    if (sp) {
      const q = name => document.querySelector('#form_viwb3040ActionBean_' + name);
      if (!q('zipCode')) return null;
      return { zip: q('zipCode'), search: document.querySelector('#btnSearch'), pref: q('address1'), district: q('address2'),
        banchi: q('address3'), building: q('address4'), last: q('lastName'), first: q('firstName'),
        // 電話番号（type=tel・maxlength 11。2026-12-05 実画面で確認）
        tel: q('phoneNumber'), prefilled: false };
    }
    const form = document.forms.Form1;
    const zip = form?.querySelector('input[name="zipcd"]');
    const kind = yamatoPcPage({
      zip: !!zip,
      pickupFlag: !!form?.querySelector('input[name="shukaOukagaiFlg"]'),
      heading: document.querySelector('h1,h2')?.textContent || '', // ページ先頭の見出し
      tab: !!document.querySelector('a#input[href="#tab2-02"]'),
    });
    if (kind === 'pickup') return { pickup: true }; // 自分の集荷先住所の画面には入れない
    if (kind !== 'recipient') return null;
    if (form.querySelector('#tabShop')?.checked) return { shop: true }; // 「営業所止めを利用する」を選んでいる
    const q = name => form.querySelector(`input[name="${name}"]:not([type="hidden"])`);
    return { zip, search: form.querySelector('#addrSearch'), pref: q('address1'), district: q('address2'), banchi: q('address3'),
      building: q('address4'), last: q('lastName'), first: q('firstName'), tel: q('tel'), prefilled: true, tab: document.querySelector('a#input[href="#tab2-02"]') };
  }
  function setField(field, value) {
    const prototype = field.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, 'value').set.call(field, value);
    field.dispatchEvent(new Event('input', { bubbles: true }));
    field.dispatchEvent(new Event('change', { bubbles: true }));
  }
  // お届け先の決定後の画面で、「お届け希望日時」が未選択なら最短日・時間指定なしを選ぶ（選ぶだけで申込はしない）
  function startYamatoDelivery() {
    if (window.top !== window.self) return;
    const at = Number(sessionStorage.getItem(YAMATO_DELIVERY));
    if (!at) return;
    const expired = () => !(Date.now() >= at && Date.now() - at < TTL);
    if (expired()) { sessionStorage.removeItem(YAMATO_DELIVERY); return; }
    const pick = (select, value) => {
      if (!value) return;
      select.value = value;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    };
    const options = select => [...select.options].map(o => ({ value: o.value, text: o.text }));
    const timer = setInterval(() => tick(), 700);
    const tick = () => {
      if (expired()) { sessionStorage.removeItem(YAMATO_DELIVERY); clearInterval(timer); return; }
      const date = document.getElementById('deliveryDate');
      const time = document.getElementById('deliveryTime');
      if (!date || !time || date.offsetParent === null) return; // お届け先を決めるまでは待つ
      const plan = yamatoDeliveryDefault(options(date), date.value, options(time), time.value);
      if (!plan) return; // 選択肢がまだ無い（集荷希望日の選択待ちなど）
      clearInterval(timer);
      sessionStorage.removeItem(YAMATO_DELIVERY);
      if (!plan.date && !plan.time) return; // すでに選んであれば変えない
      pick(date, plan.date);
      setTimeout(() => {
        // 日にちを変えると時間帯の選択肢が作り直される場合に備え、選び直してから入れる
        const again = yamatoDeliveryDefault(options(date), date.value, options(time), '');
        if (plan.time && again) pick(time, again.time);
        const dateText = date.options[date.selectedIndex]?.text.trim() || '';
        const timeText = time.options[time.selectedIndex]?.text.trim() || '';
        panel(null, '📦 ヤマトへ入力').report(`お届け希望日時を「${dateText}・${timeText}」にしました（最短日・時間指定なし）。必要なら変更してください。申込は行っていません。`);
      }, 300);
    };
    tick();
  }
  // スマホ版：お届け先を入れたあとの画面で、ご依頼主の「自宅」を選び、「次へ」を押す（社長の明示依頼 2026-12-05「送付先は自宅を選択して自動的に前に進めていい」）。
  // 「依頼主」「送り主」などの語と「自宅」の選択肢がちょうど1つある画面だけ。押すのは1転送1回（次の画面では押し直さない）。
  // お届け先の画面（本人が確かめて「次へ」を押す）と、発送場所・支払い・決定には触れない。
  function startSpAfter() {
    if (window.top !== window.self || location.hostname !== 'sp-send.kuronekoyamato.co.jp') return;
    const at = Number(sessionStorage.getItem(SP_AFTER));
    if (!at) return;
    const stop = () => { sessionStorage.removeItem(SP_AFTER); sessionStorage.removeItem(SP_AFTER_HOME); };
    const expired = () => !(Date.now() >= at && Date.now() - at < TTL);
    if (expired()) { stop(); return; }
    // 「自宅を選択」のタイルを押して画面が切り替わったあとは、ご依頼主の画面の「次へ」を1回だけ押す
    if (sessionStorage.getItem(SP_AFTER_HOME) === 'near') {
      // 発送場所の画面で「ご依頼主住所の近くから発送する」を1回だけ選ぶ
      const timer3 = setInterval(() => {
        if (expired()) { stop(); clearInterval(timer3); return; }
        const tiles = [...document.querySelectorAll('a, button, li, label, div, [role="button"]')]
          .filter(node => !node.closest('#' + HOST_ID) && shownNode(node)
            && candidateText(node.innerText || '').startsWith('ご依頼主住所の近くから発送する'));
        const inner = tiles.filter(node => !tiles.some(other => other !== node && node.contains(other)));
        if (inner.length !== 1) return;
        stop(); clearInterval(timer3);
        inner[0].click();
      }, 700);
      return;
    }
    if (sessionStorage.getItem(SP_AFTER_HOME)) {
      const timer2 = setInterval(() => {
        if (expired()) { stop(); clearInterval(timer2); return; }
        if (document.querySelector('#form_viwb3040ActionBean_zipCode')) return; // お届け先の画面では押さない
        const text = document.body?.innerText || '';
        if (!/依頼主|送り主|差出人|送る人|発送元|送り元/.test(text)) return;
        if (/お支払い|申込|決定する/.test(text) && !/ご依頼主/.test(text)) return;
        const nexts = clickablesByText(value => /^次へ(?:進む)?$/.test(value))
          .filter(node => !node.disabled && !node.classList.contains('disabled') && node.getAttribute('aria-disabled') !== 'true');
        if (nexts.length !== 1) return;
        sessionStorage.setItem(SP_AFTER_HOME, 'near'); clearInterval(timer2);
        nexts[0].click(); // ご依頼主の画面の「次へ」（申込・支払いではない）
        startSpAfter(); // 次の画面（発送場所）でも続ける
      }, 700);
      return;
    }
    let ui = null;
    let homeAt = 0;
    let unsureAt = 0;
    let hinted = false;
    const report = (text, error = false) => { ui = ui?.host.isConnected ? ui : panel(null, '📦 ヤマトへ入力'); ui.report(text, error); };
    const timer = setInterval(() => tick(), 700);
    const finish = () => { stop(); clearInterval(timer); };
    const tick = () => {
      if (expired()) { finish(); return; }
      spNoAddressBook();
      if (document.querySelector('#form_viwb3040ActionBean_zipCode')) return; // お届け先の画面（本人が確かめて「次へ」）
      if (!homeAt) {
        const text = document.body?.innerText || '';
        if (!/依頼主|送り主|差出人|送る人|発送元|送り元/.test(text)) return;
        let homes = clickablesByText(value => SP_HOME_RE.test(value));
        if (homes.length !== 1) {
          // 「自宅を選択」のタイル（div等で押せる形）も探す。いちばん内側の1つだけ
          const tiles = [...document.querySelectorAll('a, button, li, label, div, [role="button"]')]
            .filter(node => !node.closest('#' + HOST_ID) && shownNode(node)
              && candidateText(node.innerText || '').startsWith('自宅を選択'));
          const inner = tiles.filter(node => !tiles.some(other => other !== node && node.contains(other)));
          if (inner.length === 1) homes = inner;
        }
        if (homes.length !== 1) {
          // 「自宅」の文字はあるのに選択肢を1つに決められないときだけ知らせる（ほかの画面では黙って待つ）
          if (!hinted && /自宅/.test(text)) {
            unsureAt ||= Date.now();
            if (Date.now() - unsureAt > 3000) { hinted = true; report('ご依頼主の「自宅」を自動で選べませんでした。「自宅」を選んで「次へ」を押してください。', true); }
          }
          return;
        }
        homeAt = Date.now();
        sessionStorage.setItem(SP_AFTER_HOME, '1');
        const control = homes[0].control || homes[0].querySelector?.('input[type="radio"], input[type="checkbox"]');
        if (!control?.checked) { // すでに選ばれていれば押し直さない（チェックボックスを外さないように）
          const home = homes[0];
          home.click(); // 公式の「自宅」の選択（ご依頼主の住所）
        }
        report('ご依頼主に「自宅」を選びました。まもなく「次へ」を押します。');
        return;
      }
      if (Date.now() - homeAt < 1000) return; // 選んだ内容を見られるように1秒待つ
      const nexts = clickablesByText(value => /^次へ(?:進む)?$/.test(value))
        .filter(node => !node.disabled && !node.classList.contains('disabled') && node.getAttribute('aria-disabled') !== 'true');
      if (nexts.length !== 1) {
        if (Date.now() - homeAt > 6000) { report('ご依頼主に「自宅」を選びました。「次へ」を押してください。'); finish(); }
        return;
      }
      finish();
      const homeNext = nexts[0];
      homeNext.click(); // ご依頼主の画面の「次へ」（申込・支払いではない）
      report('ご依頼主に「自宅」を選び、「次へ」を押しました。');
    };
    tick();
  }
  // ---- 商品略号（5文字ローマ字）。正本は mercari-shops-scripts リポジトリの product-codes.json。変えたら両方更新 ----
  const PRODUCT_CODES = [
    { kw: ['ベイビーバナナ'], code: 'BBANX', exact: ['フルーツマーケットベイビーバナナ', 'ねっとりヨーグルトベイビーバナナ', 'フルーツマーケットねっとりヨーグルトベイビーバナナ'] },
    { kw: ['抹茶', 'スフレ'], size: 'M', code: 'MCSLM' },
    { kw: ['抹茶', 'スフレ'], size: 'L', code: 'MCSLL' },
    { kw: ['抹茶', 'スフレ'], size: 'S', code: 'MCSLS' },
    { kw: ['いちご', 'スフレ'], size: 'M', code: 'ICSLM' },
    { kw: ['いちご', 'スフレ'], size: 'L', code: 'ICSLL' },
    { kw: ['いちご', 'スフレ'], size: 'S', code: 'ICSLS' },
    { kw: ['プレーン', 'スフレ'], size: 'L', code: 'PLSLL' },
    { kw: ['プレーン', 'スフレ'], size: 'M', code: 'PLSLM' },
    { kw: ['プレーン', 'スフレ'], size: 'S', code: 'PLSLS' },
    { kw: ['チョコ', 'スフレ'], code: 'CHSLX' },
    { kw: ['シーソルト'], size: 'M', code: 'SSSLM' },
    { kw: ['シーソルト'], code: 'SSSLX' },
    { kw: ['タロ芋'], size: 'M', code: 'TRSLM' },
    { kw: ['タロ芋'], code: 'TRSLX' },
    { kw: ['ストロベリー'], code: 'STSLX' },
    { kw: ['いちごショートケーキ', 'スライス'], code: 'ISCSL' },
    { kw: ['いちごショートケーキ'], code: 'ISCKH' },
    { kw: ['スイート・ハート'], code: 'CKSHX' },
    { kw: ['バニラ・スワール'], code: 'CKVSX' },
    { kw: ['クリーミー・ブロッサム'], code: 'CKCBX' },
    { kw: ['極み', '鮨'], code: 'KIWSX' },
    { kw: ['ホットドリアン'], code: 'HTDRX' },
    { kw: ['ミルクパフ'], code: 'MKPFX' },
    { kw: ['プリンクリームわん'], code: 'PRWNX' },
    { kw: ['ストッキング'], code: 'STWNX' },
    { kw: ['クリームわん'], code: 'CRMWN' },
    { kw: ['抹茶アイス'], size: 'S', code: 'PMAIS' },
    { kw: ['抹茶アイス'], size: 'M', code: 'PMAIM' },
    { kw: ['抹茶アイス'], size: 'L', code: 'PMAIL' },
    { kw: ['特濃牛乳アイス'], size: 'S', code: 'TNGIS' },
    { kw: ['トーストスティック'], code: 'TSSTX' },
    { kw: ['もこもこ山'], code: 'MKYMX' },
    { kw: ['図鑑'], code: 'MRZKX' },
    { kw: ['メロイア'], code: 'MRNBX' },
    { kw: ['ミニランド'], code: 'MNLDX' },
    { kw: ['追加送料'], code: 'TSORY' },
    { kw: ['フェイラー'], code: 'FLTBX' },
    { kw: ['誕生石'], code: 'TNJSX' },
    { kw: ['スターウィッシュツリー'], code: 'SWTRX' },
    { kw: ['クリームまみれ大福'], code: 'CMDFX' },
    { kw: ['モメンドウフ'], code: 'MMDFX' },
    { kw: ['おにぎり'], code: 'NGNGX' },
    { kw: ['メロジョイの日'], code: 'MJNHX' },
    { kw: ['ジンジャーブレッド'], code: 'CJGBX' },
    { kw: ['大変身'], code: 'CEVHX' },
    { kw: ['ハートケーキ'], code: 'BHCKX' },
    { kw: ['あわあわ', '石鹸'], code: 'AWSKX' },
    { kw: ['あわあわ', 'スポンジ'], code: 'AWSPX' },
    { kw: ['マジックパウダー'], code: 'MJPDX' }
  ];
  function productCodeFor(name) {
    if (!name) return '';
    const sm = name.match(/([SML])\s*サイズ/) || name.match(/サイズ\s*([SML])/);
    const size = sm ? sm[1] : '';
    for (const r of PRODUCT_CODES) {
      if (r.size && r.size !== size) continue;
      if (r.kw.every(k => name.includes(k))) return r.code;
    }
    return '';
  }
  const SNAP_PREFIX = 'fc_order_snapshot_';
  const LABEL_KEY = 'fc_label_settings';
  // メルカリShops注文画面で宛先・商品・数量を控え、ヤマト側で送り先と照らし合わせる
  function saveOrderSnapshot(order) {
    if (!order || !order.route || !order.name || !order.postal) return;
    store.set(SNAP_PREFIX + order.route.orderId, {
      orderId: order.route.orderId, name: order.name, postal: order.postal,
      address: order.address || '', product: order.product || '', qty: order.qty || 1, nick: order.nick || '', at: Date.now()
    });
    const limit = Date.now() - 14 * 24 * 3600 * 1000;
    for (const key of store.keys()) {
      if (!key.startsWith(SNAP_PREFIX)) continue;
      const v = store.get(key);
      if (!v || !v.at || v.at < limit) store.remove(key);
    }
  }
  const normName = s => String(s || '').normalize('NFKC').replace(/[\s　]/g, '');
  function matchSnapshot(name, postal) {
    const snaps = store.keys().filter(k => k.startsWith(SNAP_PREFIX)).map(k => store.get(k)).filter(Boolean);
    const digits = String(postal || '').replace(/\D/g, '');
    const byBoth = snaps.filter(s => normName(s.name) === normName(name) && digits && String(s.postal || '').replace(/\D/g, '') === digits);
    const pool = byBoth.length ? byBoth : snaps.filter(s => normName(s.name) === normName(name));
    const orderIds = [...new Set(pool.map(s => s.orderId))];
    if (orderIds.length > 1) return { ambiguous: true, count: orderIds.length };
    pool.sort((a, b) => (b.at || 0) - (a.at || 0));
    const hit = pool[0] || null;
    if (hit) hit.matchedBy = byBoth.length ? 'name+postal' : 'name';
    return hit;
  }
  const LABEL_FORMATS = {
    40: { cols: 4, rows: 10, w: 52.5, h: 29.7, left: 0, top: 0, label: '40面 余白なし（52.5×29.7mm）' },
    24: { cols: 3, rows: 8, w: 70, h: 37.125, left: 0, top: 0, label: '24面 余白なし（70×37.1mm）' },
    // エーワン31512（24面四辺余白）: 1片66×33.9mm、左右余白6mm・上下余白12.9mm
    '24m': { cols: 3, rows: 8, w: 66, h: 33.9, left: 6, top: 12.9, label: 'エーワン 31512（24面 四辺余白 66×33.9mm）' },
  };
  function labelSettings() {
    const s = store.get(LABEL_KEY) || {};
    const fmt = LABEL_FORMATS[s.fmt] ? s.fmt : 40;
    const f = LABEL_FORMATS[fmt];
    return { ...s, fmt, cols: f.cols, rows: f.rows, w: f.w, h: f.h,
      left: f.left || 0, top: f.top || 0, offX: s.offX || 0, offY: s.offY || 0,
      pos: (s.posByFmt && s.posByFmt[fmt]) || 0 };
  }
  function saveLabelSettings(s) {
    const posByFmt = { ...(s.posByFmt || {}), [s.fmt]: s.pos };
    store.set(LABEL_KEY, { fmt: s.fmt, offX: s.offX || 0, offY: s.offY || 0, posByFmt });
  }
  function fmtToggle(s, onChange) {
    const wrap = document.createElement('div');
    wrap.style.cssText = 'display:flex;gap:6px;align-items:center;margin-bottom:10px;';
    const lab = document.createElement('label');
    lab.textContent = '用紙:';
    lab.style.cssText = 'font-size:13px;font-weight:bold;flex:none;';
    const sel = document.createElement('select');
    sel.style.cssText = 'flex:1;padding:8px;border:1px solid #bbb;border-radius:7px;font-size:14px;background:#fff;';
    ['24m', 24, 40].forEach(fmt => {
      const o = document.createElement('option');
      o.value = String(fmt);
      o.textContent = LABEL_FORMATS[fmt].label;
      if (String(s.fmt) === String(fmt)) o.selected = true;
      sel.appendChild(o);
    });
    sel.addEventListener('change', () => {
      const fmt = sel.value === '24m' ? '24m' : Number(sel.value);
      if (String(s.fmt) === String(fmt)) return;
      const cur = labelSettings();
      saveLabelSettings({ ...cur, fmt, pos: (cur.posByFmt && cur.posByFmt[fmt]) || 0 });
      onChange(labelSettings());
    });
    wrap.append(lab, sel);
    return wrap;
  }

  function captureCode() {
    let bestQr = null;
    let bestBar = null;
    // 「送り状有効期限」と「受付番号」の間にある要素だけを対象にする（ロゴやアイコンの誤取得防止）
    const anchors = [...document.querySelectorAll('h1,h2,h3,div,span,p,td')].filter(n => n.children.length === 0);
    const topAnchor = anchors.find(n => n.textContent.includes('送り状有効期限'));
    const bottomAnchor = anchors.find(n => n.textContent.trim() === '受付番号' || n.textContent.includes('受付番号'));
    const inArea = m => {
      if (topAnchor && !(topAnchor.compareDocumentPosition(m) & Node.DOCUMENT_POSITION_FOLLOWING)) return false;
      if (bottomAnchor && !(bottomAnchor.compareDocumentPosition(m) & Node.DOCUMENT_POSITION_PRECEDING)) return false;
      return true;
    };
    const consider = (src, r, rank) => {
      if (!src || r.width < 100) return;
      const square = Math.abs(r.width - r.height) <= r.width * 0.15;
      const wide = r.width >= 150 && r.width / Math.max(1, r.height) >= 2;
      if (square && (!bestQr || rank < bestQr.rank || (rank === bestQr.rank && r.width > bestQr.r.width))) bestQr = { src, r, rank };
      if (wide && (!bestBar || rank < bestBar.rank || (rank === bestBar.rank && r.width > bestBar.r.width))) bestBar = { src, r, rank };
    };
    for (const m of document.querySelectorAll('canvas, svg, img')) {
      if (!inArea(m)) continue;
      const r = m.getBoundingClientRect();
      if (m.tagName === 'IMG') {
        if (/logo|avatar|icon|user|profile|noimage|placeholder/i.test((m.alt || '') + ' ' + (m.src || ''))) continue;
        consider(m.currentSrc || m.src || '', r, 3);
      } else if (m.tagName === 'CANVAS') {
        let src = '';
        try { src = m.toDataURL('image/png'); } catch (e) {}
        consider(src, r, 0);
      } else {
        consider('data:image/svg+xml;charset=utf-8,' + encodeURIComponent(new XMLSerializer().serializeToString(m)), r, 1);
      }
    }
    for (const m of document.querySelectorAll('div, span, td, p')) {
      if (!inArea(m)) continue;
      const r = m.getBoundingClientRect();
      if (r.width < 100) continue;
      const bg = getComputedStyle(m).backgroundImage || '';
      const mm = bg.match(/url\(["']?(.+?)["']?\)/);
      if (mm && !/logo/i.test(mm[1])) consider(mm[1], r, 2);
    }
    if (bestBar && (!bestQr || bestBar.r.width > bestQr.r.width)) return { src: bestBar.src, kind: 'barcode' };
    if (bestQr) return { src: bestQr.src, kind: 'qr' };
    return { src: '', kind: '' };
  }
  function yamatoPageInfo() {
    const text = document.body ? document.body.innerText : '';
    const uke = text.match(/受付番号\s*[:：]?\s*(\d{10})(?![\w-])/);
    const zip = (text.indexOf('お届け先') >= 0 ? text.slice(text.indexOf('お届け先')) : text).match(/〒\s*(\d{3})-(\d{4})/);
    const destIdx = text.indexOf('お届け先');
    const scope = destIdx >= 0 ? text.slice(destIdx) : text;
    const nameM = [...scope.matchAll(/([^\s\n]+(?:[\s　][^\s\n]+)?)\s*さま/g)].find(m => !/お客|ご依頼主|お客様/.test(m[1]));
    const num = text.match(/\d{4}-\d{4}-\d{4}-\d{4}-\d{4}-\d{4}-\d{3}/);
    const lines = text.split('\n').map(t => t.trim()).filter(Boolean);
    // 欄名がある12桁を優先。長いコードの一部や別の番号を伝票として扱わない。
    const labels = /(?:^|\s)(?:お問い合わせ|お問合せ)?(?:送り状番号|伝票番号|送り状No\.?|追跡番号)\s*[:：]?\s*(\d{4}-\d{4}-\d{4}|\d{12})(?![\w-])/gi;
    const candidates = [...text.matchAll(labels)].map(m => m[1]);
    // 欄名のない従来形式は単独行かつ文脈を限定し、複数候補なら印字しない。
    if (!candidates.length) {
      const bare = lines.filter(line => /^\d{4}-\d{4}-\d{4}$/.test(line));
      if (bare.length === 1) {
        const i = lines.indexOf(bare[0]);
        const prev = lines[i - 1] || '';
        if (!i || /^(?:荷物詳細|受付番号\s*[:：]?\s*\d{10})$/.test(prev) ||
            (/^\d{10}$/.test(prev) && /^受付番号\s*[:：]?$/.test(lines[i - 2] || ''))) candidates.push(bare[0]);
      }
    }
    const distinct = new Set(candidates.map(n => n.replace(/-/g, '')));
    const denpyo = distinct.size === 1 ? candidates[0] : '';
    const zipIdx = lines.findIndex(t => /^〒\s*\d{3}-\d{4}/.test(t));
    let address = '';
    if (zipIdx >= 0) {
      address = lines[zipIdx];
      for (let i = zipIdx + 1; i < Math.min(lines.length, zipIdx + 4); i++) {
        if (/お電話|電話番号|荷物情報|品名/.test(lines[i])) break;
        address += ' ' + lines[i];
      }
    }
    return { uketsuke: uke ? uke[1] : '', postal: zip ? zip[1] + zip[2] : '', name: nameM ? nameM[1] : '', number: num ? num[0] : '', denpyo, address };
  }
  function printQrLabel(info, s) {
    let style = document.getElementById('fc-label-print-style');
    if (!style) { style = document.createElement('style'); style.id = 'fc-label-print-style'; document.head.appendChild(style); }
    style.textContent = '#fc-label-root{display:none}'
      + '@media print{body>*:not(#fc-label-root){display:none!important}'
      + 'html,body{margin:0!important;padding:0!important}'
      + '#fc-label-root{display:block!important;position:relative;width:210mm;height:297mm;overflow:hidden;color:#000;font-family:sans-serif}'
      + '#fc-label-root .cell{position:absolute;overflow:hidden;box-sizing:border-box;padding:1.5mm;display:flex;align-items:center;justify-content:center;gap:2mm}'
      + '#fc-label-root .code{font-family:monospace;font-weight:bold;font-size:12pt;letter-spacing:0;white-space:nowrap}'
      + '#fc-label-root .nm{font-size:9pt;margin-top:0.5mm;white-space:nowrap;overflow:hidden;max-width:100%}'
      + '#fc-label-root .uke{font-size:8pt;margin-top:1mm}'
      + '@page{size:A4;margin:0}}';
    let root = document.getElementById('fc-label-root');
    if (!root) { root = document.createElement('div'); root.id = 'fc-label-root'; document.body.appendChild(root); }
    const col = s.pos % s.cols;
    const row = Math.floor(s.pos / s.cols);
    const x = s.left + col * s.w + (s.offX || 0);
    const y = s.top + row * s.h + (s.offY || 0);
    const qrMm = Math.min(s.h - 10.7, s.cols === 3 ? 26 : 19); // ずれ・横切れ対策: 上下左右に約5mmの余白
    const esc = t => String(t || '').replace(/&/g, '&amp;').replace(/</g, '&lt;');
    if (info.kind === 'barcode') {
      root.innerHTML = '<div class="cell" style="left:' + x + 'mm;top:' + y + 'mm;width:' + s.w + 'mm;height:' + s.h + 'mm;flex-direction:column;justify-content:center;gap:0.5mm;text-align:center;">'
        + '<img src="' + info.qr + '" style="width:' + (s.w - 10) + 'mm;height:' + Math.max(8, s.h - 19) + 'mm;object-fit:contain;">'
        + (info.number ? '<div style="font-family:monospace;font-weight:bold;font-size:7pt;white-space:nowrap;">' + esc(info.number) + '</div>' : '')
        + '<div><span class="code">' + esc(info.code) + (info.qty ? ' ×' + info.qty : '') + '</span>'
        + (info.uketsuke ? '　<span class="uke">受付番号 ' + esc(info.uketsuke) + '</span>' : '')
        + (info.denpyo ? '<div class="uke">伝票 ' + esc(info.denpyo) + '</div>' : '')
        + '</div>'
        + (info.nick && normName(info.nick) !== normName(info.name) ? '<div class="nm">' + esc(info.nick) + '</div>' : '')
        + (info.name ? '<div class="nm">' + esc(info.name) + ' 様</div>' : '')
        + '</div>';
    } else {
      root.innerHTML = '<div class="cell" style="left:' + x + 'mm;top:' + y + 'mm;width:' + s.w + 'mm;height:' + s.h + 'mm;">'
        + '<img src="' + info.qr + '" style="width:' + qrMm + 'mm;height:' + qrMm + 'mm;flex:none;">'
        + '<div style="min-width:0;"><div class="code">' + esc(info.code) + (info.qty ? ' ×' + info.qty : '') + '</div>'
        + (info.nick && normName(info.nick) !== normName(info.name) ? '<div class="nm">' + esc(info.nick) + '</div>' : '')
        + (info.name ? '<div class="nm">' + esc(info.name) + ' 様</div>' : '')
        + (info.uketsuke ? '<div class="uke">受付番号 ' + esc(info.uketsuke) + '</div>' : '')
        + (info.denpyo ? '<div class="uke">伝票 ' + esc(info.denpyo) + '</div>' : '')
        + '</div></div>';
    }
    const img = root.querySelector('img');
    const go = () => window.print();
    if (img && !img.complete) { img.onload = go; img.onerror = go; setTimeout(go, 1500); } else go();
  }
  function openQrLabelPicker(info) {
    document.getElementById('fc-label-picker')?.remove();
    const s = labelSettings();
    const ov = document.createElement('div');
    ov.id = 'fc-label-picker';
    ov.style.cssText = 'position:fixed;inset:0;z-index:1000000;background:rgba(0,0,0,.55);display:flex;align-items:center;justify-content:center;';
    const box = document.createElement('div');
    box.style.cssText = 'background:#fff;color:#111;border-radius:10px;padding:16px;width:min(92vw,430px);max-height:92vh;overflow:auto;font-family:sans-serif;';
    ov.appendChild(box);
    const title = document.createElement('div');
    title.textContent = '🏷 ラベルに印刷（' + LABEL_FORMATS[s.fmt].label + '）';
    title.style.cssText = 'font-size:17px;font-weight:bold;margin-bottom:6px;';
    box.appendChild(title);
    if (!info.qr) {
      const warn = document.createElement('div');
      warn.textContent = '⚠ 2次元コードを取得できませんでした。ページを再読み込みしてからもう一度押してください。';
      warn.style.cssText = 'margin-bottom:8px;font-size:13px;color:#b00020;';
      box.appendChild(warn);
    }
    const matchLine = document.createElement('div');
    matchLine.style.cssText = 'margin-bottom:8px;font-size:13px;';
    matchLine.textContent = info.matched
      ? '照合: ' + info.matched.orderId + '（' + (info.matched.product || '') + '）'
      : 'メルカリShopsの注文と照合できませんでした。略号と数量を手で入れてください。';
    box.appendChild(matchLine);
    const fields = document.createElement('div');
    fields.style.cssText = 'display:flex;gap:8px;margin-bottom:10px;';
    const codeInput = document.createElement('input');
    codeInput.value = info.code || '';
    codeInput.placeholder = '商品略号 例:MCSLM';
    codeInput.style.cssText = 'flex:1;padding:7px;border:1px solid #bbb;border-radius:6px;font-family:monospace;font-size:15px;text-transform:uppercase;';
    const qtyInput = document.createElement('input');
    qtyInput.type = 'number'; qtyInput.min = '1'; qtyInput.value = info.qty || 1;
    qtyInput.style.cssText = 'width:64px;padding:7px;border:1px solid #bbb;border-radius:6px;font-size:15px;';
    const nickInput = document.createElement('input');
    nickInput.value = info.nick || '';
    nickInput.placeholder = 'ニックネーム';
    nickInput.style.cssText = 'flex:1;padding:7px;border:1px solid #bbb;border-radius:6px;font-size:15px;';
    fields.append(codeInput, qtyInput, nickInput);
    box.appendChild(fields);
    const guide = document.createElement('div');
    guide.textContent = '▲ シートの上辺（この向きで給紙）';
    guide.style.cssText = 'text-align:center;font-weight:bold;margin-bottom:6px;';
    box.appendChild(guide);
    let grid = null;
    const buildGrid = () => {
      const g = document.createElement('div');
      g.style.cssText = 'display:grid;gap:3px;margin-bottom:10px;grid-template-columns:repeat(' + s.cols + ',1fr);';
      const cells = [];
      const paint = () => cells.forEach((c, i) => {
        c.style.background = i === s.pos ? '#176743' : '#eef3f0';
        c.style.color = i === s.pos ? '#fff' : '#555';
      });
      for (let i = 0; i < s.cols * s.rows; i++) {
        const c = document.createElement('button');
        c.type = 'button';
        c.textContent = i + 1;
        c.style.cssText = 'padding:7px 0;border:1px solid #c9d6cf;border-radius:5px;cursor:pointer;font-size:12px;';
        c.addEventListener('click', () => { s.pos = i; paint(); });
        cells.push(c);
        g.appendChild(c);
      }
      paint();
      return g;
    };
    let toggle = null;
    const onFmt = ns => {
      Object.assign(s, ns);
      title.textContent = '🏷 ラベルに印刷（' + LABEL_FORMATS[s.fmt].label + '）';
      const ng = buildGrid();
      grid.replaceWith(ng); grid = ng;
      const nt = fmtToggle(s, onFmt);
      toggle.replaceWith(nt); toggle = nt;
    };
    toggle = fmtToggle(s, onFmt);
    box.appendChild(toggle);
    grid = buildGrid();
    box.appendChild(grid);
    const note = document.createElement('div');
    note.textContent = '印刷は「実際のサイズ（100%）」「余白なし」で。最初は普通紙で位置と裏表を確認してください。';
    note.style.cssText = 'font-size:12px;color:#555;margin-bottom:12px;';
    box.appendChild(note);
    const btns = document.createElement('div');
    btns.style.cssText = 'display:flex;gap:8px;justify-content:flex-end;';
    const cancel = document.createElement('button');
    cancel.type = 'button'; cancel.textContent = 'キャンセル';
    cancel.style.cssText = 'padding:9px 16px;border:1px solid #bbb;border-radius:7px;background:#fff;cursor:pointer;';
    cancel.addEventListener('click', () => ov.remove());
    const print = document.createElement('button');
    print.type = 'button'; print.textContent = '印刷する';
    print.style.cssText = 'padding:9px 18px;border:none;border-radius:7px;background:#176743;color:#fff;font-weight:bold;cursor:pointer;';
    if (!info.qr) { print.disabled = true; print.style.background = '#999'; }
    print.addEventListener('click', () => {
      info.code = codeInput.value.trim().toUpperCase();
      info.nick = nickInput.value.trim();
      info.qty = Math.max(1, parseInt(qtyInput.value, 10) || 1);
      saveLabelSettings({ ...s, pos: (s.pos + 1) % (s.cols * s.rows) });
      ov.remove();
      printQrLabel(info, s);
    });
    btns.append(cancel, print);
    box.appendChild(btns);
    ov.addEventListener('click', e => { if (e.target === ov) ov.remove(); });
    document.body.appendChild(ov);
  }

  // ---- まとめて40面ラベル（一覧から全件のQRを順に集めて1枚に並べる） ----
  const BATCH_KEY = 'fc_label_batch';
  const batchState = () => { try { return JSON.parse(sessionStorage.getItem(BATCH_KEY) || 'null'); } catch (e) { return null; } };
  const saveBatch = st => sessionStorage.setItem(BATCH_KEY, JSON.stringify(st));
  const clearBatch = () => sessionStorage.removeItem(BATCH_KEY);
  // 収集済みQRのキャッシュ: キャンセルしても集め直さずに確認画面を開き直せる
  const CACHE_KEY = 'fc_label_batch_cache';
  const batchCache = () => { try { return JSON.parse(localStorage.getItem(CACHE_KEY) || 'null'); } catch (e) { return null; } };
  const saveBatchCache = (items, pos) => { try { localStorage.setItem(CACHE_KEY, JSON.stringify({ at: Date.now(), pos, items })); } catch (e) {} };
  function listRows() {
    const links = [...document.querySelectorAll('a')];
    let rows = links.filter(a => a.querySelector('h2') && /品名/.test(a.textContent || ''));
    if (!rows.length) rows = links.filter(a => /品名|発送予定日|宅急便/.test(a.textContent || '') && (a.getAttribute('href') || '').length > 1);
    return rows;
  }
  function batchOverlay(text) {
    let ov = document.getElementById('fc-batch-overlay');
    if (!ov) {
      ov = document.createElement('div');
      ov.id = 'fc-batch-overlay';
      ov.style.cssText = 'position:fixed;top:0;left:0;right:0;z-index:1000001;background:#176743;color:#fff;padding:12px 16px;font-family:sans-serif;font-size:15px;font-weight:bold;display:flex;gap:12px;align-items:center;justify-content:center;';
      const span = document.createElement('span'); span.id = 'fc-batch-text';
      const cancel = document.createElement('button');
      cancel.type = 'button'; cancel.textContent = '中止';
      cancel.style.cssText = 'padding:6px 14px;border:1px solid #fff;border-radius:6px;background:transparent;color:#fff;cursor:pointer;';
      cancel.addEventListener('click', () => { clearBatch(); ov.remove(); });
      ov.append(span, cancel);
      document.body.appendChild(ov);
    }
    ov.querySelector('#fc-batch-text').textContent = text;
  }
  function posGrid(s, onPick) {
    const wrap = document.createElement('div');
    const guide = document.createElement('div');
    guide.textContent = '▲ シートの上辺（この向きで給紙）／印刷開始位置を選んでください';
    guide.style.cssText = 'text-align:center;font-weight:bold;margin-bottom:6px;font-size:13px;';
    const grid = document.createElement('div');
    grid.style.cssText = 'display:grid;gap:3px;margin-bottom:10px;grid-template-columns:repeat(' + s.cols + ',1fr);';
    const cells = [];
    const paint = () => cells.forEach((c, i) => {
      c.style.background = i === s.pos ? '#176743' : '#eef3f0';
      c.style.color = i === s.pos ? '#fff' : '#555';
    });
    for (let i = 0; i < s.cols * s.rows; i++) {
      const c = document.createElement('button');
      c.type = 'button'; c.textContent = i + 1;
      c.style.cssText = 'padding:7px 0;border:1px solid #c9d6cf;border-radius:5px;cursor:pointer;font-size:12px;';
      c.addEventListener('click', () => { s.pos = i; paint(); if (onPick) onPick(i); });
      cells.push(c); grid.appendChild(c);
    }
    paint();
    let toggle = null;
    const onFmt = ns => {
      Object.assign(s, ns);
      const ng = posGrid(s, onPick);
      wrap.replaceWith(ng);
    };
    toggle = fmtToggle(s, onFmt);
    wrap.append(toggle, guide, grid);
    return wrap;
  }
  function pickerShell(titleText) {
    document.getElementById('fc-label-picker')?.remove();
    const ov = document.createElement('div');
    ov.id = 'fc-label-picker';
    ov.style.cssText = 'position:fixed;inset:0;z-index:1000000;background:rgba(0,0,0,.55);display:flex;align-items:center;justify-content:center;';
    const box = document.createElement('div');
    box.style.cssText = 'background:#fff;color:#111;border-radius:10px;padding:16px;width:min(94vw,520px);max-height:92vh;overflow:auto;font-family:sans-serif;';
    const title = document.createElement('div');
    title.textContent = titleText;
    title.style.cssText = 'font-size:17px;font-weight:bold;margin-bottom:8px;';
    box.appendChild(title);
    ov.appendChild(box);
    ov.addEventListener('click', e => { if (e.target === ov) ov.remove(); });
    document.body.appendChild(ov);
    return { ov, box };
  }

  // 印刷位置の微調整（プリンターの余白ぶんのずれ対策）。ずれた方向と反対にmmで入れる
  function offsetInputs(s) {
    const wrap = document.createElement('div');
    wrap.style.cssText = 'display:flex;gap:8px;align-items:center;margin-bottom:10px;font-size:13px;flex-wrap:wrap;';
    const mk = (label, key) => {
      const lab = document.createElement('label');
      lab.textContent = label + ' ';
      const inp = document.createElement('input');
      inp.type = 'number'; inp.step = '0.5'; inp.value = s[key] || 0;
      inp.style.cssText = 'width:62px;padding:5px;border:1px solid #bbb;border-radius:5px;';
      inp.addEventListener('input', () => { s[key] = parseFloat(inp.value) || 0; });
      lab.appendChild(inp);
      return lab;
    };
    const note = document.createElement('span');
    note.textContent = 'mm（右・下が＋）';
    note.style.color = '#555';
    wrap.append(mk('横ずれ補正', 'offX'), mk('縦ずれ補正', 'offY'), note);
    return wrap;
  }
  function printCalibration(s) {
    const items = [];
    for (let i = 0; i < s.cols * s.rows; i++) items.push({ qr: '', kind: 'calib', code: String(i + 1), qty: '', uketsuke: '', nick: '' });
    let style = document.getElementById('fc-label-print-style');
    if (!style) { style = document.createElement('style'); style.id = 'fc-label-print-style'; document.head.appendChild(style); }
    style.textContent = '#fc-label-root{display:none}'
      + '@media print{body>*:not(#fc-label-root){display:none!important}'
      + 'html,body{margin:0!important;padding:0!important}'
      + '#fc-label-root{display:block!important;color:#000;font-family:sans-serif}'
      + '#fc-label-root .sheet{position:relative;width:210mm;height:297mm;overflow:hidden}'
      + '#fc-label-root .cell{position:absolute;box-sizing:border-box;border:0.3mm solid #000;font-size:14pt;font-weight:bold;padding:2mm}'
      + '@page{size:A4;margin:0}}';
    let root = document.getElementById('fc-label-root');
    if (!root) { root = document.createElement('div'); root.id = 'fc-label-root'; document.body.appendChild(root); }
    let html = '<div class="sheet">';
    items.forEach((info, i) => {
      const x = s.left + (i % s.cols) * s.w + (s.offX || 0);
      const y = s.top + Math.floor(i / s.cols) * s.h + (s.offY || 0);
      html += '<div class="cell" style="left:' + x + 'mm;top:' + y + 'mm;width:' + s.w + 'mm;height:' + s.h + 'mm;">' + info.code + '</div>';
    });
    root.innerHTML = html + '</div>';
    window.print();
  }
  function openBatchStartPicker() {
    const rows = listRows();
    if (!rows.length) { alert('送り状の一覧が見つかりませんでした。「作成した送り状を見る」一覧で押してください。'); return; }
    const s = labelSettings();
    const { ov, box } = pickerShell('🏷 まとめてラベル印刷（' + rows.length + '件）');
    const desc = document.createElement('div');
    desc.style.cssText = 'font-size:13px;margin-bottom:10px;';
    desc.textContent = '一覧の' + rows.length + '件を1件ずつ開いてQRを集め、ラベルシートに並べて印刷します。集めている間は画面を操作しないでください。';
    box.appendChild(desc);
    const cache = batchCache();
    if (cache && cache.items && cache.items.length) {
      const d = new Date(cache.at);
      const cacheBtn = document.createElement('button');
      cacheBtn.type = 'button';
      cacheBtn.textContent = '💾 キャッシュから開く（' + cache.items.length + '件・' + (d.getMonth() + 1) + '/' + d.getDate() + ' ' + d.getHours() + ':' + String(d.getMinutes()).padStart(2, '0') + '収集）';
      cacheBtn.style.cssText = 'display:block;width:100%;padding:10px;margin-bottom:10px;border:1px solid #176743;border-radius:7px;background:#eef6f1;color:#176743;font-weight:bold;cursor:pointer;';
      cacheBtn.addEventListener('click', () => { ov.remove(); openBatchFinishPicker({ pos: s.pos, items: cache.items }); });
      box.appendChild(cacheBtn);
    }
    box.appendChild(posGrid(s));
    box.appendChild(offsetInputs(s));
    const btns = document.createElement('div');
    btns.style.cssText = 'display:flex;gap:8px;justify-content:flex-end;flex-wrap:wrap;';
    const calib = document.createElement('button');
    calib.type = 'button'; calib.textContent = '位置合わせテスト印刷';
    calib.style.cssText = 'padding:9px 14px;border:1px solid #176743;border-radius:7px;background:#fff;color:#176743;cursor:pointer;margin-right:auto;';
    calib.addEventListener('click', () => { saveLabelSettings(s); printCalibration(s); });
    btns.appendChild(calib);
    const cancel = document.createElement('button');
    cancel.type = 'button'; cancel.textContent = 'キャンセル';
    cancel.style.cssText = 'padding:9px 16px;border:1px solid #bbb;border-radius:7px;background:#fff;cursor:pointer;';
    cancel.addEventListener('click', () => ov.remove());
    const start = document.createElement('button');
    start.type = 'button'; start.textContent = 'QRを集める';
    start.style.cssText = 'padding:9px 18px;border:none;border-radius:7px;background:#176743;color:#fff;font-weight:bold;cursor:pointer;';
    start.addEventListener('click', () => {
      saveLabelSettings(s);
      saveBatch({ runId: newToken(), pos: s.pos, next: 0, total: rows.length, items: [], clickedAt: 0 });
      ov.remove();
      batchStep();
    });
    btns.append(cancel, start);
    box.appendChild(btns);
  }
  // 中止・やり直し・ページ遷移後に、残ったタイマーが別の荷物を開かないようにする。
  function batchStillCurrent(st, pageUrl) {
    const active = batchState();
    return !!st.runId && !!active && active.runId === st.runId &&
      active.next === st.next && active.clickedAt === st.clickedAt && location.href === pageUrl;
  }
  function batchStep() {
    const st = batchState();
    if (!st?.runId) return;
    const rows = listRows();
    if (st.next >= st.total || st.next >= rows.length) { openBatchFinishPicker(st); return; }
    if (Date.now() - (st.clickedAt || 0) < 4000) return;
    st.clickedAt = Date.now();
    saveBatch(st);
    batchOverlay('🏷 QR収集中 ' + st.next + '/' + st.total + '件（' + Math.round(st.next / st.total * 100) + '%）…画面を操作しないでください');
    const parcel = rows[st.next];
    const pageUrl = location.href;
    setTimeout(() => {
      if (batchStillCurrent(st, pageUrl) && parcel && listRows()[st.next] === parcel) parcel.click();
    }, 400);
  }
  function batchCaptureDetail() {
    const st = batchState();
    if (!st?.runId) return;
    const pageUrl = location.href;
    batchOverlay('🏷 QR収集中 ' + st.next + '/' + st.total + '件（' + Math.round(st.next / st.total * 100) + '%）…画面を操作しないでください');
    let tries = 0;
    const attempt = () => {
      if (!batchStillCurrent(st, pageUrl)) return;
      const cap = captureCode();
      if (!cap.src && ++tries < 6) { setTimeout(attempt, 700); return; }
      const page = yamatoPageInfo();
      const matchedRaw = matchSnapshot(page.name, page.postal);
        const matched = (matchedRaw && !matchedRaw.ambiguous) ? matchedRaw : null;
      st.items.push({
        qr: cap.src, kind: cap.kind, number: page.number, uketsuke: page.uketsuke, denpyo: page.denpyo || '',
        code: matched ? productCodeFor(matched.product) : '',
        qty: matched ? (matched.qty || 1) : 1,
        nick: matched ? (matched.nick || '') : '',
        product: matched ? (matched.product || '') : '',
        address: page.address || (matched ? matched.address : ''),
        recipient: page.name || '',
        matched: !!matched, matchedBy: matched ? (matched.matchedBy || '') : ''
      });
      st.next += 1;
      st.clickedAt = 0;
      saveBatch(st);
      const back = [...document.querySelectorAll('a,button')].find(n => (n.textContent || '').trim().startsWith('戻る'));
      if (back) setTimeout(() => {
        if (batchStillCurrent(st, pageUrl)) back.click();
      }, 300);
      else batchOverlay('⚠ 「戻る」が見つかりません。一覧へ戻ってください（収集は続きます）');
    };
    setTimeout(attempt, 800);
  }
  const shortAddr = a => {
    const t = String(a || '').replace(/\s+/g, ' ').trim();
    const m = t.match(/^(〒?\d{3}-?\d{4})?\s*(.+?[都道府県].+?[市区町村])/);
    return m ? m[2] : t.replace(/^〒?\d{3}-?\d{4}\s*/, '').slice(0, 18);
  };
  function printBatchLabels(items, s) {
    let style = document.getElementById('fc-label-print-style');
    if (!style) { style = document.createElement('style'); style.id = 'fc-label-print-style'; document.head.appendChild(style); }
    style.textContent = '#fc-label-root{display:none}'
      + '@media print{body>*:not(#fc-label-root){display:none!important}'
      + 'html,body{margin:0!important;padding:0!important}'
      + '#fc-label-root{display:block!important;color:#000;font-family:sans-serif}'
      + '#fc-label-root .sheet{position:relative;width:210mm;height:297mm;overflow:hidden;page-break-after:always}'
      + '#fc-label-root .cell{position:absolute;overflow:hidden;box-sizing:border-box;padding:1.5mm;display:flex;align-items:center;justify-content:center;gap:2mm}'
      + '#fc-label-root .code{font-family:monospace;font-weight:bold;font-size:11pt;letter-spacing:0;white-space:nowrap}'
      + '#fc-label-root .nm{font-size:9pt;margin-top:0.5mm;white-space:nowrap;overflow:hidden}'
      + '#fc-label-root .uke{font-size:8pt;margin-top:0.5mm;white-space:nowrap}'
      + '#fc-label-root .addr{font-size:8.5pt;margin-top:0.5mm;line-height:1.25;white-space:nowrap;overflow:hidden}'
      + '@page{size:A4;margin:0}}';
    let root = document.getElementById('fc-label-root');
    if (!root) { root = document.createElement('div'); root.id = 'fc-label-root'; document.body.appendChild(root); }
    const esc = t => String(t || '').replace(/&/g, '&amp;').replace(/</g, '&lt;');
    const perSheet = s.cols * s.rows;
    let html = '';
    items.forEach((info, i) => {
      const pos = s.pos + i;
      if (i === 0 || pos % perSheet === 0) { if (i) html += '</div>'; html += '<div class="sheet">'; }
      const p = pos % perSheet;
      const x = s.left + (p % s.cols) * s.w + (s.offX || 0);
      const y = s.top + Math.floor(p / s.cols) * s.h + (s.offY || 0);
      const qrMm = Math.min(s.h - 10.7, s.cols === 3 ? 26 : 19); // ずれ・横切れ対策: 上下左右に約5mmの余白
      if (info.kind === 'barcode') {
        html += '<div class="cell" style="left:' + x + 'mm;top:' + y + 'mm;width:' + s.w + 'mm;height:' + s.h + 'mm;flex-direction:column;justify-content:center;gap:0.5mm;text-align:center;">'
          + '<img src="' + info.qr + '" style="width:' + (s.w - 10) + 'mm;height:' + Math.max(8, s.h - 18) + 'mm;object-fit:contain;">'
          + (info.number ? '<div style="font-family:monospace;font-weight:bold;font-size:7pt;white-space:nowrap;">' + esc(info.number) + '</div>' : '')
          + '<div><span class="code">' + esc(info.code) + ' ×' + info.qty + '</span>'
          + (info.uketsuke ? '　<span class="uke">受付 ' + esc(info.uketsuke) + '</span>' : '') + '</div>'
          + (info.denpyo ? '<div class="uke">伝票 ' + esc(info.denpyo) + '</div>' : '')
          + (info.recipient ? '<div class="nm">' + esc(info.recipient) + ' 様</div>' : '')
          + (info.address ? '<div class="addr">' + esc(shortAddr(info.address)) + '</div>' : '') + '</div>';
      } else {
        html += '<div class="cell" style="left:' + x + 'mm;top:' + y + 'mm;width:' + s.w + 'mm;height:' + s.h + 'mm;">'
          + '<img src="' + info.qr + '" style="width:' + qrMm + 'mm;height:' + qrMm + 'mm;flex:none;">'
          + '<div style="min-width:0;"><div class="code">' + esc(info.code) + ' ×' + info.qty + '</div>'
          + (info.nick && normName(info.nick) !== normName(info.recipient) ? '<div class="nm">' + esc(info.nick) + '</div>' : '')
          + (info.recipient ? '<div class="nm">' + esc(info.recipient) + ' 様</div>' : '')
          + (info.uketsuke ? '<div class="uke">受付 ' + esc(info.uketsuke) + '</div>' : '')
          + (info.denpyo ? '<div class="uke">伝票 ' + esc(info.denpyo) + '</div>' : '')
          + (info.address ? '<div class="addr">' + esc(shortAddr(info.address)) + '</div>' : '')
          + '</div></div>';
      }
    });
    html += '</div>';
    root.innerHTML = html;
    const imgs = [...root.querySelectorAll('img')];
    let done = false;
    const go = () => { if (!done) { done = true; window.print(); } };
    Promise.all(imgs.map(img => img.complete ? Promise.resolve() : new Promise(r => { img.onload = r; img.onerror = r; }))).then(go);
    setTimeout(go, 2500);
  }

  function printConfirmA4(items) {
    let style = document.getElementById('fc-label-print-style');
    if (!style) { style = document.createElement('style'); style.id = 'fc-label-print-style'; document.head.appendChild(style); }
    style.textContent = '#fc-confirm-root{display:none}'
      + '@media print{body>*:not(#fc-confirm-root){display:none!important}'
      + '#fc-confirm-root{display:block!important;font-family:sans-serif;color:#000;font-size:10pt;line-height:1.4}'
      + '#fc-confirm-root .head{margin:0 0 4pt;font-size:8pt}'
      + '#fc-confirm-root .head b{font-size:13pt;margin-right:6pt}'
      + '#fc-confirm-root table{border-collapse:collapse;width:100%;table-layout:fixed}'
      + '#fc-confirm-root thead{display:table-header-group}'
      + '#fc-confirm-root tr{break-inside:avoid}'
      + '#fc-confirm-root th,#fc-confirm-root td{border:0.5pt solid #888;padding:2.5pt 4pt;text-align:left;font-weight:normal;vertical-align:top;overflow-wrap:anywhere}'
      + '#fc-confirm-root .colhead th{border-bottom:1pt solid #000;font-size:9pt;font-weight:bold;background:#eee;-webkit-print-color-adjust:exact;print-color-adjust:exact}'
      + '#fc-confirm-root .alt td{background:#f4f4f4;-webkit-print-color-adjust:exact;print-color-adjust:exact}'
      + '#fc-confirm-root .ck{text-align:center}'
      + '#fc-confirm-root .num{text-align:right;white-space:nowrap}'
      + '@page{size:A4;margin:10mm}}';
    let root = document.getElementById('fc-confirm-root');
    if (!root) { root = document.createElement('div'); root.id = 'fc-confirm-root'; document.body.appendChild(root); }
    const esc = t => String(t || '').replace(/&/g, '&amp;').replace(/</g, '&lt;');
    const now = new Date();
    const dateStr = now.getFullYear() + '/' + (now.getMonth() + 1) + '/' + now.getDate();
    let html = '<div class="head"><b>発送確認リスト（ヤマト送り状）</b>' + dateStr + '　' + items.length + '件　※QRラベルと受付番号・ニックネーム・商品・個数を照合</div>';
    html += '<table><colgroup><col style="width:16pt"><col style="width:32%"><col style="width:14%"><col style="width:52pt"><col><col style="width:34pt"><col style="width:74pt"></colgroup>'
      + '<thead><tr class="colhead"><th class="ck">✓</th><th>発送先住所</th><th>ニックネーム</th><th>略記号</th><th>商品名</th><th class="num">個数</th><th>受付番号</th></tr></thead><tbody>';
    items.forEach((info, i) => {
      html += '<tr' + (i % 2 ? ' class="alt"' : '') + '><td class="ck">□</td>'
        + '<td>' + esc(info.address) + (info.recipient ? '<br>' + esc(info.recipient) + ' 様' : '') + '</td>'
        + '<td><b>' + esc(info.nick) + '</b></td>'
        + '<td style="font-family:monospace;font-weight:bold;">' + esc(info.code) + '</td>'
        + '<td>' + esc(info.product) + '</td>'
        + '<td class="num"><b>' + info.qty + '</b></td>'
        + '<td style="font-family:monospace;">' + esc(info.uketsuke) + '</td></tr>';
    });
    root.innerHTML = html + '</tbody></table>';
    window.print();
  }
  function openBatchFinishPicker(st) {
    clearBatch(); // 確認画面を開いたら収集状態を消す（定期処理が画面を作り直して入力・チェック・スクロールが戻るのを防ぐ）
    saveBatchCache(st.items, st.pos);
    document.getElementById('fc-batch-overlay')?.remove();
    const s = { ...labelSettings(), pos: st.pos };
    const ok = st.items.filter(i => i.qr).length;
    const { ov, box } = pickerShell('🏷 まとめてラベル印刷（' + ok + '/' + st.items.length + '件取得）');
    if (ok < st.items.length) {
      const warn = document.createElement('div');
      warn.style.cssText = 'font-size:13px;color:#b00020;margin-bottom:8px;';
      warn.textContent = '⚠ QRを取得できなかった荷物が' + (st.items.length - ok) + '件あります（チェックを外してあります）。';
      box.appendChild(warn);
    }
    const list = document.createElement('div');
    list.style.cssText = 'margin-bottom:10px;';
    const rows = st.items.map((info, i) => {
      const row = document.createElement('div');
      row.style.cssText = 'display:flex;gap:6px;align-items:center;padding:4px 0;border-bottom:1px solid #eee;font-size:13px;';
      const check = document.createElement('input');
      check.type = 'checkbox'; check.checked = info.checked !== undefined ? !!info.checked : !!info.qr; check.disabled = !info.qr;
      const code = document.createElement('input');
      code.value = info.code || ''; code.placeholder = '略号';
      code.style.cssText = 'width:76px;padding:5px;border:1px solid #bbb;border-radius:5px;font-family:monospace;text-transform:uppercase;';
      const qty = document.createElement('input');
      qty.type = 'number'; qty.min = '1'; qty.value = info.qty || 1;
      qty.style.cssText = 'width:48px;padding:5px;border:1px solid #bbb;border-radius:5px;';
      const nick = document.createElement('input');
      nick.value = info.nick || ''; nick.placeholder = 'ニックネーム';
      nick.style.cssText = 'flex:1;min-width:70px;padding:5px;border:1px solid #bbb;border-radius:5px;';
      const uke = document.createElement('span');
      uke.textContent = (info.uketsuke || '受付不明') + (info.matched ? ' 照合済' : ' 未照合');
      uke.title = info.product || '';
      uke.style.cssText = 'font-family:monospace;font-size:12px;color:#555;';
      row.append(check, code, qty, nick, uke);
      list.appendChild(row);
      return { info, check, code, qty, nick };
    });
    box.appendChild(list);
    box.appendChild(posGrid(s));
    box.appendChild(offsetInputs(s));
    const note = document.createElement('div');
    note.textContent = '印刷は「実際のサイズ（100%）」「余白なし」で。キャンセルしても収集済みQRはキャッシュに残り、次回「キャッシュから開く」で再開できます。';
    note.style.cssText = 'font-size:12px;color:#555;margin-bottom:12px;';
    box.appendChild(note);
    const btns = document.createElement('div');
    btns.style.cssText = 'display:flex;gap:8px;justify-content:flex-end;';
    const cancel = document.createElement('button');
    cancel.type = 'button'; cancel.textContent = 'キャンセル';
    cancel.style.cssText = 'padding:9px 16px;border:1px solid #bbb;border-radius:7px;background:#fff;cursor:pointer;';
    cancel.addEventListener('click', () => { persistEdits(); clearBatch(); ov.remove(); });
    const confirmBtn = document.createElement('button');
    confirmBtn.type = 'button'; confirmBtn.textContent = '確認用A4印刷';
    confirmBtn.style.cssText = 'padding:9px 14px;border:1px solid #176743;border-radius:7px;background:#fff;color:#176743;font-weight:bold;cursor:pointer;margin-right:auto;';
confirmBtn.addEventListener('click', () => {
      persistEdits();
      const selected = rows.filter(r => r.check.checked).map(r => ({
        ...r.info,
        code: r.code.value.trim().toUpperCase(),
        qty: Math.max(1, parseInt(r.qty.value, 10) || 1),
        nick: r.nick.value.trim()
      }));
      if (!selected.length) { alert('印刷する荷物を選んでください。'); return; }
      const unmatched = selected.filter(x => !x.matched || x.matchedBy === 'name' || !x.code);
      if (unmatched.length && !confirm('照合が不十分な荷物（未照合・氏名のみ照合・略記号なし）が' + unmatched.length + '件あります（受付番号: ' + unmatched.map(x => x.uketsuke || '?').join(', ') + '）。商品コード・個数が合っているか確認しましたか？')) return;
      printConfirmA4(selected);
    });
    btns.appendChild(confirmBtn);
    const print = document.createElement('button');
    print.type = 'button'; print.textContent = '印刷する';
    print.style.cssText = 'padding:9px 18px;border:none;border-radius:7px;background:#176743;color:#fff;font-weight:bold;cursor:pointer;';
    print.addEventListener('click', () => {
      const selected = rows.filter(r => r.check.checked).map(r => ({
        ...r.info,
        code: r.code.value.trim().toUpperCase(),
        qty: Math.max(1, parseInt(r.qty.value, 10) || 1),
        nick: r.nick.value.trim()
      }));
      const unmatched = selected.filter(x => !x.matched || x.matchedBy === 'name' || !x.code);
      if (unmatched.length && !confirm('照合が不十分な荷物（未照合・氏名のみ照合・略記号なし）が' + unmatched.length + '件あります（受付番号: ' + unmatched.map(x => x.uketsuke || '?').join(', ') + '）。商品コード・個数が合っているか確認しましたか？')) return;
      if (!selected.length) { alert('印刷する荷物を選んでください。'); return; }
      saveLabelSettings({ ...s, pos: (s.pos + selected.length) % (s.cols * s.rows) });
      clearBatch();
      ov.remove();
      printBatchLabels(selected, s);
    });
    btns.append(cancel, print);
    box.appendChild(btns);
  }
  // ヤマト「スマホで送る」荷物詳細の2次元コードを40面ラベルへ。送り先をメルカリShopsの控えと照らし合わせ、商品略号と数量を入れる。
  function startYamatoLabel() {
    if (location.hostname !== 'sp-send.kuronekoyamato.co.jp') return;
    let batchDetailDone = false;
    setInterval(() => {
      const h1list = [...document.querySelectorAll('h1')].find(n => n.textContent.includes('荷物一覧'));
      if (h1list) {
        if (!document.getElementById('fc-batch-btn')) {
          const bb = document.createElement('button');
          bb.id = 'fc-batch-btn';
          bb.type = 'button';
          bb.textContent = '🏷 まとめてラベルに印刷';
          bb.style.cssText = 'display:block;margin:12px auto;padding:11px 22px;border:none;border-radius:8px;background:#176743;color:#fff;font-size:15px;font-weight:bold;cursor:pointer;';
          bb.addEventListener('click', openBatchStartPicker);
          h1list.after(bb);
        }
        if (batchState()) batchStep();
        return;
      }
      const h1 = [...document.querySelectorAll('h1')].find(n => n.textContent.includes('荷物詳細'));
      if (h1 && batchState() && !batchDetailDone) { batchDetailDone = true; batchCaptureDetail(); }
      if (document.getElementById('fc-label-btn')) return;
      if (!h1) return;
      const btn = document.createElement('button');
      btn.id = 'fc-label-btn';
      btn.type = 'button';
      btn.textContent = '🏷 QRラベルに印刷（24面/40面）';
      btn.style.cssText = 'display:block;margin:12px auto;padding:11px 22px;border:none;border-radius:8px;background:#176743;color:#fff;font-size:15px;font-weight:bold;cursor:pointer;';
      btn.addEventListener('click', () => {
        const page = yamatoPageInfo();
        const matchedRaw = matchSnapshot(page.name, page.postal);
        const matched = (matchedRaw && !matchedRaw.ambiguous) ? matchedRaw : null;
        const cap = captureCode();
        openQrLabelPicker({
          qr: cap.src,
          kind: cap.kind,
          number: page.number,
          name: page.name,
          uketsuke: page.uketsuke,
          denpyo: page.denpyo || '',
          matched,
          nick: matched ? (matched.nick || '') : '',
          code: matched ? productCodeFor(matched.product) : '',
          qty: matched ? (matched.qty || 1) : 1
        });
      });
      h1.after(btn);
    }, 1000);
  }
  function startYamato() {
    if (window.top !== window.self) return; // 住所検索の候補画面（iframe）では動かさない
    const sp = location.hostname === 'sp-send.kuronekoyamato.co.jp';
    const token = yamatoToken(sp ? 'sp' : 'shuka');
    if (!token) return;
    const transfer = store.get(PREFIX + token);
    const ui = panel(null, '📦 ヤマトへ入力');
    const clear = () => { store.remove(PREFIX + token); sessionStorage.removeItem(YAMATO_KEY); sessionStorage.removeItem(YAMATO_STAGE); sessionStorage.removeItem(SP_NEXT); sessionStorage.removeItem(SP_HARAI); };
    if (!validTransfer(transfer) || !forSite(transfer, sp ? 'sp' : 'shuka')) {
      clear();
      ui.report('期限切れ、または入力済みです。元の注文画面からもう一度開いてください。', true);
      return;
    }
    sessionStorage.setItem(YAMATO_KEY, token);
    if (location.hash) history.replaceState(history.state, '', location.pathname + location.search);
    let data;
    try { data = prepareYamato(transfer); } catch (error) { clear(); ui.report(error.message, true); return; }
    const name = splitName(data.name);
    el('div', `注文 ${transfer.orderId}\n${data.name} 様 ／ 〒${data.postal}\n${data.address}${data.phone ? '\n電話：' + data.phone : ''}${data.item ? '\n品名：' + data.item : ''}`, ui.box, { class: 'recipient' });
    const guide = sp
      ? '「通常の荷物を送る」→発払い（自動）→個数→サイズ（品名・「送れないものに該当しません」・荷扱い「天地無用」「下積み厳禁」は自動、サイズを選ぶと自動で「次へ」）→お届け先「直接住所を入力する」へ進むと、宛先を自動入力します（アドレス帳には登録しません）。'
      : '「通常の荷物を送る」→サービス・集荷日時→送り状「こちらから入力する」→「お届け先を設定する」へ進むと、宛先を自動入力します。';
    let done = false;
    let searchedAt = 0;
    let picked = false;
    let askedOverwrite = false;
    let tabOpened = false;
    let nextReadyAt = 0;
    let nextClickedAt = 0;
    let chomePickedAt = 0;
    let floating = false;
    let addressBookOff = false;
    // 候補画面（全面の黒い背景）の下にパネルが隠れないよう、画面の下に固定する
    const floatPanel = on => {
      floating = on;
      ui.host.style.cssText = on ? 'position:fixed;left:8px;right:8px;bottom:8px;max-width:640px;margin:0 auto;z-index:2147483647;' : '';
    };
    const spChooseChome = ({ header, items }) => {
      floatPanel(true);
      const texts = items.map(([, text]) => text);
      if (chomePickedAt) {
        if (Date.now() - chomePickedAt > 6000) ui.report('候補を押しましたが、画面が切り替わりません。正しい「字・丁目」を押してください。続きは自動で入力します。', true);
        return;
      }
      const index = pickBlock(texts, header, data.address);
      if (index < 0) {
        ui.report(`注文の住所から「字・丁目」（町域）を1つに決められませんでした。正しい候補を押すと、続きを自動で入力します。\n候補画面の住所：${header}\n候補：${texts.slice(0, 12).join('／')}`);
        return;
      }
      chomePickedAt = Date.now();
      ui.report(`注文の住所に一致する「${texts[index]}」を選んでいます。`);
      const candidate = items[index][0];
      candidate.click(); // 字・丁目（町域）の候補（住所の選択だけ。閉じたグループの中でも押せる）
    };
    // お知らせは display:none・opacity:0 で隠される（viwb2050.js）。閉じたあと透明のまま残っても表示中と見なさない
    const shown = node => {
      if (!node || !node.getClientRects().length) return false;
      const style = getComputedStyle(node);
      return style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity) > 0;
    };
    // 「発払い」（送る人が運賃を払う）を1転送につき1回だけ選ぶ（社長の明示依頼 2026-12-05）。着払いなどへ選び直したら押し直さない。
    // 「発払い」と「着払い」の両方が選択肢（押せるもの）として出ている画面で、「発払い」の選択肢がちょうど1つのときだけ押す。
    // 荷物設定より後（自動の「次へ」を押した後）や、荷物設定・お届け先の画面では押さない（まとめの表示の「変更」などを押さないように）。
    const spHarai = () => {
      if (sessionStorage.getItem(SP_HARAI) === token || sessionStorage.getItem(SP_NEXT) === token) return false;
      if (document.querySelector('#form_viwb2050ActionBean_itemName, #form_viwb3040ActionBean_zipCode')) return false;
      // 「発払い」だけ、または「発払い」のあとに改行・空白・かっこで説明が続く選択肢（「発払い・着払いとは」などの案内は除く）
      const choices = clickablesByText(value => /^発払い(?:$|[\s(])/.test(value));
      if (choices.length !== 1 || !clickablesByText(value => /^着払い(?:$|[\s(])/.test(value)).length) return false;
      sessionStorage.setItem(SP_HARAI, token);
      const harai = choices[0];
      harai.click(); // 公式の「発払い」の選択（申込・支払いではない）
      ui.report('「発払い」を選びました。' + (harai.matches('label, input') ? '「次へ」を押して進んでください。' : ''));
      return true;
    };
    // 荷扱い「天地無用」「下積み厳禁」は、画面に欄があれば画面を開くたびに1回だけチェックする（社長の明示依頼 2026-12-05）。
    // 本人が外したら入れ直さない。欄の名前（label）の文字で探す。見つかった荷扱いの名前を返す。
    const HANDLING = [['天地無用', /天地無用|逆さま厳禁|天地厳守/], ['下積み厳禁', /下積み?厳禁/]];
    const spHandling = () => {
      const boxes = [...document.querySelectorAll('input[type="checkbox"]')].filter(box => !box.disabled && !box.closest('#' + HOST_ID));
      const found = [];
      for (const [name, re] of HANDLING) {
        const box = boxes.find(candidate => re.test(checkboxLabel(candidate).text));
        if (!box) continue;
        found.push(name);
        if (box.checked || box.dataset.fcChecked) continue;
        box.dataset.fcChecked = '1';
        const handlingBox = checkboxLabel(box).target;
        handlingBox.click(); // 公式の荷扱いのチェック（送り状に印字する指定だけ）
      }
      return found;
    };
    const spItemPage = (itemField, handling) => {
      if (data.item && !itemField.value.trim() && !itemField.dataset.fcFilled) {
        itemField.dataset.fcFilled = '1';
        setField(itemField, data.item.slice(0, Number(itemField.getAttribute('maxlength')) || 17));
      }
      // 同意のチェックは画面を開くたびに1回だけ入れる（本人が外したら入れ直さず、自動でも進まない）
      const agree = document.querySelector('input.js-notProhibitedItem, input[name="viwb2050ActionBean.notProhibited"]');
      if (agree && !agree.checked && !agree.dataset.fcChecked) {
        agree.dataset.fcChecked = '1';
        const agreeBox = agree.closest('label') || agree;
        agreeBox.click(); // 公式のチェック（change で「次へ」が押せるようになる）
      }
      const spNext = document.querySelector('a.js-nextBtn');
      const step = spNextStep({
        done: sessionStorage.getItem(SP_NEXT) === token,
        item: !!itemField.value.trim(),
        size: !!document.querySelector('input[name="viwb2050ActionBean.size"]:checked'),
        // 「専用BOXが必要です」・エラーなどのお知らせが出ている間は押さない
        // （#modal3＝専用BOX、#modal_caution＝エラー。透明さは子に引き継がれないため外側の箱だけを見る）
        modal: [...document.querySelectorAll('[id^="modal"]')].some(shown),
        agreed: !!agree?.checked,
        nextText: spNext ? spNext.innerText.trim() : '',
        nextDisabled: !spNext || spNext.classList.contains('disabled'),
      });
      if (step !== 'next') nextReadyAt = 0;
      if (step === 'done' && nextClickedAt) {
        // この画面で押した直後：画面の切り替わりを待つ（二重に押させない）。エラーで残った場合だけ知らせる。
        if (Date.now() - nextClickedAt < 8000) ui.report('「次へ」を押しました。画面が切り替わるのを待っています。');
        else ui.report('「次へ」を押しましたが、画面が切り替わりません。画面の表示を確認してください（自動では押し直しません）。', true);
        return;
      }
      if (step === 'done') { ui.report('自動の「次へ」は押し済みです（1回だけ）。内容を確認して「次へ」を押してください。'); return; }
      if (step === 'item') { ui.report('品名を入れてください。サイズを選ぶと自動で「次へ」へ進みます。'); return; }
      if (step === 'size') {
        ui.report(`品名を入れ、「宅急便で送れないものに該当しません」${handling.length ? `と荷扱い（${handling.join('・')}）` : ''}にチェックしました。サイズを選ぶと自動で「次へ」へ進みます。`
          + (handling.length ? '' : '\n荷扱い（天地無用・下積み厳禁）の欄は、この画面には見つかりませんでした。'));
        return;
      }
      if (step === 'modal') { ui.report('表示中のお知らせを確認して「OK」を押してください。閉じると自動で「次へ」へ進みます。'); return; }
      if (step === 'agree') { ui.report('「宅急便で送れないものに該当しません」のチェックが外れているため、自動では進みません。', true); return; }
      if (step === 'wait') { ui.report('「次へ」がまだ押せません。画面の案内に沿って入力してください。'); return; }
      // 押す前に1秒待つ（選んだサイズを本人が見られるように。その間に条件が崩れたら押さない）
      if (!nextReadyAt) { nextReadyAt = Date.now(); ui.report('サイズ・品名・チェックがそろいました。まもなく「次へ」を押します。'); return; }
      if (Date.now() - nextReadyAt < 1000) return;
      sessionStorage.setItem(SP_NEXT, token);
      nextClickedAt = Date.now();
      spNext.click(); // 公式の「次へ」（荷物設定→お届け先。申込・支払いではない）
      ui.report('「次へ」を押しました。画面が切り替わるのを待っています。');
    };
    const tick = () => {
      if (done) return;
      if (!validTransfer(store.get(PREFIX + token))) { done = true; clear(); ui.report('期限切れです。注文画面からやり直してください。', true); return; }
      // スマホ版の荷物設定：品名を入れ、「送れないものに該当しません」にチェックし、サイズが選ばれたら「次へ」を押す
      // （社長の明示依頼 2026-12-05。サイズは本人が選ぶ。自動の「次へ」は1転送1回だけ）。
      // スマホ版：「発払い」を選ぶ（1転送1回）、荷扱い（天地無用・下積み厳禁）にチェックする
      if (sp && spHarai()) return;
      if (sp && spNoAddressBook()) addressBookOff = true;
      const handling = sp ? spHandling() : [];
      const itemField = sp && document.querySelector('#form_viwb2050ActionBean_itemName');
      if (itemField) { spItemPage(itemField, handling); return; }
      // スマホ版の「字・丁目を選択してください」は sp-send の画面（Viwb3020Action_doNextDirect）の中に出る（2026-12-05 社長の報告）。
      // 注文の住所に一致する候補が1件だけなら押す（公式の候補選択。お届け先の決定ではない）。決められないときは、
      // 候補画面の上でも見えるようにパネルを画面の下に固定し、読み取った住所と候補を出す。
      // PC（Webで集荷申し込み）の「町域を選択してください」も同じ（このツールがお届け先の住所検索を押したあとだけ。ご自身の集荷先の検索では選ばない）
      if (sp || sessionStorage.getItem(YAMATO_STAGE) === 'searched:' + token) {
        const chooser = chomeChooser();
        if (chooser) { spChooseChome(chooser); return; }
        if (chomePickedAt || floating) { chomePickedAt = 0; floatPanel(false); }
      }
      const f = yamatoForm(sp);
      if (!f) { ui.report(guide); return; }
      if (f.pickup) { ui.report('ここは「集荷お伺い先」（ご自身の住所）の画面です。ご自身で設定して進んでください。お届け先の画面で宛先を自動入力します。'); return; }
      if (f.shop) { ui.report('「営業所止めを利用する」が選ばれています。「お届け先を入力する」を選ぶと、宛先を自動入力します。'); return; }
      if (!sp && f.tab && f.zip.offsetParent === null) {
        if (!tabOpened) { tabOpened = true; f.tab.click(); } // 「直接入力する」タブを表示するだけ
        else ui.report('「直接入力する」を開くと、宛先を自動入力します。');
        return;
      }
      const zipNow = f.zip ? normalize(f.zip.value).replace(/\D/g, '') : '';
      const step = yamatoStep({ zip: !!f.zip, last: !!f.last, first: !!f.first, zipNow, postal: data.postal,
        searched: !!f.pref?.value.trim(), addressFields: [f.pref, f.district, f.banchi, f.building].every(Boolean) });
      // 欄が足りない画面では何も入れずに待つ（画面が切り替われば続きを入力する）
      if (step === 'missing') { ui.report('お届け先の入力欄を特定できませんでした。手入力するか、お届け先の画面を開き直してください。', true); return; }
      // 1) 郵便番号を入れて公式の「住所検索」を押す（検索前は住所の欄がまだ無い）。
      if (step === 'search') {
        // 丁目の候補画面：注文の住所に一致する候補が1件だけなら選ぶ。公式の候補画面（SearchAddress）を優先する。
        const frames = [...document.querySelectorAll('iframe')].filter(node => node.offsetParent !== null && node.contentDocument?.body);
        const frame = frames.find(node => /SearchAddress/.test(node.getAttribute('src') || '')) || frames[0];
        const links = frame ? [...frame.contentDocument.querySelectorAll('a')].filter(a => a.innerText.trim()) : [];
        if (frame && links.length) {
          if (picked) return;
          const header = candidateHeader(frame.contentDocument.body.innerText);
          const index = pickBlock(links.map(a => a.innerText.trim()), header, data.address);
          if (index < 0) { ui.report(`注文の住所から「字・丁目」を1つに決められませんでした（候補画面の住所：${header || '読み取れず'}）。正しい候補を選ぶと、続きを自動で入力します。`); return; }
          picked = true;
          links[index].click(); // 公式の候補選択（住所欄への反映のみ）
          return;
        }
        if (searchedAt && Date.now() - searchedAt < 6000) return;
        if (searchedAt) { ui.report('住所検索の結果が出ませんでした。郵便番号を確認し、「住所検索」を押してください。続きは自動で入力します。', true); searchedAt = 0; return; }
        if (sessionStorage.getItem(YAMATO_STAGE) === 'searched:' + token && zipNow === data.postal) {
          ui.report('郵便番号は入力済みです。住所が出ない場合は「住所検索」を押してください。続きは自動で入力します。');
          return;
        }
        const typed = [f.last, f.first, f.banchi, f.building, f.tel].filter(Boolean).some(x => x.value.trim());
        if (typed && !askedOverwrite) {
          askedOverwrite = true;
          if (!window.confirm('お届け先に入力中の内容があります。注文の宛先で置き換えますか？')) { done = true; ui.report('入力を中止しました。', true); return; }
        }
        // 前回の検索結果が残っていると、今回の結果と取り違えるため空にしてから検索する。
        // 電話番号も空にする（入れ直した宛先に前の電話番号が残らないように）
        for (const field of [f.pref, f.district, f.banchi, f.building, f.tel].filter(Boolean)) setField(field, '');
        setField(f.zip, data.postal);
        sessionStorage.setItem(YAMATO_STAGE, 'searched:' + token);
        searchedAt = Date.now();
        // スマホ版の住所検索は別ドメイン adsearch の「字・丁目を選択」へ移ることがある。そこでこの引継ぎを見分ける印（宛先はURLに載せない）。
        const mark = sp ? store.set(PREFIX + token, { ...store.get(PREFIX + token), searching: true }) : Promise.resolve();
        Promise.resolve(mark).then(() => f.search?.click()); // 公式の「住所検索」（申込ではない）
        ui.report('郵便番号で住所を検索しています。');
        return;
      }
      // 2) 検索結果の都道府県・市区町村を除いた残りを番地・建物名へ入れ、氏名を入れる。
      done = true;
      clear();
      setField(f.last, name.last);
      setField(f.first, name.first);
      // PCは次の画面（お届け先の決定後）でお届け希望日時を最短日・時間指定なしにする
      if (!sp) sessionStorage.setItem(YAMATO_DELIVERY, String(Date.now()));
      // スマホ版はお届け先の「次へ」（本人が押す）のあと、ご依頼主の「自宅」を選んで「次へ」へ進む
      if (sp) { sessionStorage.setItem(SP_AFTER, String(Date.now())); sessionStorage.removeItem(SP_AFTER_HOME); }
      if (sp && spNoAddressBook()) addressBookOff = true;
      // 電話番号は注文から取れたとき（数字10〜11桁）だけ入れる。PCは「お電話番号・任意」、スマホ版は電話番号欄。
      const phoneSet = !!(f.tel && data.phone);
      if (phoneSet) setField(f.tel, data.phone);
      try {
        const rest = yamatoRest(data.address, f.pref.value, f.district.value, f.prefilled ? f.banchi.value : '');
        const prefill = f.prefilled && rest.chome ? f.banchi.value.trim() : '';
        const banchi = prefill + rest.banchi;
        const limit = field => Number(field.getAttribute('maxlength')) || 999;
        const go = goField();
        const split = splitBanchi(banchi, go ? Math.min(limit(f.banchi), 5) : limit(f.banchi), go ? limit(go) : 0);
        if (!split || (split.go && !go) || [...rest.building].length > limit(f.building)) throw new Error('番地または建物名がヤマトの文字数を超えます。番地以降を手入力してください。');
        setField(f.banchi, split.banchi);
        if (go) setField(go, split.go);
        setField(f.building, rest.building);
        if (f.banchi.value !== split.banchi || (go && go.value !== split.go) || f.building.value !== rest.building) throw new Error('番地・建物名が画面側で変更されました。元の住所と照合してください。');
        ui.report(`お届け先${phoneSet ? '（電話番号を含む）' : ''}を入力しました。元の注文の住所と照合してから「決定する」（スマホは「次へ」）を押してください。申込・支払いは行っていません。`
          + (sp ? `\n${addressBookOff ? 'アドレス帳には登録しない設定にしました。' : ''}「次へ」のあと、ご依頼主の「自宅」は自動で選んで進みます。` : ''));
      } catch (error) {
        ui.report(error.message + '\n氏名・郵便番号は入力済みです。元の住所：' + data.address, true);
      }
    };
    tick();
    setInterval(tick, 700);
  }
  // ---- ヤマト持込（PC）：自宅で送り状発行（C2） ----
  // 流れ（2026-11-29 実画面で確認）：商品・サービス選択（DWU03010）→「宅急便」→送り状情報入力（DWU03020）。
  // お届け先の「住所検索」は別ドメイン adsearch の画面に移り、「字・丁目」→「番地・号」→「次へ」で
  // C2の入力画面（adsearch_complete.jsp）に戻る。戻ると都道府県・市区郡町村・番地（「１丁目」など）が入っている。
  // 自動で押すのは「宅急便」（空の入力画面を開くだけ）、「住所検索」、一致する「字・丁目」、番地画面の「次へ」だけ。
  // 「登録」・印刷には触れない。
  const C2_TITLE = '📦 ヤマト持込（自宅で送り状発行）へ入力';
  function c2Form() {
    const q = name => document.querySelector(`input[name="${name}"]`);
    if (!q('dst_zipcd1')) return null;
    return { zip1: q('dst_zipcd1'), zip2: q('dst_zipcd2'), search: q('btn_zip_srch_dst'), pref: q('dst_address1'), district: q('dst_address2'),
      banchi: q('dst_address3'), building: q('dst_address4'), last: q('dst_last_nm'), first: q('dst_first_nm'),
      tels: [q('dst_tel1'), q('dst_tel2'), q('dst_tel3')], item: q('bagg_desc2') };
  }
  function startYamatoC2() {
    if (window.top !== window.self) return;
    const token = yamatoToken('c2');
    if (!token) return;
    const transfer = store.get(PREFIX + token);
    const ui = panel(null, C2_TITLE);
    const clear = () => {
      store.remove(PREFIX + token);
      for (const key of [YAMATO_KEY, YAMATO_STAGE, YAMATO_C2_ENTRY]) sessionStorage.removeItem(key);
    };
    if (!validTransfer(transfer) || !forSite(transfer, 'c2')) {
      clear();
      ui.report('期限切れ、または入力済みです。元の注文画面からもう一度開いてください。', true);
      return;
    }
    sessionStorage.setItem(YAMATO_KEY, token);
    if (location.hash) history.replaceState(history.state, '', location.pathname + location.search);
    let data;
    try { data = prepareYamato(transfer); } catch (error) { clear(); ui.report(error.message, true); return; }
    const name = splitName(data.name);
    el('div', `注文 ${transfer.orderId}\n${data.name} 様 ／ 〒${data.postal}\n${data.address}${data.phone ? '\n電話：' + data.phone : ''}${data.item ? '\n品名：' + data.item : ''}`, ui.box, { class: 'recipient' });
    const f = c2Form();
    if (!f) {
      // 商品・サービス選択：「発払い」が選ばれていれば「宅急便」を1回だけ押して入力画面を開く。
      const takkyu = document.querySelector('input[name="btn_invoice_takkyu_bin"]');
      const prepaid = document.querySelector('input[name="pay_kb"][value="1"]');
      if (takkyu && prepaid?.checked && sessionStorage.getItem(YAMATO_C2_ENTRY) !== token) {
        sessionStorage.setItem(YAMATO_C2_ENTRY, token);
        ui.report('「発払い」の「宅急便」の入力画面を開いています。');
        takkyu.click(); // 公式の空の入力画面を開くだけ（送り状の登録・発行ではない）
      } else if (takkyu) {
        ui.report('「発払い」を選んで「宅急便」を押すと、宛先を自動入力します（宅急便コンパクトはC2では選べません）。');
      } else {
        ui.report('「宅急便」の送り状情報入力を開くと、宛先を自動入力します。有効期限は10分です。');
      }
      return;
    }
    const fields = [f.zip1, f.zip2, f.search, f.pref, f.district, f.banchi, f.building, f.last, f.first];
    if (fields.some(field => !field || field.disabled || field.readOnly)) {
      ui.report('お届け先の入力欄を特定できませんでした。手入力してください。', true);
      return;
    }
    const zipNow = normalize(f.zip1.value + f.zip2.value).replace(/\D/g, '');
    const searched = sessionStorage.getItem(YAMATO_STAGE) === 'searched:' + token;
    // 1) 郵便番号を入れて公式の「住所検索」を押す（adsearch の画面へ移る）。
    if (!(searched && zipNow === data.postal && f.pref.value.trim())) {
      if (searched) {
        ui.report('住所検索から戻りましたが、住所が入っていません。郵便番号を確認して「住所検索」を押してください。続きは自動で入力します。', true);
        store.set(PREFIX + token, { ...store.get(PREFIX + token), searching: true });
        return;
      }
      const typed = [f.last, f.first, f.banchi, f.building, ...f.tels, f.item].filter(Boolean).some(x => x.value.trim());
      if (typed && !window.confirm('お届け先に入力中の内容があります。注文の宛先で置き換えますか？')) { ui.report('入力を中止しました。', true); return; }
      for (const field of [f.pref, f.district, f.banchi, f.building, ...f.tels].filter(Boolean)) setField(field, '');
      setField(f.zip1, data.postal.slice(0, 3));
      setField(f.zip2, data.postal.slice(3));
      sessionStorage.setItem(YAMATO_STAGE, 'searched:' + token);
      // adsearch（別ドメイン）でこの引継ぎを見分ける印。宛先はURLに載せない。
      store.set(PREFIX + token, { ...transfer, searching: true }).then(() => {
        ui.report('郵便番号で住所を検索しています（ヤマトの住所検索の画面に移ります）。');
        f.search.click(); // 公式の「住所検索」（送り状の登録ではない）
      });
      return;
    }
    // 2) 検索結果を除いた残りを番地・建物名へ。氏名・電話番号・品名も入れる。
    clear();
    setField(f.last, name.last);
    setField(f.first, name.first);
    const tel = c2Phone(data.phone);
    if (tel && f.tels.every(Boolean)) f.tels.forEach((field, i) => setField(field, tel[i]));
    if (f.item && data.item) setField(f.item, data.item.slice(0, Number(f.item.getAttribute('maxlength')) || 17));
    const notes = [];
    if (!tel) notes.push('電話番号は手入力してください（必須）。');
    if (!data.item) notes.push('品名を入力してください（必須）。');
    try {
      const rest = yamatoRest(data.address, f.pref.value, f.district.value, f.banchi.value);
      const prefill = rest.chome ? f.banchi.value.trim() : '';
      const banchi = prefill + rest.banchi;
      const limit = field => Number(field.getAttribute('maxlength')) || 999;
      const go = goField();
      const split = splitBanchi(banchi, go ? Math.min(limit(f.banchi), 5) : limit(f.banchi), go ? limit(go) : 0);
      if (!split || (split.go && !go) || [...rest.building].length > limit(f.building)) throw new Error('番地または建物名がヤマトの文字数を超えます。番地以降を手入力してください。');
      setField(f.banchi, split.banchi);
      if (go) setField(go, split.go);
      setField(f.building, rest.building);
      if (f.banchi.value !== split.banchi || (go && go.value !== split.go) || f.building.value !== rest.building) throw new Error('番地・建物名が画面側で変更されました。元の住所と照合してください。');
      ui.report(['お届け先を入力しました。元の注文の住所と照合し、発送予定日などを確認して「登録」を押してください。',
        '登録後、送り状をカラー印刷（A4普通紙2枚）して、営業所・コンビニ・取扱店へ持ち込みます。登録・印刷は行っていません。', ...notes].join('\n'));
    } catch (error) {
      ui.report([error.message, '氏名・郵便番号は入力済みです。元の住所：' + data.address, ...notes].join('\n'), true);
    }
  }
  // adsearch（ヤマトの住所検索）：C2またはスマホで送るから「住所検索」を押した引継ぎが1件だけあるときに限り動く。
  // スマホで送るでは画面の中の枠（iframe）で開くこともあるため、枠の中でも動く。
  function startAdsearch() {
    const pending = adsearchPending(store.keys().filter(key => key.startsWith(PREFIX)).map(key => store.get(key)));
    if (pending.length !== 1) return;
    const data = pending[0];
    const ui = panel(null, forSite(data, 'c2') ? C2_TITLE : '📦 ヤマトへ入力');
    const links = [...document.querySelectorAll('a[href*="ZipSearch"]')].filter(a => a.textContent.trim());
    if (links.length) {
      // 「字・丁目を選択」：注文の住所に一致する候補が1件だけなら選ぶ。
      const header = candidateHeader(document.body.innerText);
      const index = pickBlock(links.map(a => a.textContent.trim()), header, data.address);
      if (index < 0) { ui.report('「字・丁目」を選んでください。注文の住所：' + data.address); return; }
      ui.report(`注文の住所に一致する「${links[index].textContent.trim()}」を選んでいます。`);
      links[index].click(); // 公式の候補選択（住所検索の続き）
      return;
    }
    const next = document.querySelector('input[name="BTN_NEXT"]');
    const parts = ['BANCHI', 'GOU', 'BUILD'].map(name => document.querySelector(`input[name="${name}"]`));
    if (next && parts.every(Boolean)) {
      // 「番地・号」：番地・建物名はC2の画面で注文の住所から入れるため、空のまま戻る。
      if (parts.some(field => field.value.trim())) { ui.report('番地を入力中です。「次へ」を押すとC2の画面で続きを入力します。'); return; }
      ui.report('番地・建物名はC2の画面で入力します。C2の入力画面に戻ります。');
      next.click(); // 住所検索の「次へ」（C2の入力画面へ戻るだけ。送り状の登録ではない）
    }
  }
  // 画面右下の「新しい版があります」。押すと配信元を ?v=版 付きで開き、Tampermonkey の更新画面を出す
  // （?v= を付けると配信元の5分キャッシュを通らない）。自動では何も更新しない。
  function startUpdateNotice(win, name, updateUrl, storageKey) {
    if (!win || win.top !== win.self || !win.document) return;
    const doc = win.document;
    const read = () => {
      try { return JSON.parse(win.localStorage.getItem(storageKey) || '{}') || {}; } catch (_) { return {}; }
    };
    const write = value => {
      try { win.localStorage.setItem(storageKey, JSON.stringify(value)); } catch (_) { /* 保存できない環境では毎回確認する */ }
    };
    const show = latest => {
      const id = 'fc-update-' + storageKey;
      if (doc.getElementById(id) || !doc.documentElement) return;
      const host = doc.createElement('div');
      host.id = id;
      const others = doc.querySelectorAll('[id^="fc-update-"]').length; // 別のスクリプトのお知らせと重ねない
      host.style.cssText = `position:fixed;right:16px;bottom:${16 + others * 64}px;z-index:2147483645;`;
      doc.documentElement.appendChild(host); // Turbo などで body が差し替わっても消えないよう html 直下
      const root = host.attachShadow({ mode: 'open' });
      root.innerHTML = `<style>
  .b{display:flex;align-items:center;gap:10px;max-width:480px;padding:10px 12px;border-radius:10px;background:#1f2937;color:#fff;font:13px/1.5 "Meiryo","Hiragino Sans",sans-serif;box-shadow:0 6px 24px rgba(0,0,0,.3)}
  .t{flex:1}
  button{font:inherit;border:0;border-radius:7px;padding:6px 12px;cursor:pointer}
  .go{background:#22c55e;color:#052e12;font-weight:bold}
  .x{background:transparent;color:#cbd5e1;font-size:16px;padding:4px 8px}
</style><div class="b" role="status"><span class="t"></span><button class="go" type="button">更新する</button><button class="x" type="button" title="閉じる（この版は1日表示しない）" aria-label="閉じる">×</button></div>`;
      root.querySelector('.t').textContent = `🔄 ${name} の新しい版 v${latest} があります（今は v${VERSION}）`;
      const snooze = ms => {
        write({ ...read(), snoozedVersion: latest, snoozedUntil: Date.now() + ms });
        host.remove();
      };
      root.querySelector('.go').addEventListener('click', () => {
        win.open(updateUrl + '?v=' + encodeURIComponent(latest), '_blank');
        snooze(UPDATE_CHECK_EVERY);
      });
      root.querySelector('.x').addEventListener('click', () => snooze(UPDATE_SNOOZE));
    };
    (async () => {
      let plan = updatePlan(read(), VERSION, Date.now());
      if (plan.due) {
        let latest = '';
        try {
          const res = await win.fetch(updateUrl + '?t=' + Date.now(), { cache: 'no-store', credentials: 'omit' });
          if (res.ok) latest = userscriptVersion(await res.text());
        } catch (_) { /* 通信できなければ次の機会に確認する */ }
        const state = read();
        write({ ...state, checkedAt: Date.now(), latest: latest || (typeof state.latest === 'string' ? state.latest : '') });
        plan = updatePlan(read(), VERSION, Date.now());
      }
      if (!plan.notify) return;
      if (doc.readyState === 'loading') doc.addEventListener('DOMContentLoaded', () => show(plan.notify), { once: true });
      else show(plan.notify);
    })().catch(() => { /* お知らせの失敗で本来の処理を止めない */ });
  }
  // PCのQRコードで注文一覧が開いたら（#fcsp=内容品&to=注文）、同じサイト内の移動で注文画面へ移る。
  // 同じドメイン内の移動はメルカリアプリに切り替わらず、Safariのまま開く。移ったら true。
  function spRedirect() {
    const link = spHandoffLink(location.hash);
    if (!location.hash.startsWith('#' + SP_HASH + '=') || location.hash.indexOf('&to=') < 0) return false;
    history.replaceState(history.state, '', location.pathname + location.search);
    const list = /^\/seller\/shops\/([^/]+)\/orders\/?$/.exec(location.pathname);
    if (!link || !list || !isPhone(navigator.userAgent)) return false;
    const target = '/seller/shops/' + list[1] + '/orders/' + link.rest;
    if (orderRoute(target)?.shopId !== list[1]) return false;
    location.replace(location.origin + target + '#' + SP_HASH + '=' + encodeURIComponent(link.item));
    return true;
  }
  function start() {
    cleanupTransfers();
    startUpdateNotice(window, 'メルカリShops → クリックポスト／ヤマト', UPDATE_URL, 'fc_update_mercari_shops_shipping');
    if (/^(sp-send|shuka)\.kuronekoyamato\.co\.jp$/.test(location.hostname)) { [startYamato, startYamatoDelivery, startSpAfter, startYamatoLabel].forEach(f => { try { f(); } catch (e) { console.error(e); } }); }
    else if (location.hostname === 'c2.kuronekoyamato.co.jp') startYamatoC2();
    else if (location.hostname === 'adsearch.kuronekoyamato.co.jp') startAdsearch();
    else if (location.hostname === 'clickpost.jp') startTarget();
    else if (location.hostname === 'mercari-shops.com' && !spRedirect()) { startSource(); } // 一覧の行ボタンは使わないため startList は呼ばない（2026-12-10）
  }
  if (asyncGM) store.init().then(start, start); else start();
})();
