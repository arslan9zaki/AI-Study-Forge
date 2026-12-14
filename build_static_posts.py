#!/usr/bin/env python3
"""Pre-render AI Study Forge blog posts as static HTML.

Reads blog/posts.json + blog/post.html (the JS template) and writes
blog/<post-id>.html for every post, with the full article, title,
meta description, canonical, Open Graph tags and Article JSON-LD in
the HTML itself -- so crawlers that don't run JavaScript can index
the guides. Also rewrites sitemap.xml post URLs to the static pages
and points blog/index.html cards at them. post.html stays as a
fallback for old ?id= links.

Run from the repo root:  python3 build_static_posts.py
Re-run after adding a post to posts.json.
"""
import html, json, re, sys
from datetime import datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parent
BASE = "https://ai-study-forge.pages.dev"

posts = json.loads((ROOT / "blog/posts.json").read_text(encoding="utf-8"))
template = (ROOT / "blog/post.html").read_text(encoding="utf-8")

def esc(s): return html.escape(str(s), quote=True)

def render_block(b):
    t, x = b.get("type"), esc(b.get("text", ""))
    if t == "intro":      return f'<div class="article-intro">{x}</div>'
    if t == "heading":    return f'<h2 class="article-heading">{x}</h2>'
    if t == "conclusion": return f'<div class="article-conclusion"><strong>✅ Conclusion:</strong> {x}</div>'
    return f'<p class="article-paragraph">{x}</p>'

def related(post):
    cards = []
    for p in [q for q in posts if q["id"] != post["id"]][:3]:
        cards.append(
            f'<a class="related-card" href="{p["id"]}" style="text-decoration:none">'
            f'<span class="r-emoji">{esc(p["emoji"])}</span>'
            f'<div class="r-tag">{esc(p["category"])}</div><h4>{esc(p["title"])}</h4></a>')
    return ('<div class="related-section"><h3>Related Articles</h3>'
            f'<div class="related-grid">{"".join(cards)}</div></div>') if cards else ""

# Strip the JS article loader from the template; keep the menu toggle.
template = re.sub(r"function renderBlock.*?</script>", "</script>", template, flags=re.S)
assert "posts.json" not in template and "fetch(" not in template

for post in posts:
    url = f"{BASE}/blog/{post['id']}"
    try:
        iso = datetime.strptime(post["date"], "%B %d, %Y").date().isoformat()
    except ValueError:
        iso = ""
    ld = {"@context": "https://schema.org", "@type": "Article",
          "headline": post["title"], "description": post["excerpt"],
          "datePublished": iso, "mainEntityOfPage": url,
          "author": {"@type": "Organization", "name": "AI Study Forge"},
          "publisher": {"@type": "Organization", "name": "AI Study Forge"}}
    article = f"""
                <div class="post-hero">
                    <span class="post-emoji">{esc(post['emoji'])}</span>
                    <div class="post-tag">{esc(post['category'])}</div>
                    <h1 class="post-title">{esc(post['title'])}</h1>
                    <div class="post-meta">
                        <span>📅 {esc(post['date'])}</span>
                        <span>⏱ {esc(post['readTime'])}</span>
                    </div>
                </div>
                <div class="divider"></div>
                <div class="article-content">
                    {''.join(render_block(b) for b in post['content'])}
                </div>
                <div class="cta-box">
                    <h3>🚀 Try Our Free AI Tools</h3>
                    <p>Put what you just learned into action. Our free AI tools help you write content, build resumes, craft cover letters and prepare for interviews — all in seconds.</p>
                    <a href="../index.html#tools" class="cta-btn">Explore Free Tools →</a>
                </div>
                {related(post)}
"""
    page = template
    page = page.replace("<title>Blog Post | AI Study Forge</title>",
                        f"<title>{esc(post['title'])} | AI Study Forge</title>")
    page = page.replace('<meta name="description" content="">',
        f'<meta name="description" content="{esc(post["excerpt"])}">\n'
        f'<link rel="canonical" href="{url}">\n'
        f'<meta property="og:type" content="article">\n'
        f'<meta property="og:title" content="{esc(post["title"])} | AI Study Forge">\n'
        f'<meta property="og:description" content="{esc(post["excerpt"])}">\n'
        f'<meta property="og:url" content="{url}">\n'
        f'<meta name="twitter:card" content="summary">\n'
        f'<script type="application/ld+json">{json.dumps(ld, ensure_ascii=False)}</script>')
    page = re.sub(r'<div class="article-wrap" id="articleWrap">.*?</div>\s*\n\s*<footer>',
                  f'<div class="article-wrap" id="articleWrap">{article}</div>\n\n<footer>',
                  page, flags=re.S)
    page = page.replace("</body>", '<script src="../chat-widget.js" defer></script>\n</body>') if "chat-widget" not in page else page
    assert post["title"] in page and "Loading article" not in page
    (ROOT / "blog" / f"{post['id']}.html").write_text(page, encoding="utf-8")
    print("wrote blog/%s.html (%d bytes)" % (post["id"], len(page.encode())))

# Blog index cards -> static pages
idx = ROOT / "blog/index.html"
s = idx.read_text(encoding="utf-8")
s2 = s.replace("window.location.href = `post.html?id=${id}`;",
               "window.location.href = `${id}`;")
assert s2 != s
idx.write_text(s2, encoding="utf-8")
print("blog/index.html cards now link to static pages")

# Sitemap: post.html?id=X -> X.html
sm = ROOT / "sitemap.xml"
s = sm.read_text(encoding="utf-8")
s2 = re.sub(r"/blog/post\.html\?id=([a-z0-9\-]+)", r"/blog/\1", s)
assert "post.html?id=" not in s2
sm.write_text(s2, encoding="utf-8")
print("sitemap.xml post URLs now static:", s2.count("/blog/"), "blog URLs")
