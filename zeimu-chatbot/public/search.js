// 京都府税チャットボット — 知識データの検索
// ブラウザ（検索だけのモード）と Worker（AI回答の根拠集め）の両方から使います。
// 日本語は単語に区切らず「2文字ずつ」（bi-gram）に分けて、BM25 という方法で点数を付けます。

const CHUNK_SIZE = 900; // 1つの断片のおおよその文字数
const CHUNK_OVERLAP = 150; // 断片どうしの重なり（文の途中で切れても前後がわかるように）

// よく使われる言い方を、府のページで使われている言葉に寄せる（検索語を足すだけ）
const SYNONYMS = [
  [["スマホ", "スマートフォン", "paypay", "ペイペイ", "キャッシュレス", "qr", "クレジット", "クレカ"], "eL-QR 地方税お支払サイト スマートフォン決済アプリ クレジットカード"],
  [["引っ越", "引越", "転居", "住所が変"], "住所変更届"],
  [["車検"], "継続検査 納税証明書 KYNKS"],
  [["廃車", "抹消"], "抹消登録 還付"],
  [["返金", "戻って", "還付"], "還付金 口座振込"],
  [["家を買", "土地を買", "マンション", "住宅を買", "不動産を"], "不動産取得税 軽減"],
  [["払えな", "払えない", "支払えな", "延期"], "納税の猶予"],
  [["遅れ", "過ぎ", "滞納"], "延滞金 督促"],
  [["地震", "台風", "大雨", "水害", "被災", "災害"], "災害 減免 期限延長"],
  [["障害", "障がい"], "身体障害者等 減免"],
  [["証明書"], "納税証明書 交付"],
  [["問い合わせ", "問合せ", "電話番号", "連絡先", "窓口"], "府税に関するお問合せ先"],
  [["会社", "法人"], "法人府民税 法人事業税"],
  [["個人事業", "フリーランス", "自営"], "個人事業税"],
  [["軽自動車", "バイク", "原付"], "軽自動車 市町村"],
  [["詐欺", "怪しい", "不審"], "フィッシング 不審 注意"],
  [["ふるさと納税"], "ふるさと納税 寄附"],
  [["口座振替", "引き落とし", "引落"], "口座振替"],
];

export function normalize(s) {
  return s.normalize("NFKC").toLowerCase();
}

export function expandQuery(q) {
  const n = normalize(q);
  const extra = [];
  for (const [keys, add] of SYNONYMS) {
    if (keys.some((k) => n.includes(normalize(k)))) extra.push(add);
  }
  return extra.length ? `${q} ${extra.join(" ")}` : q;
}

// 文字列 → 検索用の語（英数字は単語、日本語は2文字ずつ）
export function tokenize(s) {
  const out = [];
  const n = normalize(s);
  const re = /[a-z0-9][a-z0-9.\-]*|[぀-ヿ㐀-鿿豈-﫿々〆ー]+/g;
  let m;
  while ((m = re.exec(n))) {
    const w = m[0];
    if (/^[a-z0-9]/.test(w)) {
      out.push(w);
      continue;
    }
    if (w.length === 1) out.push(w);
    for (let i = 0; i + 1 < w.length; i++) out.push(w.slice(i, i + 2));
  }
  return out;
}

// ページを見出しごとに分け、長い部分はさらに一定の長さで分ける
export function chunkPages(pages) {
  const chunks = [];
  pages.forEach((p, pageIndex) => {
    const sections = [];
    let heading = "";
    let buf = [];
    const flush = () => {
      const body = buf.join("\n").trim();
      if (body) sections.push({ heading, body });
      buf = [];
    };
    for (const line of p.text.split("\n")) {
      const h = /^#{1,4}\s+(.*)$/.exec(line);
      if (h) {
        flush();
        heading = h[1].trim();
      } else buf.push(line);
    }
    flush();
    // 短すぎる見出し区切りは前とまとめる
    const merged = [];
    for (const s of sections) {
      const last = merged[merged.length - 1];
      if (last && last.body.length + s.body.length < CHUNK_SIZE * 0.6) {
        last.body += `\n【${s.heading}】\n${s.body}`;
      } else merged.push({ ...s });
    }
    for (const s of merged) {
      let start = 0;
      while (start < s.body.length) {
        let end = Math.min(s.body.length, start + CHUNK_SIZE);
        if (end < s.body.length) {
          const nl = s.body.lastIndexOf("\n", end);
          if (nl > start + CHUNK_SIZE / 2) end = nl;
        }
        chunks.push({
          id: chunks.length,
          page: pageIndex,
          url: p.url,
          title: p.title,
          type: p.type,
          heading: s.heading,
          text: s.body.slice(start, end).trim(),
        });
        if (end >= s.body.length) break;
        start = Math.max(end - CHUNK_OVERLAP, start + 1);
      }
    }
  });
  return chunks;
}

export class SearchIndex {
  constructor(kb) {
    this.kb = kb;
    this.chunks = chunkPages(kb.pages);
    this.df = new Map();
    this.tf = [];
    this.len = [];
    for (const c of this.chunks) {
      // ページ名と見出しは本文より重く数える（2回分）
      const head = `${c.title} ${c.heading}`;
      const toks = [...tokenize(head), ...tokenize(head), ...tokenize(c.text)];
      const tf = new Map();
      for (const t of toks) tf.set(t, (tf.get(t) || 0) + 1);
      for (const t of tf.keys()) this.df.set(t, (this.df.get(t) || 0) + 1);
      this.tf.push(tf);
      this.len.push(toks.length);
    }
    this.avgLen = this.len.reduce((a, b) => a + b, 0) / Math.max(1, this.len.length);
  }

  search(query, k = 10, { maxPerPage = 3 } = {}) {
    const qt = [...new Set(tokenize(expandQuery(query)))];
    if (!qt.length) return [];
    const N = this.chunks.length;
    const k1 = 1.2;
    const b = 0.75;
    const scored = [];
    for (let i = 0; i < N; i++) {
      const tf = this.tf[i];
      let s = 0;
      for (const t of qt) {
        const f = tf.get(t);
        if (!f) continue;
        const df = this.df.get(t) || 0;
        const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
        s += (idf * f * (k1 + 1)) / (f + k1 * (1 - b + (b * this.len[i]) / this.avgLen));
      }
      // トップページ・直下のページを少しだけ優先（同点のとき）
      if (s > 0) scored.push([s * (this.kb.pages[this.chunks[i].page].depth <= 1 ? 1.05 : 1), i]);
    }
    scored.sort((a, b2) => b2[0] - a[0]);
    const perPage = new Map();
    const out = [];
    for (const [score, i] of scored) {
      const c = this.chunks[i];
      const n = perPage.get(c.page) || 0;
      if (n >= maxPerPage) continue;
      perPage.set(c.page, n + 1);
      out.push({ ...c, score });
      if (out.length >= k) break;
    }
    return out;
  }

  // ページの一覧（タイトルとURL）。AIに「どんなページがあるか」を渡すのに使います
  pageList() {
    return this.kb.pages.map((p) => `- ${p.title}${p.type.startsWith("pdf") ? "（PDF）" : ""}: ${p.url}`).join("\n");
  }
}
