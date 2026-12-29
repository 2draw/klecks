const PEN_RECENT_MS = 3000; // a touch this soon after the pen was heard from is the hand holding it

/**
 * When the artist last gave input: pressed pointer moves, pointer down/up, wheel, keys. A
 * hovering pen or mouse doesn't count, nor does the hand that holds the pen: a touch beside a
 * pen in use, until it lifts. Shared by the draft (EmbedDraft) and the recording
 * (EmbedRecording), so both wait for the same quiet gap with one set of listeners.
 */
export class EmbedInput {
    lastInputMs: number = 0;
    private lastPenMs: number = -Infinity;
    private readonly pressed = new Map<number, { isTouch: boolean; isHand: boolean }>();

    private readonly onInput = (e: Event): void => {
        const now = performance.now();
        if (e.type === 'wheel' || e.type === 'keydown') {
            this.lastInputMs = now;
            return;
        }
        const { type, pointerId, pointerType, buttons } = e as PointerEvent;
        if (pointerType === 'pen') {
            // hovering too: every touch there is, is its hand
            this.lastPenMs = now;
            this.pressed.forEach((pointer) => (pointer.isHand = pointer.isTouch));
        }
        if (type === 'pointermove' && !buttons) {
            this.pressed.delete(pointerId); // (a release never heard of)
            return;
        }
        let pointer = type === 'pointerdown' ? undefined : this.pressed.get(pointerId);
        if (!pointer) {
            const isTouch = pointerType === 'touch';
            pointer = { isTouch, isHand: isTouch && now - this.lastPenMs <= PEN_RECENT_MS };
        }
        if (type === 'pointerup' || type === 'pointercancel') {
            this.pressed.delete(pointerId);
        } else {
            this.pressed.set(pointerId, pointer);
        }
        if (!pointer.isHand) {
            this.lastInputMs = now;
        }
    };

    constructor() {
        [
            'pointerdown',
            'pointermove',
            'pointerup',
            'pointercancel',
            'wheel',
            'keydown',
        ].forEach((type) => {
            window.addEventListener(type, this.onInput, { capture: true, passive: true });
        });
    }

    // only the hand is on the screen: a stroke under way is its (it landed before the pen)
    isHandOnly(): boolean {
        return this.pressed.size > 0 && [...this.pressed.values()].every((p) => p.isHand);
    }

    // ms until `quietMs` have passed without input (0 or less: quiet now)
    waitMs(quietMs: number): number {
        return this.lastInputMs + quietMs - performance.now();
    }
}

let shared: EmbedInput | undefined;
export function getEmbedInput(): EmbedInput {
    return (shared ??= new EmbedInput());
}
