import { KlApp } from '../app/kl-app';
import { isLayerFill, TKlProject, TMixMode } from '../klecks/kl-types';
import {
    THistoryEntryDataComposed,
    THistoryEntryLayerComposed,
    TImageDataTile,
} from '../klecks/history/history.types';
import { sortLayerMap } from '../klecks/history/sort-layer-map';
import { deserializeRecovery, TRecoveryBundle } from '../klecks/storage/kl-recovery-serialization';
import { drawProject } from '../klecks/canvas/draw-project';
import { canvasToBlob } from '../bb/base/canvas';
import { randomUuid } from '../bb/base/base';
import { BB } from '../bb/bb';
import { EmbedInput, getEmbedInput } from './embed-input';
import type { EmbedRecording, TRecordingClip, TRecordingRestored } from './embed-recording';
import type { KlrRecorder, TKlrDraftState } from '../klr/klr-recorder';
import {
    base64ToBytes,
    bytesToBase64,
    checkVideoTail,
    chunksToPieces,
    RECORDING_FPS,
    TVideoChunk,
    TVideoTail,
    unpackChunks,
} from './recording-format';

/**
 * Drafts (opt-in): Klecks saves the drawing in progress through the embedder's store, so a reload
 * or a crash doesn't lose it. The store keeps the bytes as they are.
 *
 * Format 'klecks-tiles-1', the history's 256px tiles:
 * - head: TILES_HEAD.
 * - pieces: append-only. One or more tiles each, back to back: RGBA as in the tile's ImageData,
 *   deflated ('deflate-raw').
 * - tail: JSON (TTail). Per tile a fill color, or where it is: TTileRef.
 * - With a recording (embed-recording.ts), video pieces too: the encoded frames, runs of
 *   u32 length, u8 flags (bit 0: keyframe), bytes (recording-format.ts). TTail.video lists
 *   them per clip; a reader that doesn't know it ignores it.
 *
 * A save appends the tiles that weren't saved yet and replaces the tail. When most saved tiles
 * aren't used anymore, the next save starts over (fresh) with the live ones.
 *
 * Format 'klecks-tiles-2' (written since the .klr recording; tiles-1 is still read, forever):
 * tiles-1 plus, with recording: 'klr' (klr/klr-recorder.ts), TTail.klr: the recording's HEAD and
 * its sealed chunks, framed, in pieces of their own: one an ordinary save (an OPS chunk with its
 * TILES chunk if any), any number of them, byte for byte and in order, once a fresh save joined
 * them. After COMPACT_PIECES pieces of recording, the next save is a fresh one.
 * Saves are checkpoints: once the pen has rested for REST_MS, or, drawing on, in a quiet gap
 * every CHECKPOINT_MS or CHECKPOINT_CHANGES picture changes, whichever comes first, and on
 * flush. Every checkpoint seals the recording's open chunk, so a draft holds no open chunk. The
 * tiles and the recording in a save are taken at the same moment, so a restored draft and its
 * recording agree: the picture opens from the tiles (never by replay) with a fresh undo history,
 * and the recording goes on with a chunk that starts on a restore (its header holds the restored
 * picture's hashes).
 * A tiles-1 draft's video pieces are dropped under recording: 'klr' (no timelapse).
 */

export type TEmbedDraftSaved = {
    format: string;
    pieces: Uint8Array[]; // in order, without the head
    tail: Uint8Array;
};

export type TEmbedDraftSave = {
    format: string;
    head?: Uint8Array; // with fresh
    append: Uint8Array[]; // pieces, after those saved before
    tail: Uint8Array; // replaces the previous tail
    fresh?: boolean; // replaces everything saved before
    thumb?: Blob; // JPEG, at most 256px
};

export type TEmbedDraftStore = {
    save: (save: TEmbedDraftSave) => Promise<void>; // not called again until it settled
    changed: () => void; // the picture changed and isn't saved yet
    onFlush: (flush: () => Promise<void>) => void; // flush() saves right away, e.g. on page hide
    unreadable: (error: unknown) => void; // draft.saved couldn't be opened
};

export type TEmbedDraft = {
    saved: TEmbedDraftSaved | null;
    store: TEmbedDraftStore;
};

export const TILES_FORMAT = 'klecks-tiles-2';
const TILES_FORMATS_READ = ['klecks-tiles-1', 'klecks-tiles-2'];
const TILES_HEAD = 'klecks draft: tiles, klecks-tiles-2\n';
// checkpoints: whichever comes first, once the pen allows (penUp)
const REST_MS = 1000; // no input and no change for this long
export const CHECKPOINT_MS = 5000;
export const CHECKPOINT_CHANGES = 50; // picture changes (strokes, fills, ...) since the last one
const ENC_RAW = 0;
const ENC_DEFLATE = 1;
const QUIET_MS = 500; // the pen rests this long before a save (not between fast strokes) ...
const CAP_MS = 1300; // ... but a save due for this long goes on whenever no stroke is under way
const PEN_POLL_MS = 15; // looking for that moment: the gaps between fast strokes are 20 to 150 ms
const WARM_MAX = 8; // slices of hash tiles before a save goes on without the rest (fast, wide strokes)
const BATCH = 8; // tiles per worker task. Input is checked in between.
const HASH_BATCH = 8; // .klr hash tiles read back per slice before a checkpoint's seal
const PIECE_MAX = 1024 * 1024;
const COMPACT_MIN_BYTES = 4 * 1024 * 1024;
const COMPACT_PIECES = 4096; // of tiles, or of the recording: an embedder may take only so many
const THUMB_PX = 256;
const THUMB_EVERY_MS = 30_000; // (a picture is up to a second in the making in Chrome)

// piece index (0 = first after the head), offset, length, width, height, encoding
type TTileRef = [number, number, number, number, number, number];

type TTail = {
    format: string;
    v: 1;
    width: number;
    height: number;
    projectId: string;
    layers: {
        name: string;
        opacity: number;
        visible: boolean;
        blend: TMixMode;
        clip: boolean;
        tiles: (TTileRef | string)[];
    }[];
    video?: TVideoTail;
    klr?: TKlrTail; // tiles-2
};

// v 2: .klr v0, sealed chunks only (v 1 carried an open chunk of the interim coding: dropped)
type TKlrTail = {
    v: 2;
    head: string; // base64: magic + HEAD chunk
    pieces: number[]; // the sealed chunks, one piece each, in order
    elapsedMs: number;
    seed: number;
    id: number;
};

export type TDraftRestored = {
    format: string;
    project: TKlProject;
    refs: Map<string, TTileRef>;
    pieceSizes: number[];
    video?: TRecordingRestored;
    klr?: TKlrDraftState;
    klrPieces?: number[]; // where klr.sealed is
};

// Deflates or inflates. Self-contained, as it also runs in the worker.
async function deflate(bytes: ArrayBufferView, inflate: boolean): Promise<Uint8Array> {
    const stream = inflate
        ? new DecompressionStream('deflate-raw')
        : new CompressionStream('deflate-raw');
    const blob = new Blob([bytes as BlobPart]);
    return new Uint8Array(await new Response(blob.stream().pipeThrough(stream)).arrayBuffer());
}

const canDeflate = typeof CompressionStream !== 'undefined';
let worker: Worker | null | undefined; // null: none (e.g. a CSP blocks it), the main thread does it
let lastJobId = 0;
const jobs = new Map<number, (result?: { out?: Uint8Array; error?: string }) => void>();

function deflateInWorker(bytes: ArrayBufferView, inflate: boolean): Promise<Uint8Array> {
    if (worker === undefined) {
        const src = `const deflate = ${deflate};
onmessage = async ({ data: { id, bytes, inflate } }) => {
    try {
        const out = await deflate(bytes, inflate);
        postMessage({ id, out }, [out.buffer]);
    } catch (e) {
        postMessage({ id, error: String(e) });
    }
};`;
        try {
            worker = new Worker(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })));
            worker.onmessage = (e) => {
                jobs.get(e.data.id)?.(e.data);
                jobs.delete(e.data.id);
            };
            worker.onerror = (e) => {
                e.preventDefault();
                worker = null;
                jobs.forEach((done) => done());
                jobs.clear();
            };
        } catch (e) {
            worker = null;
        }
    }
    if (!worker) {
        return deflate(bytes, inflate);
    }
    const id = ++lastJobId;
    worker.postMessage({ id, bytes, inflate });
    return new Promise((resolve, reject) => {
        jobs.set(id, (result) => {
            if (!result) {
                deflate(bytes, inflate).then(resolve, reject);
            } else if (result.error) {
                reject(new Error(result.error));
            } else {
                resolve(result.out!);
            }
        });
    });
}

function getLayers(composed: THistoryEntryDataComposed): THistoryEntryLayerComposed[] {
    return Object.values(composed.layerMap).sort(sortLayerMap);
}

// What a save holds. Selection and active layer don't count. Tiles are immutable.
function getPictureKey(composed: THistoryEntryDataComposed): unknown[] {
    const key: unknown[] = [composed.size.width, composed.size.height];
    for (const l of getLayers(composed)) {
        key.push(l.name, l.opacity, l.isVisible, l.mixModeStr, l.hasClipping, ...l.tiles);
    }
    return key;
}

function concatBytes(parts: Uint8Array[], size: number): Uint8Array {
    const result = new Uint8Array(size);
    let offset = 0;
    for (const part of parts) {
        result.set(part, offset);
        offset += part.length;
    }
    return result;
}

export async function restoreDraft(saved: TEmbedDraftSaved): Promise<TDraftRestored> {
    const tail = JSON.parse(new TextDecoder().decode(saved.tail)) as TTail;
    if (
        !TILES_FORMATS_READ.includes(saved.format) ||
        tail.format !== saved.format ||
        tail.v !== 1
    ) {
        throw new Error('Unsupported draft format: ' + saved.format);
    }
    // Every saved tile gets an id, so the next save only appends new tiles.
    const refs = new Map<string, TTileRef>();
    const idByRef = new Map<string, string>(); // a tile can be in more than one layer
    const layers = tail.layers.map((layer) => ({
        name: layer.name,
        opacity: layer.opacity,
        isVisible: layer.visible,
        mixModeStr: layer.blend,
        hasClipping: layer.clip,
        image: layer.tiles.map((tile) => {
            if (typeof tile === 'string') {
                return { fill: tile };
            }
            const key = tile[0] + ':' + tile[1];
            let id = idByRef.get(key);
            if (!id) {
                id = randomUuid();
                idByRef.set(key, id);
                refs.set(id, tile);
            }
            return { id, sizeBytes: tile[3] * tile[4] * 4 };
        }),
    }));

    const imageDataById: TRecoveryBundle['imageDataById'] = new Map();
    const entries = [...refs];
    for (let i = 0; i < entries.length; i += BATCH) {
        const batch = entries.slice(i, i + BATCH);
        await Promise.all(
            batch.map(async ([id, [piece, offset, length, width, height, enc]]) => {
                let bytes: Uint8Array = saved.pieces[piece].slice(offset, offset + length);
                if (enc === ENC_DEFLATE) {
                    bytes = await deflateInWorker(bytes, true);
                }
                const data = new Uint8ClampedArray(bytes.buffer as ArrayBuffer);
                imageDataById.set(id, new ImageData(data, width, height));
            }),
        );
    }
    const { project } = await deserializeRecovery({
        recovery: {
            projectId: tail.projectId,
            width: tail.width,
            height: tail.height,
            timestamp: 0,
            thumbnail: '',
            layers,
            memoryEstimateBytes: 0,
        },
        imageDataById,
    });
    return {
        format: saved.format,
        project,
        refs,
        pieceSizes: saved.pieces.map((piece) => piece.length),
        video: tail.video ? restoreVideo(tail.video, saved.pieces) : undefined,
        klr: tail.klr ? restoreKlr(tail.klr, saved.pieces) : undefined,
        klrPieces: tail.klr?.pieces.slice(),
    };
}

// The .klr in a draft. One that can't be read is dropped: the drawing opens, the recording
// starts over (from this picture, as a reference).
function restoreKlr(klr: TKlrTail, pieces: Uint8Array[]): TKlrDraftState | undefined {
    try {
        if (klr.v !== 2 || !klr.pieces.every((i) => i >= 0 && i < pieces.length)) {
            throw new Error('bad klr tail');
        }
        return {
            head: base64ToBytes(klr.head),
            sealed: klr.pieces.map((i) => pieces[i].slice()),
            elapsedMs: klr.elapsedMs,
            seed: klr.seed,
            id: klr.id,
        };
    } catch (e) {
        console.error('Draft recording (.klr) unreadable, dropped', e);
        return undefined;
    }
}

// The recording in a draft. One that can't be read is dropped: the drawing opens without it.
function restoreVideo(video: unknown, pieces: Uint8Array[]): TRecordingRestored | undefined {
    try {
        const tail = checkVideoTail(video, pieces.length);
        const clips: TRecordingClip[] = tail.clips.map((c) => {
            const chunks: TVideoChunk[] = [];
            c.pieces.forEach((i) => chunks.push(...unpackChunks(pieces[i])));
            if (chunks.length !== c.frames || (chunks.length && !chunks[0].key)) {
                throw new Error('Recording clip incomplete');
            }
            return {
                codec: c.codec,
                description: base64ToBytes(c.description),
                width: c.width,
                height: c.height,
                chunks,
                savedChunks: chunks.length,
                pieces: c.pieces.slice(),
            };
        });
        return { clips: clips.filter((c) => c.chunks.length > 0) };
    } catch (e) {
        console.error('Draft recording unreadable, dropped', e);
        return undefined;
    }
}

// a promise and what resolves it
function createSignal(): { promise: Promise<undefined>; resolve: () => void } {
    let resolve: () => void = () => {};
    const promise = new Promise<undefined>((r) => (resolve = () => r(undefined)));
    return { promise, resolve };
}

export type TEmbedDraftParams = {
    klApp: KlApp;
    store: TEmbedDraftStore;
    restored?: TDraftRestored;
    recording?: EmbedRecording; // saved with the tiles
    klr?: KlrRecorder; // saved with the tiles (tiles-2)
};

export type TDraftInfo = {
    format: string;
    checkpoints: number;
    // main-thread time of a checkpoint (deflating is in a worker; the store's own write isn't
    // counted), the last and the longest
    lastMs: number;
    maxMs: number;
    sliceMaxMs: number; // the longest stretch of a checkpoint's main-thread time without a break

    savedBytes: number; // pieces, as stored
    tailBytes: number;
    klrPieces: number;
};

/**
 * Saves into the embedder's store once the picture changed and the pen rested, or, drawing on
 * without a rest, between two strokes: nothing of a save runs during a stroke, and no way of
 * drawing puts it off for longer than CAP_MS and a stroke. One save at a time. Tiles are
 * deflated in a worker, a few per task; a stroke that begins meanwhile only makes the save wait
 * for its end. It saves the picture as it was when it began: what came after is the next one's.
 */
export class EmbedDraft {
    private readonly klApp: KlApp;
    private readonly store: TEmbedDraftStore;
    private readonly input: EmbedInput;
    private readonly recording: EmbedRecording | undefined;
    private readonly klr: KlrRecorder | undefined;
    private klrPieces: number[] = []; // pieces holding the sealed chunks saved so far
    private lastCheckpointMs = performance.now(); // when the last save took the picture
    private changedMs = 0; // when the oldest change not saved yet was made
    private lastChangeMs = 0; // when the newest one was
    private busyMs = 0; // main-thread time of the save running
    private busyFrom = 0;
    private readonly info: TDraftInfo = {
        format: TILES_FORMAT,
        checkpoints: 0,
        lastMs: 0,
        maxMs: 0,
        sliceMaxMs: 0,
        savedBytes: 0,
        tailBytes: 0,
        klrPieces: 0,
    };
    private pictureKey: unknown[];
    private changeSeq: number = 0;
    private savedSeq: number = 0;
    private failedSeq: number = -1; // not retried until the next change
    private saving: Promise<void> | undefined;
    private timeout: ReturnType<typeof setTimeout> | undefined;
    private isUrgent: boolean = false; // flushing: no waiting
    private urgent = createSignal(); // resolves as a flush begins
    private wake: () => void = () => {}; // ends the pause a save stands in, if any
    private lastThumbMs: number = -Infinity;

    // what the store holds
    private hasCopy: boolean = false;
    private refs = new Map<string, TTileRef>(); // every tile saved, by id
    private pieceSizes: number[] = [];
    private compactWanted: boolean = false;
    private readonly encoded = new Map<string, { bytes: Uint8Array; enc: number }>();

    // ms from now, or as a flush begins: a page going away may run no timer again
    private pause(ms: number = 0): Promise<void> {
        return new Promise((resolve) => {
            this.wake = resolve;
            setTimeout(resolve, ms);
        });
    }

    // resolves once the pen rests, or, for work due since dueMs, between two strokes past CAP_MS
    private async penUp(dueMs: number): Promise<void> {
        while (!this.isUrgent) {
            const isCapped = performance.now() - dueMs >= CAP_MS;
            // (a stroke that a resting hand draws isn't waited for: it ends when the hand lifts)
            const isDrawing = this.klApp.isDrawing() && !this.input.isHandOnly();
            if (!isDrawing && (isCapped || this.input.waitMs(QUIET_MS) <= 0)) {
                return;
            }
            await this.pause(PEN_POLL_MS);
        }
    }

    private onHistoryChange(): void {
        const key = getPictureKey(this.klApp.getKlHistory().getComposed());
        if (
            key.length === this.pictureKey.length &&
            key.every((v, i) => v === this.pictureKey[i])
        ) {
            return;
        }
        this.pictureKey = key;
        if (this.changeSeq === this.savedSeq) {
            this.changedMs = performance.now();
        }
        this.lastChangeMs = performance.now();
        this.changeSeq++;
        this.store.changed();
        if (this.changeSeq - this.savedSeq >= CHECKPOINT_CHANGES && this.timeout !== undefined) {
            // waiting for the clock: now it's the count
            clearTimeout(this.timeout);
            this.timeout = undefined;
        }
        this.schedule();
    }

    // when a checkpoint is, or was, due
    private getDueMs(): number {
        if (this.changeSeq - this.savedSeq >= CHECKPOINT_CHANGES) {
            return this.changedMs;
        }
        return Math.max(this.changedMs, this.lastCheckpointMs + CHECKPOINT_MS);
    }

    // ms until the artist has rested for REST_MS, should nothing more come (0 or less: rested)
    private getRestMs(): number {
        if (this.klApp.isDrawing() && !this.input.isHandOnly()) {
            return REST_MS;
        }
        return Math.max(
            this.input.waitMs(REST_MS),
            this.lastChangeMs + REST_MS - performance.now(),
        );
    }

    // ms until a save should start, as far as can be told now
    private getWaitMs(): number {
        const dueMs = this.getDueMs() - performance.now();
        return Math.min(dueMs, this.getRestMs());
    }

    // awaits p without counting the wait as the save's main-thread time
    private async w<T>(p: Promise<T>): Promise<T> {
        const slice = performance.now() - this.busyFrom;
        this.busyMs += slice;
        this.info.sliceMaxMs = Math.max(this.info.sliceMaxMs, slice);
        try {
            return await p;
        } finally {
            this.busyFrom = performance.now();
        }
    }

    private schedule(): void {
        if (
            this.timeout !== undefined ||
            this.saving ||
            this.isUrgent ||
            this.changeSeq === this.savedSeq ||
            this.changeSeq === this.failedSeq
        ) {
            return;
        }
        this.timeout = setTimeout(
            () => {
                this.timeout = undefined;
                if (this.getWaitMs() > 0) {
                    this.schedule(); // drawn on since, and not due yet
                } else {
                    void this.startSave();
                }
            },
            Math.max(0, this.getWaitMs()),
        );
    }

    private startSave(): Promise<void> {
        this.saving = this.save().finally(() => {
            this.saving = undefined;
            this.schedule();
        });
        return this.saving;
    }

    // lets input through, and a stroke that began finish
    private async giveWay(dueMs: number): Promise<void> {
        if (this.isUrgent) {
            return;
        }
        await this.pause();
        await this.penUp(dueMs);
    }

    private async makeThumb(): Promise<Blob> {
        const project = this.klApp.getProject();
        const factor = Math.min(1, THUMB_PX / Math.max(project.width, project.height));
        const canvas = drawProject(project, factor);
        const ctx = BB.ctx(canvas);
        ctx.globalCompositeOperation = 'destination-over'; // JPEG: white instead of transparent
        ctx.fillStyle = '#fff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        try {
            return await canvasToBlob(canvas, 'image/jpeg');
        } finally {
            BB.freeCanvas(canvas);
        }
    }

    private async save(): Promise<void> {
        this.busyMs = 0;
        this.busyFrom = performance.now();
        // (begun because the pen rested: due from now)
        const dueMs = Math.min(this.getDueMs(), performance.now());
        await this.w(this.penUp(dueMs));
        // the recording's seal hashes the changed layer tiles: read them back a few at a time
        // first, giving way to input
        for (let i = 0; this.klr && !this.isUrgent && i < WARM_MAX; i++) {
            if (this.klr.warmHashes(HASH_BATCH) === 0) {
                break;
            }
            await this.w(this.giveWay(dueMs));
        }
        const takenMs = performance.now();
        const seq = this.changeSeq;
        const composed = this.klApp.getKlHistory().getComposed();
        // the recording at the same moment as the picture (sealed: no open chunk in a draft)
        // (a fresh save that fails is tried again as a fresh one: the pieces saved before and the
        // joined chunks never mix)
        const fresh = !this.hasCopy || this.compactWanted;
        const klrState = this.klr?.getDraftState(fresh ? PIECE_MAX : 0);
        const layers = getLayers(composed);
        const known = fresh ? new Map<string, TTileRef>() : this.refs;
        const tiles = new Map<string, TImageDataTile>(); // to save, in order
        for (const layer of layers) {
            for (const tile of layer.tiles) {
                if (!isLayerFill(tile) && !known.has(tile.id)) {
                    tiles.set(tile.id, tile);
                }
            }
        }
        for (const id of this.encoded.keys()) {
            if (!tiles.has(id)) {
                this.encoded.delete(id);
            }
        }

        try {
            const todo = [...tiles.values()].filter((tile) => !this.encoded.has(tile.id));
            for (let i = 0; i < todo.length; i += BATCH) {
                await this.w(this.giveWay(dueMs));
                // flushing: stored raw, no worker round trip
                const enc = this.isUrgent || !canDeflate ? ENC_RAW : ENC_DEFLATE;
                await this.w(Promise.all(
                    todo.slice(i, i + BATCH).map(async (tile) => {
                        const d = tile.data.data;
                        const bytes =
                            enc === ENC_RAW
                                ? new Uint8Array(d.buffer, d.byteOffset, d.length)
                                : await deflateInWorker(d, false);
                        this.encoded.set(tile.id, { bytes, enc });
                    }),
                ));
            }

            const firstPiece = fresh ? 0 : this.pieceSizes.length;
            const append: Uint8Array[] = [];
            const newRefs = new Map<string, TTileRef>();
            let parts: Uint8Array[] = [];
            let size = 0;
            const closePiece = () => {
                if (parts.length) {
                    append.push(concatBytes(parts, size));
                    parts = [];
                    size = 0;
                }
            };
            for (const tile of tiles.values()) {
                const { bytes, enc } = this.encoded.get(tile.id)!;
                if (size + bytes.length > PIECE_MAX) {
                    closePiece();
                    await this.w(this.giveWay(dueMs));
                }
                const { width, height } = tile.data;
                newRefs.set(tile.id, [
                    firstPiece + append.length,
                    size,
                    bytes.length,
                    width,
                    height,
                    enc,
                ]);
                parts.push(bytes);
                size += bytes.length;
            }
            closePiece();

            // the recording: its new frames (all of them when fresh), in pieces of their own
            let video: TVideoTail | undefined;
            const videoCommit: { clip: TRecordingClip; to: number; pieces: number[] }[] = [];
            if (this.recording) {
                const parts = await this.w(this.recording.prepareSave(this.isUrgent, fresh));
                if (parts.length) {
                    video = { v: 1, clips: [] };
                    for (const { clip, from, to } of parts) {
                        const indices = fresh ? [] : clip.pieces.slice();
                        for (const piece of chunksToPieces(clip.chunks.slice(from, to), PIECE_MAX)) {
                            indices.push(firstPiece + append.length);
                            append.push(piece);
                        }
                        videoCommit.push({ clip, to, pieces: indices });
                        video.clips.push({
                            codec: clip.codec,
                            description: bytesToBase64(clip.description),
                            width: clip.width,
                            height: clip.height,
                            fps: RECORDING_FPS,
                            frames: to,
                            pieces: indices,
                        });
                    }
                }
            }

            // the recording: sealed chunks not saved yet (all of them, joined, when fresh), a piece each
            let klr: TKlrTail | undefined;
            const klrPieces = fresh ? [] : this.klrPieces.slice();
            if (klrState) {
                for (const chunk of klrState.sealed.slice(klrPieces.length)) {
                    klrPieces.push(firstPiece + append.length);
                    append.push(chunk);
                }
                klr = {
                    v: 2,
                    head: bytesToBase64(klrState.head),
                    pieces: klrPieces,
                    elapsedMs: Math.round(klrState.elapsedMs),
                    seed: klrState.seed,
                    id: klrState.id,
                };
            }

            const tail: TTail = {
                format: TILES_FORMAT,
                v: 1,
                width: composed.size.width,
                height: composed.size.height,
                projectId: composed.projectId.value,
                layers: layers.map((layer) => ({
                    name: layer.name,
                    opacity: layer.opacity,
                    visible: layer.isVisible,
                    blend: layer.mixModeStr,
                    clip: layer.hasClipping,
                    tiles: layer.tiles.map((tile) =>
                        isLayerFill(tile)
                            ? tile.fill
                            : (newRefs.get(tile.id) ?? known.get(tile.id)!),
                    ),
                })),
                ...(video ? { video } : {}),
                ...(klr ? { klr } : {}),
            };
            const tailBytes = new TextEncoder().encode(JSON.stringify(tail));
            const withThumb =
                this.isUrgent || performance.now() - this.lastThumbMs > THUMB_EVERY_MS;
            if (withThumb) {
                await this.w(this.giveWay(dueMs));
            }
            // (a flush that comes meanwhile doesn't wait for it: this save goes without)
            const thumb = withThumb
                ? await this.w(
                      this.isUrgent
                          ? this.makeThumb()
                          : Promise.race([this.makeThumb(), this.urgent.promise]),
                  )
                : undefined;
            await this.w(this.giveWay(dueMs));
            const stored = this.store.save({
                format: TILES_FORMAT,
                ...(fresh ? { head: new TextEncoder().encode(TILES_HEAD), fresh: true } : {}),
                append,
                tail: tailBytes,
                ...(thumb ? { thumb } : {}),
            });
            if (this.changeSeq !== seq) {
                // drawn on since the picture was taken: that isn't in this save
                this.store.changed();
            }
            await this.w(stored);

            if (thumb) {
                this.lastThumbMs = performance.now();
            }
            if (fresh) {
                this.refs = new Map();
                this.pieceSizes = [];
            }
            newRefs.forEach((ref, id) => {
                this.refs.set(id, ref);
                this.encoded.delete(id);
            });
            this.pieceSizes.push(...append.map((piece) => piece.length));
            this.recording?.committed(videoCommit);
            this.klrPieces = klrPieces;
            this.hasCopy = true;
            this.savedSeq = seq;
            this.lastCheckpointMs = takenMs;
            this.changedMs = takenMs; // (what isn't saved came after)
            this.compactWanted = this.shouldCompact(layers);
            const slice = performance.now() - this.busyFrom;
            this.busyMs += slice;
            this.info.sliceMaxMs = Math.max(this.info.sliceMaxMs, slice);
            this.info.checkpoints++;
            this.info.lastMs = this.busyMs;
            this.info.maxMs = Math.max(this.info.maxMs, this.busyMs);
            this.info.savedBytes = this.pieceSizes.reduce((n, size) => n + size, 0);
            this.info.tailBytes = tailBytes.length;
            this.info.klrPieces = klrPieces.length;
        } catch (e) {
            this.failedSeq = seq;
            this.lastCheckpointMs = takenMs; // (tried again after the next change, like any save)
            console.error('Draft save failed', e);
        }
    }

    // when most saved bytes are tiles that aren't used anymore
    private shouldCompact(layers: THistoryEntryLayerComposed[]): boolean {
        const live = new Set<TTileRef>();
        for (const layer of layers) {
            for (const tile of layer.tiles) {
                if (!isLayerFill(tile)) {
                    live.add(this.refs.get(tile.id)!);
                }
            }
        }
        let liveBytes = 0;
        live.forEach((ref) => (liveBytes += ref[2]));
        // the recordings' pieces are all live
        this.klrPieces.forEach((i) => (liveBytes += this.pieceSizes[i] ?? 0));
        this.recording?.clips.forEach((clip) =>
            clip.pieces.forEach((i) => (liveBytes += this.pieceSizes[i] ?? 0)),
        );
        const savedBytes = this.pieceSizes.reduce((a, b) => a + b, 0);
        return (
            savedBytes > 2 * liveBytes + COMPACT_MIN_BYTES ||
            this.pieceSizes.length - this.klrPieces.length > COMPACT_PIECES ||
            // (joined by the fresh save: a few, however long the recording)
            this.klrPieces.length > COMPACT_PIECES
        );
    }

    // ----------------------------------- public -----------------------------------
    constructor(p: TEmbedDraftParams) {
        this.klApp = p.klApp;
        this.store = p.store;
        this.input = getEmbedInput();
        this.recording = p.recording;
        this.klr = p.klr;
        const composed = this.klApp.getKlHistory().getComposed();
        this.pictureKey = getPictureKey(composed);
        if (p.restored) {
            this.hasCopy = true;
            this.refs = p.restored.refs;
            this.pieceSizes = p.restored.pieceSizes;
            if (p.restored.klr && this.klr) {
                // the recorder continues what the draft holds: its sealed chunks are saved
                this.klrPieces = p.restored.klrPieces ?? [];
            }
            // an older format: start over in this one
            this.compactWanted =
                p.restored.format !== TILES_FORMAT || this.shouldCompact(getLayers(composed));
        }
        this.klApp.getKlHistory().addListener(() => this.onHistoryChange());
        this.store.onFlush(() => this.flush());
    }

    getInfo(): TDraftInfo {
        return { ...this.info };
    }

    // saves now if the picture changed since the last save
    async flush(): Promise<void> {
        clearTimeout(this.timeout);
        this.timeout = undefined;
        this.isUrgent = true;
        this.urgent.resolve();
        this.wake();
        try {
            // a stroke that just ended is in the history a moment later
            const endMs = performance.now() + 500;
            while (this.klApp.isDrawing() && performance.now() < endMs) {
                await new Promise((resolve) => setTimeout(resolve));
            }
            this.onHistoryChange(); // history listeners run in a timeout
            while (this.saving) {
                await this.saving;
            }
            if (this.changeSeq !== this.savedSeq) {
                await this.startSave();
            }
        } finally {
            this.isUrgent = false;
            this.urgent = createSignal();
            this.schedule();
        }
    }
}
