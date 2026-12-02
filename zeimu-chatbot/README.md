# 京都府税 なんでも質問（非公式チャットボット）

京都府ホームページ「府税について（税務課のページ）」 https://www.pref.kyoto.jp/zeimu/ と、そこからたどれるページを全部集めて、その内容だけをもとに Claude が答えるチャットボットです。
京都府の公式サービスではありません。

## しくみ

```
scripts/crawl.py ──(府のページを集める)──▶ public/kb.json（知識データ）
                                                   │
ブラウザ ◀── public/index.html（チャット画面） ◀── Worker（src/index.ts）
   │                                               │
   └─ 質問 ──▶ POST /api/chat ──▶ kb.json を検索 ──▶ 見つかった部分＋質問を Claude へ ──▶ 答えを少しずつ返す
```

- **集める範囲**: トップページ（深さ0）、トップページにあるリンク先すべて（深さ1。PDFも含む）、深さ1の `/zeimu/` ページにあるリンク先（深さ2）。
- **検索**: 日本語を2文字ずつに分けて点数を付ける方法（BM25）で、質問に関係する部分を12か所探します（`public/search.js`）。
- **答え**: Claude（`claude-opus-5-5`）が、見つかった部分だけを根拠にして答えます。根拠にした部分の番号 [1] が付き、押すと府のページが開きます。書かれていないことは推測せず、「見つかりませんでした」と答えて問い合わせ先を案内します。
- **検索モード**: APIキーがまだ無いときや、AIにつながらないときは、自動で「検索モード」になり、府のページの該当部分をそのまま表示します。
- **費用を抑える工夫**: 毎回同じ指示とページ一覧はプロンプトキャッシュで使い回します。1つのIPアドレスから1分に10回までに制限しています。

## デプロイ手順A: Cloudflare の管理画面から（ターミナル不要）

1. Cloudflare の管理画面 → 「Workers & Pages」→「Create application」→「From Git repository」→「Continue with GitHub」で `news-app` を選ぶ。
2. 設定（あとから Settings → Build で変更できます）:
   - プロジェクト名: `kyoto-zeimu-chatbot`（`wrangler.toml` の `name` と同じにする）
   - Production branch: このコードがあるブランチ
   - Root directory（Path）: `zeimu-chatbot`
   - Build command: なし／Deploy command: `npx wrangler deploy`
3. Settings →「Variables and Secrets」で、種類「Secret」、名前 `ANTHROPIC_API_KEY` に Claude の APIキーを登録する。
4. 以後、GitHub のブランチに変更を送るたびに自動で公開し直されます。

## デプロイ手順B: ターミナルから（Cloudflare Workers）

```bash
cd zeimu-chatbot
npm install
npx wrangler login                         # 初回のみ
npx wrangler secret put ANTHROPIC_API_KEY  # Claude の APIキーを貼り付け
npx wrangler deploy
```

表示された URL（`https://kyoto-zeimu-chatbot.<アカウント>.workers.dev`）を開くと、チャット画面が出ます。画面と AI の窓口が同じ Worker なので、ほかの設定はいりません。

## 府のページが更新されたら

```bash
npm run crawl   # public/kb.json を作り直す（数分かかります。PDFの読み取りに pdftotext が必要）
npm test        # よくある質問で、正しいページが検索されるか確かめる
npx wrangler deploy
```

## ローカルで試す

```bash
echo 'ANTHROPIC_API_KEY=sk-ant-...' > .dev.vars   # .gitignore 済み
npx wrangler dev --port 8787
```

http://localhost:8787 を開きます。APIキーを入れなければ、検索モードで動きます。

## ファイル

| ファイル | 中身 |
|---|---|
| `scripts/crawl.py` | 府のページを集めて `public/kb.json` を作る |
| `public/kb.json` | 集めたページの本文（タイトル・URL・更新日つき） |
| `public/search.js` | 検索（ブラウザと Worker の両方で使う） |
| `public/index.html` | チャット画面 |
| `src/index.ts` | Worker（画面の配信と `/api/chat`） |
| `scripts/search-test.mjs` | 検索のテスト |

## 注意

- 答えは集めた時点（`kb.json` の `crawled_at`）の内容です。府のページはその後に変わることがあります。
- 府のサイトに負担をかけないよう、集めるときは1ページごとに0.5秒待ちます。
