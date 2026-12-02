// 検索のテスト: よくある質問で、答えが書かれたページが上位（5位以内）に出るかを確かめます。
// 使い方: node scripts/search-test.mjs   （kb.json を作り直したあとに実行）
import { readFileSync } from "node:fs";
import { SearchIndex } from "../public/search.js";

const kb = JSON.parse(readFileSync(new URL("../public/kb.json", import.meta.url), "utf-8"));
const index = new SearchIndex(kb);

// [質問, 上位に出てほしいページのURLの一部]
const CASES = [
  ["自動車税をスマホで払えますか", "el-qr2023"],
  ["PayPayで納付したい", "el-qr2023"],
  ["引っ越したので自動車税の通知書の送り先を変えたい", "1272590214628"],
  ["車検に納税証明書は必要ですか", "jidoushazei_nouzeishoumei|11600056|1267578845400"],
  ["納税証明書の手数料はいくら", "zeisyoumeikaitei2025|11600056|nouzeishoumei_dennsi"],
  ["納税証明書をオンラインで申請したい", "nouzeishoumei_dennsi"],
  ["家を買ったときの不動産取得税の軽減", "11600014"],
  ["延滞金の割合", "11600013"],
  ["廃車にしたら自動車税は還付されますか", "jidousyakanpu"],
  ["口座振替の申し込み", "11600035"],
  ["個人事業税の納期限", "11600006|kojinjigyou"],
  ["府税事務所の電話番号", "11600061"],
  ["障害者の自動車税の減免", "genmen26|genmen_yusou"],
  ["災害で被害を受けたときの減免", "11600053"],
  ["税金が払えないときの猶予", "11600065"],
  ["軽油引取税の電子申告", "keiyu_r6eltax"],
  ["ゴルフ場利用税の電子申告", "tabacco_golf_r5eltax"],
  ["不審な電話がかかってきた", "1235005478779|houmontyuui|fuzeityuui"],
  ["法人事業税の申告書の提出先", "houjinnoshirase|11600061"],
  ["KYNKSの使い方", "kynks_2024"],
  ["ふるさと納税", "1215650376448"],
  ["府税事務所が統合された", "fuzeitougou1"],
  ["納税証明書を家族が代わりに取るには委任状がいる？", "11600056|nouzeishoumei_dennsi"],
  ["軽自動車OSSとは", "kyoto_koss"],
];

let ok = 0;
for (const [q, want] of CASES) {
  const hits = index.search(q, 5);
  const re = new RegExp(want);
  const rank = hits.findIndex((h) => re.test(h.url));
  const pass = rank >= 0;
  if (pass) ok++;
  console.log(`${pass ? "OK " : "NG "} ${rank >= 0 ? rank + 1 : "-"}位  ${q}${pass ? "" : `\n      上位: ${hits.slice(0, 3).map((h) => h.url.replace("https://www.pref.kyoto.jp", "")).join(" , ")}`}`);
}
console.log(`\n${ok}/${CASES.length} 件で、答えのページが5位以内に出ました（${index.chunks.length} 断片・${kb.pages.length} ページ）`);
process.exit(ok === CASES.length ? 0 : 1);
