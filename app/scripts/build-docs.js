"use strict";

/*
 * docs/manual/*.md を、配布用の HTML（画像も中に埋め込んだ1ファイルずつ）に変換する。
 * 使い方: node scripts/build-docs.js <出力フォルダ> [win|mac]
 */
const fs = require("node:fs");
const path = require("node:path");
const { marked } = require("marked");

const ROOT = path.join(__dirname, "..", "..");
const SRC = path.join(ROOT, "docs", "manual");
const VERSION = require("../package.json").version;

/** 出力するファイル名（日本語）と元の Markdown */
const PAGES = [
  ["01_セットアップ.html", "01_setup.md"],
  ["02_使い方.html", "02_usage.md"],
  ["03_アップデート.html", "03_update.md"],
  ["04_困ったときは.html", "04_troubleshooting.md"],
];

const CSS = `
:root { color-scheme: light; }
* { box-sizing: border-box; }
body { margin: 0; background: #f4f5f7; color: #1d1f23;
  font: 16px/1.8 system-ui, -apple-system, "Hiragino Sans", "Yu Gothic UI", Meiryo, sans-serif; }
nav { position: sticky; top: 0; z-index: 2; display: flex; flex-wrap: wrap; gap: 4px 16px; align-items: center;
  padding: 10px 24px; background: #16246b; }
nav .brand { color: #fff; font-weight: 800; margin-right: 8px; }
nav a { color: #c7d2fe; text-decoration: none; font-size: 14px; }
nav a.current { color: #fff; font-weight: 700; text-decoration: underline; text-underline-offset: 4px; }
main { max-width: 860px; margin: 24px auto 64px; padding: 32px 40px; background: #fff; border-radius: 16px;
  box-shadow: 0 1px 3px rgba(0,0,0,.08); }
h1 { margin-top: 0; font-size: 28px; border-bottom: 3px solid #2b4bd8; padding-bottom: 8px; }
h2 { margin-top: 40px; font-size: 21px; border-left: 6px solid #2b4bd8; padding-left: 10px; }
h3 { margin-top: 28px; font-size: 17px; }
a { color: #2b4bd8; }
code { background: #eef0f3; padding: 1px 6px; border-radius: 4px; font-size: 0.92em;
  font-family: ui-monospace, Consolas, Menlo, monospace; }
pre { background: #1d1f23; color: #f4f5f7; padding: 14px 18px; border-radius: 10px; overflow-x: auto; }
pre code { background: none; padding: 0; color: inherit; }
table { border-collapse: collapse; width: 100%; margin: 12px 0; font-size: 15px; }
th, td { border: 1px solid #d6d9de; padding: 8px 12px; text-align: left; vertical-align: top; }
th { background: #eef4ff; }
img { display: block; max-width: 100%; margin: 16px auto 4px; border-radius: 10px; border: 1px solid #d6d9de; }
/* コメントの画像は背景が透明なので、スライドの代わりに暗い背景を敷く */
img[src*="overlay"], img.overlay { background: linear-gradient(135deg, #3b4b66, #1f2a3c); }
.caption { text-align: center; color: #6b7280; font-size: 14px; margin: 0 0 16px; }
footer { text-align: center; color: #6b7280; font-size: 13px; margin-bottom: 32px; }
@media print { nav { display: none; } main { box-shadow: none; margin: 0; } }
`;

function imageDataUrl(file) {
  const buf = fs.readFileSync(path.join(SRC, file));
  return `data:image/png;base64,${buf.toString("base64")}`;
}

function render(markdown, currentFile) {
  let md = markdown.replaceAll("{{version}}", VERSION);
  // ページ間のリンクを、出力するファイル名に置き換える
  for (const [out, src] of PAGES) md = md.replaceAll(`(${src}`, `(${out}`);
  let html = marked.parse(md);
  // 画像を埋め込み、代替テキストを説明文として下に出す
  html = html.replace(/<img src="([^"]+)" alt="([^"]*)"[^>]*>/g, (_m, src, alt) => {
    const cls = src.includes("overlay") ? ' class="overlay"' : "";
    return `<img src="${imageDataUrl(src)}" alt="${alt}"${cls}><span class="caption">${alt}</span>`;
  });
  // 外部へのリンクは新しいタブで開く
  html = html.replace(/<a href="(https?:[^"]+)"/g, '<a href="$1" target="_blank" rel="noopener"');
  const title = (/^# (.+)$/m.exec(md) || [, "ScrollComment"])[1];
  const nav = PAGES.map(([out]) => {
    const label = out.replace(/^\d+_/, "").replace(/\.html$/, "");
    return `<a href="${out}"${out === currentFile ? ' class="current"' : ""}>${label}</a>`;
  }).join("");
  return `<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} | ScrollComment ${VERSION}</title>
<style>${CSS}</style>
</head>
<body>
<nav><span class="brand">ScrollComment ${VERSION}</span>${nav}</nav>
<main>
${html}
</main>
<footer>ScrollComment ${VERSION} ／ https://github.com/nagashima0110/ScrollComment</footer>
</body>
</html>
`;
}

function buildDocs(outDir) {
  fs.mkdirSync(outDir, { recursive: true });
  const written = [];
  for (const [out, src] of PAGES) {
    const md = fs.readFileSync(path.join(SRC, src), "utf8");
    const file = path.join(outDir, out);
    fs.writeFileSync(file, render(md, out));
    written.push(file);
  }
  return written;
}

/** はじめにお読みください.txt を作る（Windows のメモ帳でも文字化けしないよう BOM 付き UTF-8、改行は CRLF） */
function buildReadme(platform, installerName) {
  const label = platform === "mac" ? "Mac" : "Windows";
  let text = fs
    .readFileSync(path.join(SRC, "README.txt"), "utf8")
    .replaceAll("{{version}}", VERSION)
    .replaceAll("{{platform}}", label)
    .replaceAll("{{installer}}", installerName);
  if (platform === "mac") text = text.replaceAll("マニュアル\\", "マニュアル/");
  return "\ufeff" + text.replace(/\r?\n/g, "\r\n");
}

module.exports = { buildDocs, buildReadme, PAGES, VERSION };

if (require.main === module) {
  const outDir = process.argv[2] || path.join(__dirname, "..", "dist", "docs-preview");
  for (const f of buildDocs(outDir)) console.log(f);
}
