"use strict";

/*
 * 配布用 zip を作る。
 *   node scripts/make-dist.js win   → dist/ScrollComment-<版>-windows.zip
 *   node scripts/make-dist.js mac   → dist/ScrollComment-<版>-mac.zip（Mac 上でだけ作れる）
 *
 * zip の中身:
 *   ScrollComment-<版>-windows/
 *     はじめにお読みください.txt
 *     ScrollComment-Setup-<版>.exe（Mac は ScrollComment-<版>.dmg）
 *     マニュアル/01_セットアップ.html など
 *
 * 環境変数 SC_SERVER_URL を指定すると、そのサーバー URL を入れた状態でビルドする
 * （利用者がサーバー URL を入力しなくて済む）。
 */
const fs = require("node:fs");
const path = require("node:path");
const yazl = require("yazl");
const builder = require("electron-builder");
const { buildDocs, buildReadme, VERSION } = require("./build-docs");

const APP_DIR = path.join(__dirname, "..");
const DIST = path.join(APP_DIR, "dist");
const CONFIG = path.join(APP_DIR, "config.json");

const PLATFORMS = {
  win: {
    label: "windows",
    target: () => builder.Platform.WINDOWS.createTarget(),
    installer: `ScrollComment-Setup-${VERSION}.exe`,
  },
  mac: {
    label: "mac",
    target: () => builder.Platform.MAC.createTarget(),
    installer: `ScrollComment-${VERSION}.dmg`,
  },
};

async function withServerUrl(fn) {
  const url = (process.env.SC_SERVER_URL || "").trim().replace(/\/+$/, "");
  if (!url) return fn();
  if (!/^https:\/\/.+/.test(url)) throw new Error("SC_SERVER_URL は https:// から始まる URL にしてください");
  const original = fs.readFileSync(CONFIG, "utf8");
  fs.writeFileSync(CONFIG, JSON.stringify({ defaultServerUrl: url }, null, 2) + "\n");
  console.log(`サーバー URL を入れてビルドします: ${url}`);
  try {
    return await fn();
  } finally {
    fs.writeFileSync(CONFIG, original);
  }
}

function writeZip(zipPath, entries) {
  return new Promise((resolve, reject) => {
    const zip = new yazl.ZipFile();
    for (const e of entries) {
      if (e.file) zip.addFile(e.file, e.name, { compress: e.compress !== false });
      else zip.addBuffer(Buffer.from(e.content), e.name);
    }
    zip.outputStream.pipe(fs.createWriteStream(zipPath)).on("close", resolve).on("error", reject);
    zip.end();
  });
}

async function main() {
  const key = process.argv[2];
  const p = PLATFORMS[key];
  if (!p) throw new Error("使い方: node scripts/make-dist.js win|mac");
  if (key === "mac" && process.platform !== "darwin") {
    throw new Error("Mac 版は Mac 上でしか作れません（GitHub Actions の Build app を使ってください）");
  }

  // 1. インストーラーを作る
  await withServerUrl(() =>
    builder.build({ targets: p.target(), publish: "never", projectDir: APP_DIR })
  );
  const installer = path.join(DIST, p.installer);
  if (!fs.existsSync(installer)) throw new Error(`インストーラーが見つかりません: ${installer}`);

  // 2. マニュアルを作る
  const docsDir = path.join(DIST, `docs-${p.label}`);
  fs.rmSync(docsDir, { recursive: true, force: true });
  const docs = buildDocs(docsDir);

  // 3. zip にまとめる
  const top = `ScrollComment-${VERSION}-${p.label}`;
  const zipPath = path.join(DIST, `${top}.zip`);
  const entries = [
    { name: `${top}/はじめにお読みください.txt`, content: buildReadme(key, p.installer) },
    // インストーラーはすでに圧縮されているので、そのまま入れる
    { name: `${top}/${p.installer}`, file: installer, compress: false },
    ...docs.map((f) => ({ name: `${top}/マニュアル/${path.basename(f)}`, file: f })),
  ];
  await writeZip(zipPath, entries);
  const mb = (fs.statSync(zipPath).size / 1024 / 1024).toFixed(1);
  console.log(`DIST_ZIP ${zipPath} (${mb} MB)`);
}

main().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
