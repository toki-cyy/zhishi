#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
知拾 V1 · 本地服务端
零第三方依赖：只用 Python 3.8+ 标准库。
职责：① SQLite 持久化  ② 抓取并清洗网页正文（前端跨域做不到的部分）  ③ 开放 API

启动：python app.py          然后浏览 http://127.0.0.1:8765
换端口：python app.py 9000
"""
import json
import os
import re
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request
import urllib.parse
from html.parser import HTMLParser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs, unquote

BASE = os.path.dirname(os.path.abspath(__file__))
STATIC = os.path.join(BASE, "static")
DB_PATH = os.path.join(BASE, "zhishi.db")
PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 8765
UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/122.0 Safari/537.36")

_lock = threading.Lock()


# ---------------------------------------------------------------- 数据库
def db():
    conn = sqlite3.connect(DB_PATH, timeout=10)
    conn.row_factory = sqlite3.Row
    return conn


def init_db():
    with db() as conn:
        conn.execute("""
        CREATE TABLE IF NOT EXISTS cards (
            id         TEXT PRIMARY KEY,
            title      TEXT NOT NULL,
            url        TEXT DEFAULT '',
            site       TEXT DEFAULT '',
            summary    TEXT DEFAULT '',
            points     TEXT DEFAULT '[]',
            evidence   TEXT DEFAULT '[]',
            tags       TEXT DEFAULT '[]',
            keywords   TEXT DEFAULT '[]',
            raw_text   TEXT DEFAULT '',
            created_at INTEGER NOT NULL
        )""")
        conn.execute("""
        CREATE TABLE IF NOT EXISTS events (
            id      INTEGER PRIMARY KEY AUTOINCREMENT,
            t       TEXT NOT NULL,
            card_id TEXT DEFAULT '',
            words   TEXT DEFAULT '',
            at      INTEGER NOT NULL
        )""")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_cards_url ON cards(url)")
        conn.commit()


def row_to_card(r):
    d = dict(r)
    for k in ("points", "evidence", "tags", "keywords"):
        try:
            d[k] = json.loads(d.get(k) or "[]")
        except json.JSONDecodeError:
            d[k] = []
    d["createdAt"] = d.pop("created_at", 0)
    d.pop("raw_text", None)
    return d


# ---------------------------------------------------------------- 正文抽取
class Extractor(HTMLParser):
    """极简 readability：丢掉导航/页脚/脚本，收集段落级文本。"""

    SKIP_TAGS = {"script", "style", "nav", "footer", "aside", "noscript", "form", "svg"}
    BLOCK_TAGS = {"p", "h1", "h2", "h3", "h4", "li", "blockquote", "td", "dd"}
    NOISE = re.compile(
        r"(广告|登录|注册|首页|上一篇|下一篇|相关阅读|推荐阅读|版权|免责声明|扫码|关注我们|分享到|点击|长按)"
    )

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.skip_depth = 0
        self.in_title = False
        self.title_parts = []
        self.buf = []
        self.blocks = []
        self.meta_desc = ""

    def handle_starttag(self, tag, attrs):
        if tag in self.SKIP_TAGS:
            self.skip_depth += 1
        if tag == "title":
            self.in_title = True
        if tag in self.BLOCK_TAGS and self.skip_depth == 0:
            self.flush()
        if tag == "meta":
            a = dict(attrs)
            if a.get("name") in ("description", "og:description") and not self.meta_desc:
                self.meta_desc = (a.get("content") or "").strip()

    def handle_endtag(self, tag):
        if tag in self.SKIP_TAGS and self.skip_depth > 0:
            self.skip_depth -= 1
        if tag == "title":
            self.in_title = False
        if tag in self.BLOCK_TAGS and self.skip_depth == 0:
            self.flush()

    def handle_data(self, data):
        if self.in_title:
            self.title_parts.append(data)
            return
        if self.skip_depth:
            return
        self.buf.append(data)

    def flush(self):
        text = re.sub(r"\s+", " ", "".join(self.buf)).strip()
        self.buf = []
        if len(text) < 12:
            return
        if self.NOISE.match(text):
            return
        self.blocks.append(text)

    def result(self):
        self.flush()
        title = re.sub(r"\s+", " ", "".join(self.title_parts)).strip()
        blocks = [b for b in self.blocks if len(b) >= 20]
        # 导航栏、推荐位通常是大量短块，正文块明显更长。
        # 用中位数做一次密度过滤，避免把整页导航当成正文。
        if len(blocks) > 12:
            lens = sorted(len(b) for b in blocks)
            med = lens[len(lens) // 2]
            threshold = max(40, int(med * 0.9))
            kept = [b for b in blocks if len(b) >= threshold]
            if len(kept) >= 4:
                blocks = kept
        return title, "\n".join(blocks)


# 这些平台对程序抓取有反爬，抓不到是正常现象，提示要说人话
BLOCKED_NAMES = {
    "xiaohongshu": "小红书", "xhslink": "小红书",
    "douyin": "抖音", "iesdouyin": "抖音",
    "bilibili": "B站", "b23": "B站",
    "weixin": "微信公众号", "zhihu": "知乎",
    "weibo": "微博", "kuaishou": "快手",
}



# --- 无头浏览器兜底 -------------------------------------------------
# 小红书、抖音、公众号、知乎这类页面由 JS 渲染，纯 HTTP 只能拿到空壳。
# 装了 Edge / Chrome 的机器上，用 --dump-dom 让浏览器自己渲染一遍再把 DOM 吐出来。
BROWSER_CANDIDATES = [
    r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
    r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
    r"C:\Program Files\Google\Chrome\Application\chrome.exe",
    r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
    "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser",
]


def find_browser():
    for path in BROWSER_CANDIDATES:
        if os.path.isfile(path):
            return path
    for name in ("msedge", "chrome", "google-chrome", "chromium"):
        found = shutil.which(name)
        if found:
            return found
    return None


def fetch_with_browser(url, timeout=30):
    """用本机浏览器渲染页面后取 DOM。没装浏览器就返回 None。"""
    exe = find_browser()
    if not exe:
        return None
    profile = tempfile.mkdtemp(prefix="zs-edge-")
    cmd = [exe, "--headless=new", "--disable-gpu", "--no-first-run",
           "--disable-extensions", "--hide-scrollbars",
           "--user-data-dir=" + profile,
           "--virtual-time-budget=9000", "--dump-dom", url]
    try:
        proc = subprocess.run(cmd, capture_output=True, timeout=timeout)
        raw = proc.stdout or b""
        html = raw.decode("utf-8", "ignore")
        if len(html) < 800:
            html = raw.decode("gbk", "ignore")
    except Exception:  # noqa: BLE001
        return None
    finally:
        shutil.rmtree(profile, ignore_errors=True)
    if not html:
        return None
    ex = Extractor()
    try:
        ex.feed(html)
    except Exception:  # noqa: BLE001
        return None
    title, body = ex.result()
    if len(body) < 60:
        return None
    return title, body


def blocked_hint(host):
    host = (host or "").lower()
    for key, name in BLOCKED_NAMES.items():
        if key + "." in host:
            return ("%s这类平台会拦程序抓取。把正文复制粘贴到下面那栏，"
                    "一样能拆成卡片。" % name)
    return ""


def safe_url(url):
    """把含中文/空格/非 ASCII 的链接转成可请求的形式。"""
    p = urlparse(url.strip())
    netloc = p.netloc
    if any(ord(c) > 127 for c in netloc):
        try:
            netloc = netloc.encode("idna").decode("ascii")
        except UnicodeError:
            pass
    path = urllib.parse.quote(p.path, safe="/%")
    query = urllib.parse.quote(p.query, safe="=&%/:@?")
    return urllib.parse.urlunparse((p.scheme, netloc, path, p.params, query, ""))


def fetch_url(url):
    """返回 (ok, title, text, reason)"""
    p = urlparse(url)
    if p.scheme not in ("http", "https") or not p.netloc:
        return False, "", "", "只支持 http(s) 链接"
    hint = blocked_hint(p.netloc.lower())
    url = safe_url(url)
    req = urllib.request.Request(url, headers={
        "User-Agent": UA,
        "Accept": "text/html,application/xhtml+xml",
        "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
    })
    try:
        with urllib.request.urlopen(req, timeout=15) as resp:
            ctype = resp.headers.get("Content-Type", "")
            if "html" not in ctype and "text" not in ctype:
                return False, "", "", "这个链接不是网页（%s）" % ctype
            raw = resp.read(3_000_000)
            charset = "utf-8"
            m = re.search(r"charset=([\w-]+)", ctype, re.I)
            if m:
                charset = m.group(1)
            else:
                m2 = re.search(rb'charset=["\']?([\w-]+)', raw[:2048], re.I)
                if m2:
                    charset = m2.group(1).decode("ascii", "ignore")
            try:
                html = raw.decode(charset, "ignore")
            except LookupError:
                html = raw.decode("utf-8", "ignore")
    except Exception as e:  # noqa: BLE001
        got = fetch_with_browser(url)
        if got:
            return True, got[0], got[1], ""
        if hint:
            return False, "", "", hint
        return False, "", "", "抓取失败：%s" % e

    ex = Extractor()
    try:
        ex.feed(html)
    except Exception:  # noqa: BLE001
        pass
    title, body = ex.result()
    if len(body) < 80 and ex.meta_desc:
        body = ex.meta_desc
    if len(body) < 40:
        got = fetch_with_browser(url)
        if got:
            return True, got[0] or title, got[1], ""
        if hint:
            return False, title, "", hint
        return False, title, "", "这个页面抓不到正文（可能要登录或由 JS 渲染），把正文粘进来就行"
    return True, title, body, ""


# ---------------------------------------------------------------- HTTP
class Handler(BaseHTTPRequestHandler):
    server_version = "Zhishi/1.0"

    # ---- 工具
    def _json(self, obj, code=200):
        data = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.send_header("Access-Control-Allow-Methods", "GET,POST,PATCH,DELETE,OPTIONS")
        self.end_headers()
        self.wfile.write(data)

    def _body(self):
        try:
            n = int(self.headers.get("Content-Length") or 0)
            if not n:
                return {}
            return json.loads(self.rfile.read(n).decode("utf-8"))
        except Exception:  # noqa: BLE001
            return {}

    def _file(self, path):
        if not os.path.isfile(path):
            return self._json({"ok": False, "error": "not found"}, 404)
        ext = os.path.splitext(path)[1].lower()
        ctype = {".html": "text/html; charset=utf-8", ".js": "application/javascript; charset=utf-8",
                 ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8",
                 ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon"}.get(
            ext, "application/octet-stream")
        with open(path, "rb") as f:
            data = f.read()
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, fmt, *args):
        pass  # 安静模式

    # ---- 路由
    def do_OPTIONS(self):
        self._json({"ok": True})

    def do_GET(self):
        u = urlparse(self.path)
        path = unquote(u.path)
        qs = parse_qs(u.query)

        if path == "/api/ping":
            return self._json({"ok": True, "store": "sqlite", "version": 1})

        if path == "/api/cards":
            with db() as conn:
                rows = conn.execute("SELECT * FROM cards ORDER BY created_at DESC").fetchall()
            return self._json({"ok": True, "cards": [row_to_card(r) for r in rows]})

        if path == "/api/fetch":
            url = (qs.get("url") or [""])[0]
            ok, title, text, reason = fetch_url(url)
            return self._json({"ok": ok, "title": title, "text": text, "reason": reason})

        if path == "/api/events":
            with db() as conn:
                rows = conn.execute(
                    "SELECT t, card_id, words, at FROM events ORDER BY id DESC LIMIT 500").fetchall()
            return self._json({"ok": True, "events": [
                {"t": r["t"], "cardId": r["card_id"], "words": r["words"], "at": r["at"]} for r in rows][::-1]})

        if path == "/api/metrics":
            with db() as conn:
                cards = conn.execute("SELECT COUNT(*) c FROM cards").fetchone()["c"]
                ev = conn.execute("SELECT t, COUNT(*) c FROM events GROUP BY t").fetchall()
            m = {r["t"]: r["c"] for r in ev}
            expose, ins = m.get("expose", 0), m.get("insert", 0)
            return self._json({"ok": True, "cards": cards, "expose": expose, "insert": ins,
                               "dismiss": m.get("dismiss", 0),
                               "adoptRate": round(ins / expose * 100, 1) if expose else 0})

        if path == "/api/export":
            with db() as conn:
                cards = [row_to_card(r) for r in conn.execute("SELECT * FROM cards").fetchall()]
                events = [dict(r) for r in conn.execute("SELECT * FROM events").fetchall()]
            payload = json.dumps({"exportedAt": time.strftime("%Y-%m-%dT%H:%M:%S"),
                                  "cards": cards, "events": events}, ensure_ascii=False, indent=2)
            data = payload.encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Disposition", "attachment; filename=zhishi-export.json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            return self.wfile.write(data)

        # 静态文件
        if path == "/" or path == "":
            return self._file(os.path.join(STATIC, "index.html"))
        safe = os.path.normpath(path).lstrip("/\\")
        target = os.path.join(STATIC, safe)
        if os.path.commonpath([os.path.abspath(target), STATIC]) != STATIC:
            return self._json({"ok": False, "error": "forbidden"}, 403)
        return self._file(target)

    def do_POST(self):
        u = urlparse(self.path)
        path = unquote(u.path)

        if path == "/api/cards":
            c = self._body()
            cid = str(c.get("id") or int(time.time() * 1000))
            with _lock, db() as conn:
                if c.get("url"):
                    dup = conn.execute("SELECT id, title FROM cards WHERE url=?", (c["url"],)).fetchone()
                    if dup:
                        return self._json({"ok": False, "error": "duplicated",
                                           "reason": "这条链接已经存过：%s" % dup["title"]}, 409)
                conn.execute(
                    "INSERT OR REPLACE INTO cards"
                    "(id,title,url,site,summary,points,evidence,tags,keywords,raw_text,created_at)"
                    " VALUES(?,?,?,?,?,?,?,?,?,?,?)",
                    (cid, c.get("title") or "无标题", c.get("url") or "", c.get("site") or "",
                     c.get("summary") or "",
                     json.dumps(c.get("points") or [], ensure_ascii=False),
                     json.dumps(c.get("evidence") or [], ensure_ascii=False),
                     json.dumps(c.get("tags") or [], ensure_ascii=False),
                     json.dumps(c.get("keywords") or [], ensure_ascii=False),
                     c.get("rawText") or "", int(c.get("createdAt") or time.time() * 1000)))
                conn.commit()
                row = conn.execute("SELECT * FROM cards WHERE id=?", (cid,)).fetchone()
            return self._json({"ok": True, "card": row_to_card(row)})

        if path == "/api/events":
            e = self._body()
            with _lock, db() as conn:
                conn.execute("INSERT INTO events(t,card_id,words,at) VALUES(?,?,?,?)",
                             (e.get("t") or "expose", e.get("cardId") or "",
                              "、".join(e.get("words") or []), int(e.get("at") or time.time() * 1000)))
                conn.commit()
            return self._json({"ok": True})

        if path == "/api/clear":
            with _lock, db() as conn:
                conn.execute("DELETE FROM cards")
                conn.execute("DELETE FROM events")
                conn.commit()
            return self._json({"ok": True})

        return self._json({"ok": False, "error": "not found"}, 404)

    def do_PATCH(self):
        u = urlparse(self.path)
        path = unquote(u.path)
        m = re.match(r"^/api/cards/(.+)$", path)
        if not m:
            return self._json({"ok": False, "error": "not found"}, 404)
        cid = m.group(1)
        patch = self._body()
        fields, values = [], []
        for k in ("title", "summary", "url", "site"):
            if k in patch:
                fields.append("%s=?" % k)
                values.append(patch[k] or "")
        for k in ("points", "evidence", "tags", "keywords"):
            if k in patch:
                fields.append("%s=?" % k)
                values.append(json.dumps(patch[k] or [], ensure_ascii=False))
        if not fields:
            return self._json({"ok": False, "error": "empty patch"}, 400)
        values.append(cid)
        with _lock, db() as conn:
            conn.execute("UPDATE cards SET %s WHERE id=?" % ",".join(fields), values)
            conn.commit()
        return self._json({"ok": True})

    def do_DELETE(self):
        u = urlparse(self.path)
        m = re.match(r"^/api/cards/(.+)$", unquote(u.path))
        if not m:
            return self._json({"ok": False, "error": "not found"}, 404)
        with _lock, db() as conn:
            conn.execute("DELETE FROM cards WHERE id=?", (m.group(1),))
            conn.commit()
        return self._json({"ok": True})


def main():
    init_db()
    if not os.path.isdir(STATIC):
        print("缺少 static 目录，请把 index.html / app.js / style.css 放在 %s" % STATIC)
        sys.exit(1)
    srv = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    print("知拾 V1 已启动：http://127.0.0.1:%d" % PORT)
    print("数据库：%s" % DB_PATH)
    print("关闭窗口或 Ctrl+C 停止。")
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        print("\n已停止")


if __name__ == "__main__":
    main()
