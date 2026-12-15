// Build the published site: SPA assets + edge feed API worker.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outDir = path.join(root, "freebuff-sites-build");
const assetsDir = path.join(outDir, "assets");
const distDir = path.join(root, "dist");

const run = (cmd, args) => execFileSync(cmd, args, { cwd: root, stdio: "inherit", env: process.env });

console.log("1/3 vite build");
run("npx", ["vite", "build"]);

console.log("2/3 copy assets");
fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(assetsDir, { recursive: true });
fs.cpSync(distDir, assetsDir, { recursive: true });

console.log("3/3 bundle worker");
run("npx", [
  "esbuild",
  "worker/index.ts",
  "--bundle",
  "--format=esm",
  "--platform=neutral",
  "--target=es2022",
  "--conditions=worker,browser",
  "--main-fields=module,main",
  "--minify",
  `--outfile=${path.join(outDir, "worker.js")}`,
]);

fs.writeFileSync(
  path.join(outDir, "manifest.json"),
  JSON.stringify(
    {
      entrypoint: "worker.js",
      compatibilityDate: "2026-10-01",
      compatibilityFlags: [],
      modules: [{ name: "worker.js", type: "esm", path: "worker.js" }],
      assetsDirectory: "assets",
      spa: true,
    },
    null,
    2,
  ),
);
const size = fs.statSync(path.join(outDir, "worker.js")).size;
console.log(`Done. worker.js = ${(size / 1024).toFixed(0)} KB`);
