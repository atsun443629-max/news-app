#!/usr/bin/env python3
"""京都府「府税について」ページ（https://www.pref.kyoto.jp/zeimu/）と、そこからたどれるページを集めて
チャットボットの知識データ（public/kb.json）を作ります。

範囲:
  深さ0: トップページ
  深さ1: トップページにある www.pref.kyoto.jp 内のすべてのページ（HTML・PDF）
  深さ2: 深さ1の /zeimu/ ページにある /zeimu/ 内のページ（HTML・PDF）
使い方: python3 scripts/crawl.py [--max-depth 2] [--out public/kb.json]
PDF の文字は pdftotext（poppler-utils と、日本語用の poppler-data）で取り出します。
画像だけのPDFは tesseract（tesseract-ocr と tesseract-ocr-jpn）で文字に起こします。
"""
import argparse, datetime, html, json, os, re, shutil, subprocess, sys, tempfile, time
import urllib.request
from urllib.parse import urljoin, urldefrag, urlparse

ROOT = "https://www.pref.kyoto.jp/zeimu/"
HOST = "www.pref.kyoto.jp"
UA = "Mozilla/5.0 (compatible; zeimu-faq-crawler/1.0)"
WAIT = 0.5  # 1リクエストごとの待ち時間（秒）
MAX_PDF_BYTES = 30_000_000
MAX_OCR_PAGES = 60  # 1つのPDFで OCR するページ数の上限
MIN_PAGE_CHARS = 200  # 1ページの文字がこれより少なければ、画像として OCR する


def fetch(url):
    req = urllib.request.Request(url, headers={"User-Agent": UA})
    with urllib.request.urlopen(req, timeout=30) as r:
        return r.read(), r.headers.get("Content-Type", "")


def decode(raw):
    m = re.search(rb'charset=["\']?([\w-]+)', raw[:2000])
    for enc in ([m.group(1).decode()] if m else []) + ["utf-8", "cp932", "euc-jp"]:
        try:
            return raw.decode(enc)
        except (UnicodeDecodeError, LookupError):
            pass
    return raw.decode("utf-8", "replace")


def norm(url):
    url = urldefrag(url)[0]
    p = urlparse(url)
    if p.scheme not in ("http", "https") or p.netloc != HOST:
        return None
    if "?" in url:
        url = url.split("?")[0]
    if url.endswith("/"):
        url += "index.html"
    return url.replace("http://", "https://")


def strip_tags(s):
    return html.unescape(re.sub(r"<[^>]+>", "", s))


def html_to_text(doc, base):
    """本文部分だけを、見出し(##)・表(|区切り)・リンク付きのテキストにします。"""
    title = strip_tags(re.search(r"(?is)<title>(.*?)</title>", doc).group(1)).strip() if re.search(r"(?is)<title>", doc) else ""
    title = re.sub(r"／京都府ホームページ$", "", title)
    updated = ""
    m = re.search(r"更新日：\s*(\d{4}年\d{1,2}月\d{1,2}日)", doc)
    if m:
        updated = m.group(1)
    body = doc
    m = re.search(r"(?s)ここから本文です。(.*)", body)
    if m:
        body = m.group(1)
    for end in ('id="tmp_contact"', "ページの先頭へ", 'id="tmp_footer"'):
        i = body.find(end)
        if i > 0 and end != 'id="tmp_contact"':
            body = body[:i]
            break
    links = []
    body = re.sub(r"(?is)<(script|style|noscript)\b.*?</\1>", "", body)
    body = re.sub(r"(?is)<!--.*?-->", "", body)

    def a_repl(m):
        href, text = m.group(1), strip_tags(m.group(2)).strip()
        absu = urljoin(base, html.unescape(href))
        if text and absu.startswith("http"):
            links.append((text, absu))
            return f"{text}（{absu}）" if not absu.startswith(base + "#") else text
        return text

    body = re.sub(r'(?is)<a\b[^>]*href="([^"]*)"[^>]*>(.*?)</a>', a_repl, body)
    body = re.sub(r"(?is)<h([1-6])[^>]*>(.*?)</h\1>", lambda m: "\n" + "#" * min(int(m.group(1)), 4) + " " + strip_tags(m.group(2)).strip() + "\n", body)
    # 表は「1行 = 1行」、セルは「 | 」区切りにする（セル内の改行は「、」でつなぐ）
    def cell(m):
        inner = re.sub(r"(?i)<br\s*/?>|</(p|li|div)>", "、", m.group(2))
        inner = re.sub(r"\s+", " ", strip_tags(inner)).strip(" 、")
        return "<cell>" + re.sub(r"(\s*、\s*)+", "、", inner) + "</cell>"

    def row(m):
        cells = re.findall(r"(?s)<cell>(.*?)</cell>", re.sub(r"(?is)<(t[dh])\b[^>]*>(.*?)</\1>", cell, m.group(1)))
        return "\n" + " | ".join(cells) + "\n" if any(cells) else "\n"

    body = re.sub(r"(?is)<tr\b[^>]*>(.*?)</tr>", row, body)
    body = re.sub(r"(?i)<br\s*/?>|</(p|li|div|dt|dd|table|ul|ol|caption)>", "\n", body)
    body = re.sub(r"(?i)<li[^>]*>", "・", body)
    text = strip_tags(body)
    lines = [re.sub(r"[ \t　]+", " ", l).strip() for l in text.splitlines()]
    text = "\n".join(l for l in lines if l.strip("| "))
    text = re.sub(r"\n{3,}", "\n\n", text)
    return title, updated, text, links


def _ocr_page(path, page, d):
    subprocess.run(["pdftoppm", "-f", str(page), "-l", str(page), "-r", "200", "-gray", "-png", path, f"{d}/p"],
                   capture_output=True, timeout=300)
    imgs = sorted(f for f in os.listdir(d) if f.endswith(".png"))
    text = ""
    for img in imgs:
        r = subprocess.run(["tesseract", f"{d}/{img}", "-", "-l", "jpn", "--psm", "3"], capture_output=True, timeout=300)
        text += r.stdout.decode("utf-8", "replace")
        os.remove(f"{d}/{img}")
    # OCR は日本語の文字の間に空白が入りやすいので取り除く
    return re.sub(r"(?<=[\u3000-\u9fff\uff00-\uffef]) (?=[\u3000-\u9fff\uff00-\uffef])", "", text)


def pdf_to_text(raw):
    """PDF の文字をページごとに取り出す。文字がほとんど埋め込まれていないページ
    （スキャン画像や、文字を図形にしたページ）は OCR で読む。
    戻り値: (テキスト, OCRしたページがあるかどうか)"""
    if not shutil.which("pdftotext"):
        return None, False
    can_ocr = bool(shutil.which("tesseract") and shutil.which("pdftoppm"))
    with tempfile.TemporaryDirectory() as d:
        path = f"{d}/a.pdf"
        with open(path, "wb") as f:
            f.write(raw)
        info = subprocess.run(["pdfinfo", path], capture_output=True, timeout=60).stdout.decode("utf-8", "replace")
        m = re.search(r"Pages:\s+(\d+)", info)
        n_pages = int(m.group(1)) if m else 1
        parts, ocr_used, replaced = [], 0, 0
        for page in range(1, n_pages + 1):
            out = subprocess.run(["pdftotext", "-layout", "-enc", "UTF-8", "-f", str(page), "-l", str(page), path, "-"],
                                 capture_output=True, timeout=120)
            t = out.stdout.decode("utf-8", "replace")
            if len(re.sub(r"\s", "", t)) < MIN_PAGE_CHARS and can_ocr and ocr_used < MAX_OCR_PAGES:
                o = _ocr_page(path, page, d)
                ocr_used += 1
                # OCR で明らかに多く読めたときだけ置き換える（文字の少ないページは元の文字を優先）
                if len(re.sub(r"\s", "", o)) > 2 * len(re.sub(r"\s", "", t)) + 50:
                    t = o
                    replaced += 1
            parts.append(t)
    t = "\n".join(parts)
    t = "\n".join(re.sub(r"[ \t\u3000]{2,}", "  ", l).rstrip() for l in t.splitlines())
    t = re.sub(r"\n{3,}", "\n\n", t).strip()
    return (t if len(re.sub(r"\s", "", t)) >= 30 else None), replaced > 0


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--max-depth", type=int, default=2)
    ap.add_argument("--out", default="public/kb.json")
    args = ap.parse_args()

    queue = [(ROOT + "index.html", 0, "")]
    seen = {ROOT + "index.html"}
    pages, failed = [], []
    while queue:
        url, depth, link_text = queue.pop(0)
        time.sleep(WAIT)
        try:
            raw, ctype = fetch(url)
        except Exception as e:  # noqa: BLE001
            failed.append({"url": url, "error": str(e)})
            print("NG", url, e, file=sys.stderr)
            continue
        is_pdf = url.lower().endswith(".pdf") or "pdf" in ctype
        if is_pdf:
            if len(raw) > MAX_PDF_BYTES:
                failed.append({"url": url, "error": "too large"})
                print("NG", url, "too large", file=sys.stderr)
                continue
            text, ocr = pdf_to_text(raw)
            if not text:
                failed.append({"url": url, "error": "no text"})
                print("NG", url, "no text", file=sys.stderr)
                continue
            title = re.sub(r"（PDF：[^）]*）", "", link_text).strip() or url.rsplit("/", 1)[-1]
            pages.append({"url": url, "title": title, "type": "pdf-ocr" if ocr else "pdf", "depth": depth, "updated": "", "text": text})
            print(f"PDF{'(OCR)' if ocr else ''} d{depth} {len(text):6d} {title}", file=sys.stderr)
            continue
        if "html" not in ctype:
            continue
        title, updated, text, links = html_to_text(decode(raw), url)
        pages.append({"url": url, "title": title, "type": "html", "depth": depth, "updated": updated, "text": text})
        print(f"HTM d{depth} {len(text):6d} {title}", file=sys.stderr)
        if depth >= args.max_depth:
            continue
        for ltext, href in links:
            u = norm(href)
            if not u or u in seen:
                continue
            path = urlparse(u).path
            if not (path.endswith(".html") or path.lower().endswith(".pdf")):
                continue
            # 深さ1から先は /zeimu/ 内だけをたどる（府のサイト全体に広がらないように）
            if depth >= 1 and not path.startswith("/zeimu/"):
                continue
            # トップページの共通メニュー（府のトップ等）は除く
            if depth == 0 and not (path.startswith("/zeimu/") or path in TOP_EXTRA):
                continue
            seen.add(u)
            queue.append((u, depth + 1, ltext))

    kb = {
        "source": ROOT,
        "crawled_at": datetime.datetime.now(datetime.timezone(datetime.timedelta(hours=9))).strftime("%Y-%m-%d %H:%M JST"),
        "pages": pages,
        "failed": failed,
    }
    with open(args.out, "w", encoding="utf-8") as f:
        json.dump(kb, f, ensure_ascii=False, separators=(",", ":"))
    total = sum(len(p["text"]) for p in pages)
    print(f"done: {len(pages)} pages, {total} chars, {len(failed)} failed -> {args.out}", file=sys.stderr)


# トップページの本文からリンクされている /zeimu/ 以外のページ（税の情報なので含める）
TOP_EXTRA = {"/bunkyo/syukyouhoujin.html", "/shinrinhozen/tax.html", "/kojisoutatsu/caution.html"}

if __name__ == "__main__":
    main()
