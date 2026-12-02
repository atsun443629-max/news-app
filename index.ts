// 内外ワイヤー AI要約 Worker
// アプリから見出しの一覧を受け取り、Claude で日本語のダイジェストを返します。
// APIキーは Worker のシークレット（ANTHROPIC_API_KEY）に置き、ブラウザには出しません。
import Anthropic from "@anthropic-ai/sdk";

interface Env {
  ANTHROPIC_API_KEY: string;
  ALLOWED_ORIGINS: string;
}

interface Headline {
  t: string; // 見出し
  src?: string; // 媒体名
  r?: string; // 国内 / 海外
}

const MODEL = "claude-opus-5-5";
const MAX_ITEMS = 20;
const MAX_TITLE_LEN = 200;
const CACHE_SECONDS = 600; // 同じ見出しの組み合わせは10分間キャッシュを返す

const SYSTEM = `あなたは日本のニュースアプリ「内外ワイヤー」の編集者です。
渡されるのは、あるジャンルのニュースの見出しと媒体名の一覧だけです（本文はありません）。
これをもとに、読者が30秒で全体像をつかめる日本語のダイジェストを書いてください。

書き方:
- 1行目に、全体を一言で表す要点を「■」で始めて書く（40字以内）。
- 続けて、主な話題を3〜5個、「・」で始まる箇条書きにする。各項目は1〜2文、60字程度まで。
- 同じ出来事を扱う見出しは1項目にまとめる。
- 見出しに書かれていない事実・数字・背景を付け加えない。見出しから読み取れないことは推測で補わない。
- 英語など外国語の見出しは日本語に訳してまとめる。
- 見出しどうしの内容が食い違うときは、断定せず「〜と報じられている」と書く。
- マークダウン記法（#、**、表など）は使わず、上の形式のプレーンテキストだけを出力する。`;

function corsHeaders(origin: string | null, env: Env): Record<string, string> {
  const allowed = env.ALLOWED_ORIGINS.split(",").map((s) => s.trim());
  const h: Record<string, string> = {
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    Vary: "Origin",
  };
  if (origin && allowed.includes(origin)) h["Access-Control-Allow-Origin"] = origin;
  return h;
}

function json(body: unknown, status: number, headers: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...headers, "Content-Type": "application/json; charset=utf-8" },
  });
}

function parseBody(raw: unknown): { label: string; items: Headline[] } | null {
  if (!raw || typeof raw !== "object") return null;
  const { label, items } = raw as { label?: unknown; items?: unknown };
  if (typeof label !== "string" || !Array.isArray(items)) return null;
  const clean: Headline[] = [];
  for (const it of items.slice(0, MAX_ITEMS)) {
    if (!it || typeof it !== "object") continue;
    const { t, src, r } = it as Record<string, unknown>;
    if (typeof t !== "string" || !t.trim()) continue;
    clean.push({
      t: t.slice(0, MAX_TITLE_LEN),
      src: typeof src === "string" ? src.slice(0, 60) : undefined,
      r: typeof r === "string" ? r.slice(0, 10) : undefined,
    });
  }
  if (!clean.length) return null;
  return { label: label.slice(0, 40), items: clean };
}

async function sha256(text: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const origin = req.headers.get("Origin");
    const cors = corsHeaders(origin, env);

    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (req.method !== "POST") return json({ error: "POSTで呼び出してください" }, 405, cors);
    if (!cors["Access-Control-Allow-Origin"]) {
      return json({ error: "このオリジンからの利用は許可されていません" }, 403, cors);
    }

    let parsed: ReturnType<typeof parseBody>;
    try {
      parsed = parseBody(await req.json());
    } catch {
      parsed = null;
    }
    if (!parsed) return json({ error: "見出しの一覧が正しく送られていません" }, 400, cors);

    const list = parsed.items
      .map((it, i) => `${i + 1}. [${it.r ?? "-"}] ${it.t}${it.src ? `（${it.src}）` : ""}`)
      .join("\n");
    const prompt = `ジャンル: ${parsed.label}\n\n見出し一覧:\n${list}`;

    // 同じ見出しの組み合わせへの要約は Cache API で使い回す（費用と待ち時間の節約）
    const cache = caches.default;
    const cacheKey = new Request(`https://cache.naigai-summary/${await sha256(MODEL + prompt)}`);
    const hit = await cache.match(cacheKey);
    if (hit) {
      const body = await hit.json();
      return json({ ...(body as object), cached: true }, 200, cors);
    }

    const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY });
    try {
      const res = await client.beta.messages.create({
        model: MODEL,
        max_tokens: 4000,
        output_config: { effort: "low" },
        betas: ["server-side-fallback-2026-07-01"],
        fallbacks: "default",
        system: SYSTEM,
        messages: [{ role: "user", content: prompt }],
      });

      if (res.stop_reason === "refusal") {
        return json({ error: "このジャンルの見出しは要約できませんでした" }, 422, cors);
      }
      const summary = res.content
        .map((b) => (b.type === "text" ? b.text : ""))
        .join("")
        .trim();
      if (!summary) return json({ error: "要約が空でした。もう一度お試しください" }, 502, cors);

      const body = { summary, count: parsed.items.length };
      ctx.waitUntil(
        cache.put(
          cacheKey,
          new Response(JSON.stringify(body), {
            headers: { "Cache-Control": `max-age=${CACHE_SECONDS}` },
          }),
        ),
      );
      return json(body, 200, cors);
    } catch (e) {
      if (e instanceof Anthropic.RateLimitError) {
        return json({ error: "混み合っています。少し待ってからお試しください" }, 429, cors);
      }
      if (e instanceof Anthropic.AuthenticationError) {
        console.error("APIキーが無効です", e.message);
        return json({ error: "要約サーバーの設定に問題があります" }, 500, cors);
      }
      if (e instanceof Anthropic.APIError) {
        console.error("Claude API error", e.status, e.message);
        return json({ error: "要約サーバーでエラーが発生しました" }, 502, cors);
      }
      console.error("unexpected error", e);
      return json({ error: "要約サーバーに接続できませんでした" }, 502, cors);
    }
  },
} satisfies ExportedHandler<Env>;
