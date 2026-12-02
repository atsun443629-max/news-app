# AI要約 Worker（naigai-summary）

アプリの「AIでまとめる」ボタンから見出しの一覧を受け取り、Claude で日本語のダイジェストを返す Cloudflare Worker です。
APIキーは Worker のシークレットに置くため、ブラウザには出ません。

## デプロイ手順

```bash
cd summary-worker
npm install
npx wrangler login                       # 初回のみ
npx wrangler secret put ANTHROPIC_API_KEY  # Claude の APIキーを貼り付け
npx wrangler deploy
```

デプロイ後に表示された URL を、`index.html` の `SUMMARY_URL` に設定してください。

## 設定

- `wrangler.toml` の `ALLOWED_ORIGINS`：アプリを公開しているオリジン（例: `https://ユーザー名.github.io`）を
  カンマ区切りで書きます。ここに無いサイトからの呼び出しは 403 で拒否します。
- 同じ見出しの組み合わせへの要約は 10 分間キャッシュし、API の呼び出し回数を抑えています。
- 1 回に送れる見出しは最大 20 件、1 件 200 文字までです。

## ローカルで試す

```bash
echo 'ANTHROPIC_API_KEY=sk-ant-...' > .dev.vars   # .gitignore 済み
npx wrangler dev --port 8787
```
