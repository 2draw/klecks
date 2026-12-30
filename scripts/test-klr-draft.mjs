// Browser tests of drafts with the .klr recording (format klecks-tiles-2, embed-draft.ts), in
// Chrome and WebKit through Playwright, against scripts/test-klr.html and the embed in dist/
// (`node scripts/build-2draw.mjs` first, or pass --build).
//
//   node scripts/test-klr-draft.mjs [--build] [--measure] [chromium|webkit ...]
//   (ONLY=<regex>: the tests whose name matches)
//
// 1. Draw; a checkpoint comes by itself after CHECKPOINT_CHANGES changes and seals the
//    recording (the draft holds no open chunk); reload right after a checkpoint and between two:
//    the restored picture is the checkpoint's, exactly; keep drawing; the submitted .klr replays
//    in a fresh page to the final live hashes, the restore chunks' checks included.
// 2. The klecks-tiles-1 fixtures of 2draw.net (worker/test/fixtures/drafts/kleki, read only)
//    open to their expected.png and save on as tiles-2.
// 3. A tiles-1 draft with an MP4 recording's video pieces opens under recording: 'klr' and
//    submits without a timelapse.
// --measure: ~300 strokes at 1200×900 and 3000×3000: draft bytes, checkpoint ms, restore ms.
import { chromium, webkit } from 'playwright-core';
import { execSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import http from 'node:http';
import { dirname, extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { parseKlr } from '../src/app/script/klr/klr-format.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
if (args.includes('--build') || !existsSync(join(root, 'dist/embed.js'))) {
    execSync('node scripts/build-2draw.mjs', { cwd: root, stdio: 'inherit' });
}
const MEASURE = args.includes('--measure');
const which = args.filter((a) => !a.startsWith('--'));
const browsers = which.length ? which : ['chromium', 'webkit'];
// 2draw.net's draft fixtures, read only (KLR_FIXTURES=<dir> to point elsewhere)
const FIXTURES =
    process.env.KLR_FIXTURES ??
    [
        '/Users/marcello/github/2draw.net/worker/test/fixtures/drafts/kleki',
        '/Users/marcello/github/2draw.net/.claude/worktrees/switch-to-klecks-9d52fa/worker/test/fixtures/drafts/kleki',
    ].find((d) => existsSync(d));

const lockPath = '/Users/marcello/github/2draw.net/worker/scripts/lib/e2e-lock.ts';
if (existsSync(lockPath) && process.env.E2E_LOCK !== '0') {
    const { e2eLock } = await import(lockPath);
    await e2eLock('klecks test-klr-draft');
}

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.woff2': 'font/woff2', '.svg': 'image/svg+xml' };
const server = http.createServer((req, res) => {
    const path = normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname)).replace(/^\/+/, '');
    const file = join(root, path);
    if (!file.startsWith(root) || !existsSync(file) || !/^(dist|scripts)\//.test(path)) {
        res.statusCode = 404;
        return res.end();
    }
    res.setHeader('content-type', TYPES[extname(file)] ?? 'application/octet-stream');
    res.end(readFileSync(file));
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = `http://localhost:${server.address().port}/scripts/test-klr.html`;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let failures = 0;

function watch(page) {
    page.on('pageerror', (e) => console.error('  [pageerror]', e.message));
    page.on('console', (m) => {
        if (m.type() === 'error' || (m.type() === 'warning' && !m.text().includes('willReadFrequently'))) console.error(`  [${m.type()}]`, m.text());
    });
}
async function open(context, query = '') {
    const page = await context.newPage();
    watch(page);
    await page.goto(base + query);
    await page.evaluate(() => window.ready);
    await sleep(300);
    return page;
}
async function reload(page) {
    await page.reload();
    await page.evaluate(() => window.ready);
    await sleep(300);
}

async function test(name, fn) {
    if (process.env.ONLY && !new RegExp(process.env.ONLY).test(name)) return;
    process.stdout.write(`  ${name} ... `);
    try {
        const note = await fn();
        console.log('ok' + (note ? ` (${note})` : ''));
    } catch (e) {
        failures++;
        console.log('FAILED');
        console.error(e);
    }
}

// n scripted strokes, brushes in turn, a rest every `restEvery` (a quiet gap for checkpoints)
async function draw(page, n, { seed = 1, restEvery = 0, restMs = 900 } = {}) {
    await page.evaluate(
        async ({ n, seed, restEvery, restMs }) => {
            const kc = api.klCanvas;
            const W = kc.getWidth(), H = kc.getHeight();
            let s = seed;
            const r = () => (s = (s * 16807) % 2147483647) / 2147483647;
            const BRUSHES = ['penBrush', 'blendBrush', 'sketchyBrush', 'pixelBrush', 'chemyBrush', 'smudgeBrush', 'penBrush', 'eraserBrush'];
            const scale = Math.max(1, Math.min(W, H) / 900);
            for (let i = 0; i < n; i++) {
                if (i % 6 === 0) {
                    const id = BRUSHES[Math.floor(i / 6) % BRUSHES.length];
                    api.setBrush(id);
                    api.getBrushUi().setSize(2 + Math.round(r() * 20 * scale));
                    api.getBrushUi().setOpacity(0.3 + Math.round(r() * 70) / 100);
                    if (id !== 'eraserBrush') api.setColor({ r: Math.floor(r() * 256), g: Math.floor(r() * 256), b: Math.floor(r() * 256) });
                }
                const m = 10 + Math.floor(r() * 25);
                let x = 40 + r() * (W - 80), y = 40 + r() * (H - 80), a = r() * 6.28;
                const step = (3 + r() * 10) * scale;
                const pts = [];
                for (let k = 0; k < m; k++) {
                    pts.push([x, y, 0.3 + 0.7 * Math.abs(Math.sin(k * 0.3 + r()))]);
                    a += (r() - 0.5) * 0.5;
                    x = Math.min(W - 5, Math.max(5, x + Math.cos(a) * step));
                    y = Math.min(H - 5, Math.max(5, y + Math.sin(a) * step));
                }
                await stroke(pts, i % 2);
                if (restEvery && i % restEvery === restEvery - 1) await sleep(restMs);
            }
        },
        { n, seed, restEvery, restMs },
    );
}

const state = (page) => page.evaluate(() => ({ ...draftState, tail: undefined, klrOpen: 'open' in (draftState.tail?.klr ?? {}), klrV: draftState.tail?.klr?.v, klrPieces: draftState.tail?.klr?.pieces.length ?? 0, format: draftState.tail?.format, info: klecks.getDraftInfo(), klr: klecks.getKlrInfo() }));
const hashes = (page) => page.evaluate(() => liveHashes());

async function replayFresh(context, base64) {
    const fresh = await open(context, '?player');
    const result = await fresh.evaluate((b) => window.replay(b), base64);
    await fresh.close();
    return result;
}

// a 2draw device-copy fixture (test/draft-fixtures harness dump) as the store's `saved`
function fixtureToSaved(dir) {
    const d = JSON.parse(readFileSync(join(dir, 'draft.json'), 'utf8'));
    const stores = d.device.indexedDB.find((x) => x.name === '2draw-device-copies').stores;
    const rec = stores.find((x) => x.name === 'copies').records[0].value;
    const pieces = stores.find((x) => x.name === 'pieces').records.map((x) => x.value).sort((a, b) => a.n - b.n);
    const bytes = (v) => v.$ab ?? v.$ta ?? v.data;
    const tailB64 = bytes(rec.files.tail);
    const tail = JSON.parse(Buffer.from(tailB64, 'base64').toString('utf8'));
    return {
        format: rec.meta?.format ?? tail.format,
        tail: tailB64,
        pieces: pieces.filter((p) => p.n > 0).map((p) => bytes(p.data)), // piece 0 is the head
        expected: readFileSync(join(dir, 'expected.png')).toString('base64'),
        note: d.note,
    };
}

for (const name of browsers) {
    console.log(name);
    const browser =
        name === 'chromium'
            ? await chromium.launch(process.env.PW_CHROMIUM ? { executablePath: process.env.PW_CHROMIUM } : { channel: 'chrome' })
            : await webkit.launch();

    await test('checkpoints, reloads, exact restore, the .klr replays to the final picture', async () => {
        const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
        const page = await open(context, '?idle');
        await page.evaluate(() => clearDraft());
        await page.goto(base + '?draft');
        await page.evaluate(() => window.ready);
        await sleep(300);

        // a checkpoint by itself after 50 changes and a rest
        await draw(page, 52, { seed: 3 });
        await sleep(1500);
        let st = await state(page);
        assert.ok(st.saves >= 1, 'no checkpoint after 52 strokes');
        assert.equal(st.format, 'klecks-tiles-2');
        assert.equal(st.klrOpen, false, 'no open chunk in the tail');
        assert.equal(st.klrV, 2);
        assert.ok(st.klrPieces >= 1, 'the checkpoint sealed a chunk');
        const auto = st.saves;

        // reload right after a checkpoint
        await draw(page, 10, { seed: 5 });
        await page.evaluate(() => { api.klCanvas.floodFill(1, 300, 300, { r: 10, g: 200, b: 90 }, 1, 30, 'current', 0, true); api.undo(); });
        // (and a stroke: had a save just landed, a fill undone again would be nothing to save)
        await draw(page, 1, { seed: 6 });
        await page.evaluate(() => flushDraft());
        const h1 = await hashes(page);
        let part1;
        {
            // what the draft keeps replays to the checkpoint's picture
            const part = (part1 = await page.evaluate(() => klrDraftBase64()));
            const ctx = await browser.newContext();
            const r = await replayFresh(ctx, part);
            await ctx.close();
            const liveCached = await page.evaluate(() => klecks.embed.klr.hashLayers(true));
            assert.deepEqual({ fresh: r.hashesFresh, cached: r.hashes, liveCached }, { fresh: h1, cached: h1, liveCached: h1 }, 'the draft\'s recording replays to the checkpoint');
        }
        await reload(page);
        assert.deepEqual(await hashes(page), h1, 'restored right after a checkpoint');

        // keep drawing, a checkpoint, more drawing that isn't saved, reload
        await draw(page, 12, { seed: 7 });
        {
            // the restored recording: the draft's chunks as they were, then a chunk that starts
            // on a restore, with the restored picture's hashes
            const now = parseKlr(new Uint8Array(Buffer.from(await page.evaluate(() => klrDraftBase64()), 'base64')));
            const before = parseKlr(new Uint8Array(Buffer.from(part1, 'base64')));
            assert.deepEqual(now.chunks.slice(0, before.chunks.length), before.chunks, 'the draft\'s chunks kept as they were');
            assert.deepEqual(now.chunks[before.chunks.length].restore, h1, 'the restore chunk holds the restored picture');
            assert.ok(before.chunks.every((c) => !c.restore));
        }
        await page.evaluate(() => { api.copy(); api.paste({ transform: { x: 600, y: 450, width: 500, height: 400, angleDeg: 8 } }); });
        await draw(page, 3, { seed: 8 });
        await page.evaluate(() => flushDraft());
        const h2 = await hashes(page);
        st = await state(page);
        assert.equal(st.klrOpen, false, 'no open chunk in the tail');
        await draw(page, 8, { seed: 9 }); // between checkpoints: lost with the reload
        assert.notDeepEqual(await hashes(page), h2);
        await reload(page);
        assert.deepEqual(await hashes(page), h2, 'restored between checkpoints: the last checkpoint');

        // fresh history after restore: nothing to undo yet
        const undone = await page.evaluate(async () => { const before = liveHashes(); api.undo(); await sleep(10); return before.join() === liveHashes().join(); });
        assert.ok(undone, 'undo right after a restore changes nothing');
        await draw(page, 10, { seed: 11 });
        await page.evaluate(async () => { api.undo(); await sleep(10); api.undo(); await sleep(10); api.redo(); await sleep(10); });
        await draw(page, 4, { seed: 12 });
        await sleep(200);
        const final = await hashes(page);
        const base64 = await page.evaluate(() => klrBase64());
        const klrInfo = await page.evaluate(() => klecks.getKlrInfo());
        await context.close();

        const file = parseKlr(new Uint8Array(Buffer.from(base64, 'base64')));
        const restores = file.chunks.filter((c) => c.restore).length;
        assert.equal(restores, 2, 'a restore chunk per reload');
        assert.equal(file.error, undefined);
        assert.equal(klrInfo.catchAll, 0, 'catch-all fired');
        const replay = await replayFresh(await browser.newContext(), base64);
        assert.equal(replay.startMismatch, false);
        assert.equal(replay.error, undefined);
        assert.deepEqual(replay.hashMismatches, [], 'end / restore hash mismatches');
        assert.deepEqual(replay.hashes, final, 'replay vs final live');
        return `${auto} checkpoint(s) by itself, ${file.chunks.length} chunks, ${restores} restores, ${replay.hashChecks} hash checks, ${base64.length * 3 / 4 | 0} B .klr`;
    });

    // strokes without a rest, by the real mouse: until `saves` saves landed (at most `max` strokes)
    const drawOn = async (page, saves, max, gapMs) => {
        const from = await page.evaluate(() => draftState.saves);
        for (let i = 0; i < max; i++) {
            const x = 420 + (i % 30) * 20, y = 180 + (Math.floor(i / 30) % 8) * 60;
            await page.mouse.move(x, y);
            await page.mouse.down();
            for (let k = 1; k <= 6; k++) await page.mouse.move(x + k * 2, y + k * 7);
            await page.mouse.up();
            await sleep(gapMs);
            if ((await page.evaluate(() => draftState.saves)) - from >= saves) return i + 1;
        }
        return 0;
    };
    await test('drawing on without a rest is saved, between the strokes', async () => {
        const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
        let page = await open(context, '?idle');
        await page.evaluate(() => clearDraft());
        await page.goto(base + '?draft');
        await page.evaluate(() => window.ready);
        await sleep(300);
        // short pauses, then almost none
        const n = [await drawOn(page, 2, 60, 200), await drawOn(page, 2, 200, 40)];
        assert.ok(n[0], 'nothing saved in 60 strokes with short pauses');
        assert.ok(n[1], 'nothing saved in 200 fast strokes');
        const st = await state(page);
        assert.equal(st.midStroke, 0, 'a save handed over during a stroke');
        assert.equal(st.falselySaved, 0, 'saved, with strokes the save lacks');
        // the page dies there: its copy opens, and its recording replays to that picture
        await page.close({ runBeforeUnload: false });
        page = await open(context, '?draft');
        const restored = await hashes(page);
        const r = await replayFresh(await browser.newContext(), await page.evaluate(() => klrDraftBase64()));
        assert.deepEqual({ fresh: r.hashesFresh, cached: r.hashes }, { fresh: restored, cached: restored }, 'the recording is of the same moment as the picture');
        await context.close();
        return `after ${n[0]} and ${n[1]} strokes, ${st.info.checkpoints} saves`;
    });

    await test('a rest of about a second saves at once, not 5 s after the last save', async () => {
        const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
        const page = await open(context, '?idle');
        await page.evaluate(() => clearDraft());
        await page.goto(base + '?draft');
        await page.evaluate(() => window.ready);
        await sleep(300);
        const took = [], pieces = [];
        for (let i = 0; i < 4; i++) {
            // three strokes with short pauses (no rest in them), then the pen away
            const before = await page.evaluate(() => draftState.saves);
            await drawOn(page, Infinity, 3, 200);
            const from = Date.now();
            assert.equal(await page.evaluate(() => draftState.saves), before, 'saved with no rest and nothing due');
            await page.waitForFunction(() => draftState.changes > 0 && !klecks.embed.draft.saving && klecks.embed.draft.changeSeq === klecks.embed.draft.savedSeq, null, { timeout: 20000, polling: 20 });
            took.push(Date.now() - from);
            pieces.push(await page.evaluate(() => klecks.getDraftInfo().klrPieces));
            assert.equal(await page.evaluate(() => draftState.saves), before + 1, 'one save a rest');
        }
        assert.ok(Math.max(...took) < 3000, `saved ${took.join(', ')} ms after the last stroke`);
        // at rest, nothing new: no more saves
        const { saves } = await state(page);
        await sleep(2500);
        assert.equal((await state(page)).saves, saves, 'saved again with nothing drawn');
        const live = await hashes(page);
        await page.close({ runBeforeUnload: false });
        const again = await open(context, '?draft');
        assert.deepEqual(await hashes(again), live, 'the copy has the last stroke');
        await context.close();
        return `${took.join(', ')} ms after the last stroke, ${pieces.join(', ')} pieces`;
    });

    await test('a recording in many pieces: a compaction joins them, and it replays exactly', async () => {
        const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
        const page = await open(context, '?idle');
        await page.evaluate(() => clearDraft());
        await page.goto(base + '?draft');
        await page.evaluate(() => window.ready);
        await sleep(300);
        for (let i = 0; i < 6; i++) {
            await draw(page, 2, { seed: 20 + i });
            await page.evaluate(() => flushDraft());
        }
        const many = await state(page);
        assert.ok(many.klrPieces >= 6, `a piece a save: ${many.klrPieces}`);
        const before = Buffer.from(await page.evaluate(() => klrDraftBase64()), 'base64');
        // the next save is a compaction, with one more stroke
        await page.evaluate(() => { klecks.embed.draft.compactWanted = true; });
        await draw(page, 1, { seed: 30 });
        await page.evaluate(() => flushDraft());
        const one = await state(page);
        assert.equal(one.klrPieces, 1, 'joined');
        const joined = Buffer.from(await page.evaluate(() => klrDraftBase64()), 'base64');
        assert.ok(joined.length > before.length && joined.subarray(0, before.length).equals(before), 'byte for byte what it was, then the new stroke');
        // it goes on, a piece a save, here and after a reload
        await draw(page, 2, { seed: 31 });
        await page.evaluate(() => flushDraft());
        assert.equal((await state(page)).klrPieces, 2);
        const saved = await hashes(page);
        await reload(page);
        assert.deepEqual(await hashes(page), saved, 'it opens as saved');
        await draw(page, 2, { seed: 32 });
        await page.evaluate(() => flushDraft());
        assert.equal((await state(page)).klrPieces, 3);
        const final = await hashes(page);
        const base64 = await page.evaluate(() => klrBase64());
        await context.close();
        const file = parseKlr(new Uint8Array(Buffer.from(base64, 'base64')));
        assert.equal(file.error, undefined);
        assert.equal(file.chunks.filter((c) => c.restore).length, 1);
        const replay = await replayFresh(await browser.newContext(), base64);
        assert.equal(replay.error, undefined);
        assert.deepEqual(replay.hashMismatches, []);
        assert.deepEqual(replay.hashes, final, 'replay vs final live');
        return `${many.klrPieces} pieces to 1, ${file.chunks.length} chunks, ${replay.hashChecks} hash checks`;
    });

    await test('a joining save that fails: the draft stays as it was, and the next save has it all', async () => {
        const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
        const page = await open(context, '?idle');
        await page.evaluate(() => clearDraft());
        await page.goto(base + '?draft');
        await page.evaluate(() => window.ready);
        await sleep(300);
        for (let i = 0; i < 4; i++) {
            await draw(page, 2, { seed: 40 + i });
            await page.evaluate(() => flushDraft());
        }
        const saved = await hashes(page);
        const stored = await page.evaluate(() => exportDraft());
        const before = Buffer.from(await page.evaluate(() => klrDraftBase64()), 'base64');
        const pieces = (await state(page)).klrPieces;
        assert.ok(pieces >= 4, `a piece a save: ${pieces}`);
        // the store refuses the compaction, twice
        await page.evaluate(() => {
            const store = klecks.embed.draft.store, save = store.save;
            window.asked = [];
            window.refuse = true;
            store.save = (s) => {
                window.asked.push(!!s.fresh);
                return window.refuse ? Promise.reject(new Error('test: refused')) : save(s);
            };
            klecks.embed.draft.compactWanted = true;
        });
        for (let i = 0; i < 2; i++) {
            await draw(page, 2, { seed: 50 + i });
            await page.evaluate(() => flushDraft());
        }
        assert.deepEqual(await page.evaluate(() => exportDraft()), stored, 'the stored draft is as it was');
        const unsaved = () => page.evaluate(() => klecks.embed.draft.changeSeq - klecks.embed.draft.savedSeq);
        assert.ok((await unsaved()) > 0, 'what was refused still counts as unsaved');
        {
            // what a reload now would open
            const other = await open(context, '?draft');
            assert.deepEqual(await hashes(other), saved, 'the draft from before opens');
            await other.close({ runBeforeUnload: false });
        }
        await page.evaluate(() => { window.refuse = false; });
        await draw(page, 2, { seed: 60 });
        await page.evaluate(() => flushDraft());
        const asked = await page.evaluate(() => window.asked);
        assert.ok(asked.length >= 3 && asked.every((fresh) => fresh), `every try starts over: ${asked}`);
        assert.equal(await unsaved(), 0);
        assert.equal((await state(page)).klrPieces, 1, 'joined');
        const joined = Buffer.from(await page.evaluate(() => klrDraftBase64()), 'base64');
        assert.ok(joined.length > before.length && joined.subarray(0, before.length).equals(before), 'byte for byte what it was, then the new strokes');
        // and an ordinary save after it
        await draw(page, 2, { seed: 61 });
        await page.evaluate(() => flushDraft());
        assert.equal((await state(page)).klrPieces, 2);
        assert.equal((await page.evaluate(() => window.asked)).at(-1), false);
        const final = await hashes(page);
        const base64 = await page.evaluate(() => klrDraftBase64());
        await reload(page);
        assert.deepEqual(await hashes(page), final, 'it opens as saved');
        await context.close();
        const replay = await replayFresh(await browser.newContext(), base64);
        assert.equal(replay.error, undefined);
        assert.deepEqual(replay.hashMismatches, []);
        assert.deepEqual(replay.hashes, final, 'the whole recording is in the draft');
        return `${pieces} pieces, refused ${asked.length - 1} times, then 1`;
    });

    await test('4096 pieces of recording, those the draft came with included: the next save joins them', async () => {
        const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
        let page = await open(context, '?idle');
        await page.evaluate(() => clearDraft());
        await page.goto(base + '?draft');
        await page.evaluate(() => window.ready);
        await sleep(300);
        // the stroke number `n` since the page opened is saved
        const saved = (n) => page.waitForFunction((n) => klecks.embed.draft.savedSeq === n, n, { timeout: 20000, polling: 20 });
        await drawOn(page, Infinity, 1, 0);
        await saved(1);
        // the same draft with its one chunk listed 4095 times
        const draft = await page.evaluate(() => exportDraft());
        const tail = JSON.parse(Buffer.from(draft.tail, 'base64').toString());
        assert.equal(tail.klr.pieces.length, 1);
        tail.klr.pieces = Array(4095).fill(tail.klr.pieces[0]);
        await page.close({ runBeforeUnload: false });
        page = await open(context, '?idle');
        await page.evaluate((d) => importDraft(d), { ...draft, tail: Buffer.from(JSON.stringify(tail)).toString('base64') });
        await page.goto(base + '?draft');
        await page.evaluate(() => window.ready);
        await sleep(300);
        const took = [], pieces = [];
        for (let i = 0; i < 4; i++) {
            await drawOn(page, Infinity, 1, 0);
            const from = Date.now();
            await saved(i + 1);
            took.push(Date.now() - from);
            pieces.push(await page.evaluate(() => klecks.getDraftInfo().klrPieces));
        }
        const note = `pieces ${pieces.join(', ')}; ${took.join(', ')} ms after the last stroke`;
        assert.deepEqual(pieces, [4096, 4097, 1, 2], note);
        assert.ok(Math.max(...took) < 3000, `each at a rest: ${note}`);
        await context.close();
        return note;
    });

    // the page goes away (its timers never run again) while a save is under way
    for (const at of ['waiting for the pen to rest', 'making its preview picture']) {
        await test(`a page going away wakes a save ${at}`, async () => {
            const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
            let page = await open(context, '?idle');
            await page.evaluate(() => clearDraft());
            await page.goto(base + '?draft');
            await page.evaluate(() => window.ready);
            await sleep(300);
            if (at.startsWith('making')) {
                // the first preview never comes, as in a page put to sleep
                await page.evaluate(() => {
                    const toBlob = HTMLCanvasElement.prototype.toBlob;
                    window.previews = 0;
                    HTMLCanvasElement.prototype.toBlob = function (done, type, ...rest) {
                        if (type === 'image/jpeg' && ++window.previews === 1) return;
                        toBlob.call(this, done, type, ...rest);
                    };
                });
                await draw(page, 3, { seed: 7 });
                await page.waitForFunction(() => window.previews === 1, null, { timeout: 30000 });
                await draw(page, 1, { seed: 8 });
            } else {
                // a pen that never rests, until a save is due: the save then stands waiting
                await draw(page, 3, { seed: 7 });
                await page.evaluate(() => { klecks.embed.draft.input.waitMs = () => 1; });
            }
            await page.evaluate(async (standing) => {
                const d = klecks.embed.draft;
                const end = performance.now() + 30000;
                while (standing && !d.saving && performance.now() < end) await sleep1();
                if (!d.saving) throw new Error('no save under way');
                // no timer runs from here on, the ones set before included
                const last = setTimeout(() => {});
                for (let id = 1; id <= last; id++) clearTimeout(id);
                window.realTimeout = window.setTimeout;
                window.setTimeout = () => 0;
                window.gone = false;
                flushDraft().then(() => (window.gone = true));
                function sleep1() { return new Promise((r) => setTimeout(r, 1)); }
            }, at.startsWith('waiting'));
            for (let i = 0; i < 100 && !(await page.evaluate(() => window.gone)); i++) await sleep(100);
            const left = await page.evaluate(() => ({ gone: window.gone, unsaved: klecks.embed.draft.changeSeq - klecks.embed.draft.savedSeq, saves: draftState.saves }));
            assert.deepEqual({ gone: left.gone, unsaved: left.unsaved }, { gone: true, unsaved: 0 }, 'left unsaved: ' + JSON.stringify(left));
            await page.evaluate(() => { window.setTimeout = window.realTimeout; });
            const live = await hashes(page);
            await page.close({ runBeforeUnload: false });
            page = await open(context, '?draft');
            assert.deepEqual(await hashes(page), live, 'it opens as left');
            await context.close();
            return `${left.saves} saves`;
        });
    }

    // a hand on the canvas the whole time, never still for long, beside a pen: the hand's touch
    // comes before the pen's first stroke or after it; every pen stroke is drawn
    for (const first of ['pen', 'hand']) {
        await test(`a hand resting on the canvas for a minute holds up no save (the ${first} first)`, async () => {
            const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
            const page = await open(context, '?idle');
            await page.evaluate(() => clearDraft());
            await page.goto(base + '?draft');
            await page.evaluate(() => window.ready);
            await sleep(300);
            const r = await page.evaluate(async (first) => {
                const target = document.elementFromPoint(500, 400);
                const send = (type, id, kind, x, y, buttons) =>
                    (type === 'pointerdown' ? target : document.documentElement).dispatchEvent(
                        new PointerEvent(type, { bubbles: true, cancelable: true, composed: true, pointerId: id, pointerType: kind, isPrimary: id === 5, clientX: x, clientY: y, pageX: x, pageY: y, button: type === 'pointermove' ? -1 : 0, buttons, pressure: buttons ? 0.5 : 0, width: kind === 'touch' ? 60 : 1, height: kind === 'touch' ? 60 : 1 }),
                    );
                const penStroke = async (i) => {
                    const x = 420 + (i % 30) * 14, y = 200 + (Math.floor(i / 30) % 4) * 70;
                    send('pointermove', 5, 'pen', x, y, 0);
                    send('pointerdown', 5, 'pen', x, y, 1);
                    for (let k = 1; k <= 8; k++) { await sleep(16); send('pointermove', 5, 'pen', x + k, y + k * 6, 1); }
                    send('pointerup', 5, 'pen', x + 8, y + 48, 0);
                };
                // (something to save, before the hand)
                await penStroke(0);
                if (first === 'hand') await sleep(3500); // the pen is put away for a moment
                else send('pointerdown', 5, 'pen', 430, 210, 1);
                let handX = 800;
                send('pointerdown', 9, 'touch', handX, 620, 1);
                const shifting = setInterval(() => send('pointermove', 9, 'touch', (handX = handX === 800 ? 803 : 800), 620, 1), 100);
                if (first === 'pen') send('pointerup', 5, 'pen', 430, 210, 0);
                else await sleep(400);
                const from = { saves: draftState.saves, changes: klecks.embed.draft.changeSeq };
                const t0 = performance.now();
                let i = 1, handLed = 0, lastSaves = from.saves, strokesWithout = 0, mostWithout = 0;
                for (; performance.now() - t0 < 60000; i++) {
                    await penStroke(i);
                    if (api.isDrawing()) handLed++;
                    strokesWithout = draftState.saves === lastSaves ? strokesWithout + 1 : 0;
                    lastSaves = draftState.saves;
                    mostWithout = Math.max(mostWithout, strokesWithout);
                    await sleep(350);
                }
                const unsaved = klecks.embed.draft.changeSeq - klecks.embed.draft.savedSeq;
                clearInterval(shifting);
                send('pointerup', 9, 'touch', handX, 620, 0);
                return { strokes: i - 1, saves: draftState.saves - from.saves, before: from, changes: klecks.embed.draft.changeSeq - from.changes, handLed, mostWithout, unsaved, falselySaved: draftState.falselySaved, all: draftState.saves };
            }, first);
            assert.ok(r.all >= 1, 'nothing saved: ' + JSON.stringify(r));
            assert.ok(r.changes >= r.strokes, 'strokes of the pen not drawn: ' + JSON.stringify(r));
            assert.ok(r.saves >= 5, 'saves held up by the hand: ' + JSON.stringify(r));
            assert.equal(r.falselySaved, 0);
            await context.close();
            return JSON.stringify(r);
        });
    }

    // the hand that lands before the pen
    await test('a pen that lands takes over from the hand, and what the hand just drew goes', async () => {
        const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
        const page = await open(context, '?idle');
        await page.evaluate(() => clearDraft());
        await page.goto(base + '?draft');
        await page.evaluate(() => window.ready);
        await sleep(300);
        const r = await page.evaluate(async () => {
            const target = document.elementFromPoint(500, 400);
            const send = (type, id, kind, x, y, buttons) =>
                (type === 'pointerdown' ? target : document.documentElement).dispatchEvent(
                    new PointerEvent(type, { bubbles: true, cancelable: true, composed: true, pointerId: id, pointerType: kind, isPrimary: id === 5, clientX: x, clientY: y, pageX: x, pageY: y, button: type === 'pointermove' ? -1 : 0, buttons, pressure: buttons ? 0.5 : 0 }),
                );
            const draw = async (id, kind, x, y, up = true, n = 8) => {
                send('pointerdown', id, kind, x, y, 1);
                for (let k = 1; k <= n; k++) { await sleep(16); send('pointermove', id, kind, x + k * 3, y + k * 5, 1); }
                if (up) send('pointerup', id, kind, x + n * 3, y + n * 5, 0);
            };
            const history = () => klecks.embed.klApp.getKlHistory().getEntries().length;
            const same = (a, b) => a.join() === b.join();
            const zoom = () => JSON.stringify(klecks.embed.klApp.easel.targetTransform);
            const out = {};
            // the picture with a pen stroke alone, to compare
            await draw(5, 'pen', 700, 300);
            await sleep(50);
            const alone = liveHashes();
            api.undo();
            await sleep(50);
            const blank = liveHashes(), entries = history(), view = zoom();

            // the hand is drawing when the pen lands
            await draw(9, 'touch', 450, 300, false, 25);
            out.handDrew = api.isDrawing();
            await draw(5, 'pen', 700, 300);
            await sleep(50);
            out.penOnly = same(liveHashes(), alone);
            // the hand still down, and moving: it draws nothing more
            for (let k = 0; k < 10; k++) { await sleep(16); send('pointermove', 9, 'touch', 500 + k * 5, 400, 1); }
            send('pointerup', 9, 'touch', 550, 400, 0);
            await sleep(700);
            out.stillPenOnly = same(liveHashes(), alone);
            api.undo();
            await sleep(50);
            out.oneUndo = same(liveHashes(), blank) && history() === entries;

            // three places of the hand at once, just before the pen, lifted quickly: no tap, no pinch
            for (const [id, x] of [[11, 450], [12, 520], [13, 590]]) send('pointerdown', id, 'touch', x, 450, 1);
            await sleep(40);
            await draw(5, 'pen', 700, 300);
            for (const [id, x] of [[11, 450], [12, 520], [13, 590]]) send('pointerup', id, 'touch', x, 450, 0);
            await sleep(700);
            out.afterThree = same(liveHashes(), alone);
            out.viewKept = zoom() === view;

            // a finger that drew for longer than a second keeps its stroke
            await draw(14, 'touch', 450, 200, false, 90);
            const before = history();
            await draw(5, 'pen', 800, 300);
            send('pointerup', 14, 'touch', 720, 650, 0);
            await sleep(50);
            out.longKept = history() - before;

            // and fingers draw and undo again with the pen gone
            const now = history();
            await sleep(500);
            await draw(15, 'touch', 450, 500);
            await sleep(700);
            out.fingerDraws = history() - now;
            for (const [id, x] of [[16, 450], [17, 520]]) send('pointerdown', id, 'touch', x, 450, 1);
            await sleep(60);
            for (const [id, x] of [[16, 450], [17, 520]]) send('pointerup', id, 'touch', x, 450, 0);
            await sleep(100);
            out.tapUndoes = now + out.fingerDraws - history();
            return out;
        });
        assert.deepEqual(r, { handDrew: true, penOnly: true, stillPenOnly: true, oneUndo: true, afterThree: true, viewKept: true, longKept: 2, fingerDraws: 1, tapUndoes: 1 });
        await page.evaluate(() => flushDraft());
        const final = await hashes(page);
        const base64 = await page.evaluate(() => klrBase64());
        await context.close();
        const replay = await replayFresh(await browser.newContext(), base64);
        assert.equal(replay.error, undefined);
        assert.deepEqual(replay.hashes, final, 'replay vs final live');
    });

    // a lift the page never hears of, as when the window goes away
    await test('a pen whose lift is never heard of keeps nothing from being drawn', async () => {
        const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
        const page = await open(context, '?idle');
        await page.evaluate(() => clearDraft());
        await page.goto(base + '?draft');
        await page.evaluate(() => window.ready);
        await sleep(300);
        const r = await page.evaluate(async () => {
            const target = document.elementFromPoint(500, 400);
            const send = (type, id, kind, x, y, buttons) =>
                (type === 'pointerdown' ? target : document.documentElement).dispatchEvent(
                    new PointerEvent(type, { bubbles: true, cancelable: true, composed: true, pointerId: id, pointerType: kind, isPrimary: true, clientX: x, clientY: y, pageX: x, pageY: y, button: type === 'pointermove' ? -1 : 0, buttons, pressure: buttons ? 0.5 : 0 }),
                );
            const away = () => window.dispatchEvent(new Event('blur'));
            const draw = async (id, kind, x, y, { up = true, blurAt = -1 } = {}) => {
                send('pointerdown', id, kind, x, y, 1);
                for (let k = 1; k <= 20; k++) {
                    await sleep(16);
                    if (k === blurAt) away();
                    send('pointermove', id, kind, x + k * 3, y + k * 5, 1);
                }
                if (up) send('pointerup', id, kind, x + 60, y + 100, 0);
                await sleep(400); // (a touch may still become a tap or a pinch)
            };
            const history = () => klecks.embed.klApp.getKlHistory().getEntries().length;
            const out = {};
            // the window goes away while the pen draws on: one stroke, all of it
            const blank = history();
            await draw(20, 'pen', 450, 200);
            const whole = liveHashes().join();
            api.undo();
            await sleep(50);
            await draw(21, 'pen', 450, 200, { blurAt: 8 });
            out.drawsOn = liveHashes().join() === whole && history() === blank + 1;

            // its lift is lost with the window: a finger draws again, and pinches
            let from = history();
            await draw(22, 'pen', 550, 200, { up: false });
            away();
            await draw(23, 'touch', 650, 200);
            out.fingerDraws = history() - from;
            const view = JSON.stringify(klecks.embed.klApp.easel.targetTransform);
            await draw(24, 'pen', 750, 200, { up: false });
            away();
            send('pointerdown', 25, 'touch', 500, 400, 1);
            send('pointerdown', 26, 'touch', 600, 400, 1);
            for (let k = 1; k <= 10; k++) { await sleep(16); send('pointermove', 26, 'touch', 600 + k * 5, 400, 1); }
            send('pointerup', 25, 'touch', 500, 400, 0);
            send('pointerup', 26, 'touch', 650, 400, 0);
            await sleep(400);
            out.pinches = JSON.stringify(klecks.embed.klApp.easel.targetTransform) !== view;

            // it was there after all, held still: its stroke has ended, and it draws again once lifted
            from = history();
            await draw(29, 'pen', 450, 200, { up: false });
            away();
            await draw(34, 'touch', 850, 200);
            const ended = liveHashes().join();
            for (let k = 1; k <= 10; k++) { await sleep(16); send('pointermove', 29, 'pen', 510 + k * 5, 300, 1); }
            send('pointerup', 29, 'pen', 560, 300, 0);
            await sleep(50);
            out.heldStill = history() - from;
            out.nothingMore = liveHashes().join() === ended;
            await draw(29, 'pen', 450, 250);
            out.drawsAgain = history() - from;

            // lost without a word: the next pen draws
            from = history();
            await draw(27, 'pen', 450, 350, { up: false });
            await draw(28, 'pen', 550, 350);
            out.nextPenDraws = history() - from;

            // fingers whose lifts are lost, more than are heard at once: the next one draws,
            // and what one drew just before the window went away stays
            from = history();
            for (const id of [30, 31, 32]) { await draw(id, 'touch', 450 + (id - 30) * 100, 450, { up: false }); away(); }
            await draw(33, 'touch', 750, 450);
            out.fingersLost = history() - from;
            return out;
        });
        assert.deepEqual(r, { drawsOn: true, fingerDraws: 2, pinches: true, heldStill: 2, nothingMore: true, drawsAgain: 3, nextPenDraws: 2, fingersLost: 4 });
        await context.close();
    });

    await test('klecks-tiles-1 fixtures open as drawn and save on as tiles-2', async () => {
        if (!FIXTURES) throw new Error('no fixtures (KLR_FIXTURES)');
        const dirs = readdirSync(FIXTURES).filter((d) => d.startsWith('klecks-tiles-1-')).sort();
        assert.ok(dirs.length >= 4);
        const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
        for (const dir of dirs) {
            const f = fixtureToSaved(join(FIXTURES, dir));
            const tail = JSON.parse(Buffer.from(f.tail, 'base64').toString('utf8'));
            const page = await open(context, '?idle');
            await page.evaluate((d) => importDraft(d), { format: f.format, tail: f.tail, pieces: f.pieces });
            // the tiles-1 reader, as 2draw opens these today (no recording: the composite is
            // drawn as when the fixture was made; under 'klr' canvases are software ones and a
            // half-opacity layer composites with other rounding)
            await page.goto(base + `?draft&norec&w=${tail.width}&h=${tail.height}`);
            await page.evaluate(() => window.ready);
            await sleep(300);
            // expected.png was drawn by Chrome (2draw's test:drafts runs Chromium only); WebKit
            // composites a half-opacity layer with other rounding
            const diff = await page.evaluate((png) => pngDiff(png), f.expected);
            if (name === 'chromium') assert.deepEqual(diff, { differing: 0 }, dir);
            else assert.ok(diff.differing !== undefined, dir + ' opens at its size');
            await draw(page, 2, { seed: 13 });
            await page.evaluate(() => flushDraft());
            const st = await page.evaluate(() => draftState.tail?.format);
            assert.equal(st, 'klecks-tiles-2', dir + ' saves on as tiles-2');
            const after = await page.evaluate(() => pngBase64());
            await reload(page);
            assert.deepEqual(await page.evaluate((p) => pngDiff(p), after), { differing: 0 }, dir + ' reopens from tiles-2');
            // and under recording: 'klr' it opens too, with the same layers (tiles are exact)
            await page.goto(base + `?draft&w=${tail.width}&h=${tail.height}`);
            await page.evaluate(() => window.ready);
            await sleep(300);
            const layers = await page.evaluate(() => api.klCanvas.getLayerCount());
            assert.equal(layers, tail.layers.length, dir + ' under klr');
            await page.close();
        }
        await context.close();
        return `${dirs.length} fixtures`;
    });

    await test('a tiles-1 draft with video pieces opens under klr and submits without a timelapse', async () => {
        const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
        const page = await open(context, '?idle');
        await page.evaluate(() => clearDraft());
        await page.goto(base + '?draft&mp4');
        await page.evaluate(() => window.ready);
        await page.waitForFunction(() => klecks.getRecordingInfo()?.state !== 'starting', null, { timeout: 15000 });
        await sleep(300);
        for (let i = 0; i < 6; i++) {
            const x = 420 + i * 60, y = 200 + i * 30;
            await page.mouse.move(x, y);
            await page.mouse.down();
            for (let k = 1; k <= 10; k++) await page.mouse.move(x + k * 9, y + k * 5);
            await page.mouse.up();
            await sleep(250);
        }
        await sleep(500);
        await page.evaluate(() => flushDraft());
        const png = await page.evaluate(() => pngBase64());
        const d = await page.evaluate(() => exportDraft());
        const tail = JSON.parse(Buffer.from(d.tail, 'base64').toString('utf8'));
        const hasVideo = !!tail.video?.clips?.length;
        // as the tiles-1 build wrote it: the same tail, the old format name
        tail.format = 'klecks-tiles-1';
        const old = { format: 'klecks-tiles-1', tail: Buffer.from(JSON.stringify(tail)).toString('base64'), pieces: d.pieces };
        await page.evaluate((x) => importDraft(x), old);
        await page.goto(base + '?draft');
        await page.evaluate(() => window.ready);
        await sleep(300);
        assert.deepEqual(await page.evaluate((p) => pngDiff(p), png), { differing: 0 });
        const clips = await page.evaluate(async () => (await klecks.getRecording()).length);
        assert.equal(clips, 0, 'no timelapse');
        await draw(page, 3, { seed: 17 });
        const out = await page.evaluate(async () => ({ klr: klecks.getKlr()?.length ?? 0, png: (await klecks.getPNG()).size, psd: (await klecks.getPSD()).size }));
        assert.ok(out.klr > 0 && out.png > 0 && out.psd > 0);
        await page.evaluate(() => flushDraft());
        const st = await state(page);
        assert.equal(st.format, 'klecks-tiles-2');
        await context.close();
        return `${hasVideo ? 'with' : 'WITHOUT (no encoder)'} video pieces; .klr ${out.klr} B`;
    });

    if (MEASURE) {
        for (const [w, h] of [[1200, 900], [3000, 3000]]) {
            await test(`measure: 300 strokes at ${w}x${h}`, async () => {
                const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
                const page = await open(context, '?idle');
                await page.evaluate(() => clearDraft());
                await page.goto(base + `?draft&w=${w}&h=${h}`);
                await page.evaluate(() => window.ready);
                await sleep(300);
                await draw(page, 300, { seed: 21, restEvery: 25 });
                await sleep(1500);
                await page.evaluate(() => flushDraft());
                const st = await state(page);
                const live = await hashes(page);
                await reload(page);
                const restored = await page.evaluate(() => klecks.getDraftInfo().restoreMs);
                assert.deepEqual(await hashes(page), live);
                await context.close();
                const i = st.info;
                return (
                    `draft ${(st.bytes / 1024).toFixed(0)} kB in ${st.pieces} pieces + tail ${(st.tailBytes / 1024).toFixed(1)} kB ` +
                    `(${i.klrPieces} .klr pieces, .klr ${(st.klr.bytes / 1024).toFixed(1)} kB); ` +
                    `${i.checkpoints} checkpoints, last ${i.lastMs.toFixed(1)} ms, max ${i.maxMs.toFixed(1)} ms main thread; ` +
                    `longest unbroken stretch ${i.sliceMaxMs.toFixed(1)} ms; the seal (coding + any hashes left) last ${st.klr.sealMs.toFixed(1)} ms, max ${st.klr.sealMaxMs.toFixed(1)} ms; ` +
                    `restore ${restored.toFixed(0)} ms; hash tiles read ${st.klr.hashTilesRead}`
                );
            });
        }
    }
    await browser.close();
}
server.close();
if (failures) {
    console.log(`${failures} failed`);
    process.exit(1);
}
console.log('all passed');
