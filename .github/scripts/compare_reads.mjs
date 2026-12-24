// Serve a synthetic fixture to Safari. Use only a trusted peer checkout.
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { createHash } from "node:crypto";

const resources = new URL("../../MCPSafari/MCPSafari Extension/Resources/", import.meta.url);
const source = name => readFileSync(new URL(name, resources), "utf8");
function benchmark() {
    const rows = [];
    for (const length of [50000, 500000]) {
        const text = "A simple line of page text. ".repeat(length).slice(0, length).trimEnd();
        document.body.textContent = text;
        const chunk = 4000;
        const ours = () => {
            const first = window.__mcpSafari.readPage({ format: "text_page", maxChars: chunk });
            const next = window.__mcpSafari.readPage({ format: "text_page", cursor: first.nextCursor, maxChars: chunk });
            return [JSON.stringify(first), JSON.stringify(next)];
        };
        // Mirror the peer's extension read_page transport before its actual window helper.
        const theirs = () => [0, chunk].map(offset => pageTextWindow(JSON.stringify({
            title: document.title, url: location.href,
            text: (document.body.innerText || document.body.textContent || "").substring(0, READ_FETCH_CHARS),
        }), { maxLength: chunk, offset }));
        const batch = 10;
        const times = [[], []];
        for (let sample = -4; sample < 31; sample++) {
            for (const index of sample % 2 ? [1, 0] : [0, 1]) {
                const fn = [ours, theirs][index];
                const start = performance.now();
                for (let i = 0; i < batch; i++) fn();
                if (sample >= 0) times[index].push((performance.now() - start) / batch);
            }
        }
        for (const [i, fn] of [ours, theirs].entries()) {
            const parts = fn();
            if (parts.map(value => JSON.parse(value).text).join("") !== text.slice(0, 2 * chunk)) {
                throw Error("Different page contents");
            }
            times[i].sort((a, b) => a - b);
            rows.push({ length: text.length, reader: ["MCPSafari", "safari-mcp"][i],
                medianMs: times[i][15], p95Ms: times[i][29], resultBytes: new TextEncoder().encode(parts.join("")).length });
        }
    }
    return rows;
}
const render = runInNewContext(source("background-page.js") + "\nrenderDocumentPNG");
if (!process.argv[2]) throw Error("Supply a trusted safari-mcp checkout path");
const peer = readFileSync(join(process.argv[2], "text-window.js"), "utf8");
console.log("text-window.js SHA256", createHash("sha256").update(peer).digest("hex"));

async function runFixture() {
    const results = [];
    document.body.style.height = "2200px";
    document.querySelector("article").style.marginTop = "500px";
    window.scrollTo(0, 500);
    for (const [selector, fullPage, width, height] of [
        [null, false, innerWidth, innerHeight],
        ["article", false, 120, 80],
        [null, true, Math.max(innerWidth, document.documentElement.scrollWidth), Math.max(innerHeight, document.documentElement.scrollHeight)],
    ]) {
        const result = await renderDocumentPNG(selector, fullPage);
        if (result.error) throw Error(result.error);
        const img = new Image();
        img.src = "data:image/png;base64," + result.image;
        await img.decode();
        const ctx = document.createElement("canvas").getContext("2d");
        ctx.drawImage(img, 0, fullPage ? -500 : 0);
        const pixel = ctx.getImageData(10, 10, 1, 1).data;
        if (img.width !== width || img.height !== height || pixel.join() !== "255,0,0,255") {
            throw Error("Unexpected dimensions or pixel in " + JSON.stringify(result.renderedSize));
        }
        results.push(result.renderedSize);
    }
    const rows = benchmark();
    return { pngChecks: results, rows, browser: navigator.userAgent };
}

const assets = new Map([
    ["/", '<!doctype html><style>body{margin:0}article{height:80px;width:120px;background:#f00}</style><article></article><script src="/renderer"></script><script src="/bench"></script>'],
    ["/renderer", source("vendor/html2canvas-pro.min.js")],
    ["/bench", [source("content-core.js"), source("content-snapshot.js"), peer.replaceAll("export ", ""),
        render.toString(), benchmark.toString(), runFixture.toString(),
        `runFixture().catch(e => ({ error: String(e) })).then(result => {
            const block = document.createElement("pre");
            block.textContent = JSON.stringify(result, null, 2);
            document.body.replaceChildren(block);
            window.scrollTo(0, 0);
        })`].join("\n;\n")],
]);
const server = createServer((req, res) => {
    if (!assets.has(req.url)) return res.writeHead(404).end();
    res.setHeader("Content-Type", (req.url === "/" ? "text/html" : "text/javascript") + "; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    res.end(assets.get(req.url));
});
server.listen(0, "127.0.0.1", () => console.log("http://127.0.0.1:" + server.address().port));
