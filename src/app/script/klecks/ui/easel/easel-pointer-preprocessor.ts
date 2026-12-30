import { NFingerTapper } from '../../../bb/input/event-chain/n-finger-tapper';
import { DoubleTapper, TDoubleTapperEvent } from '../../../bb/input/event-chain/double-tapper';
import { PinchZoomer, TPinchZoomerEvent } from '../../../bb/input/event-chain/pinch-zoomer';
import { BB } from '../../../bb/bb';
import { OnePointerLimiter } from '../../../bb/input/event-chain/one-pointer-limiter';
import { EventChain } from '../../../bb/input/event-chain/event-chain';
import { TChainElement } from '../../../bb/input/event-chain/event-chain.types';
import { TPointerEvent, TPointerType } from '../../../bb/input/event.types';

const MAX_TOUCHES = 3; // 3 fingers needed for redo gesture
// what a touch drew is the hand's, if it began this shortly before the pen landed (as in 2draw's Pocket)
const HAND_STROKE_MS = 1000;

export type TEaselPointerPreprocessor = {
    onChainOut: (e: TPointerEvent) => void;
    onDoubleTap: (e: TDoubleTapperEvent) => void;
    onUndo?: () => void;
    onRedo?: () => void;
    onPinch: (e: TPinchZoomerEvent) => void;
    // both or none: takes back what the hand drew just before the pen landed
    getChangeCount?: () => number;
    onTakeBack?: () => void;
};

/**
 * lets pointer events go through an event chain,
 * which checks for double tapping and other gestures,
 * then filters to a single pointer.
 *
 * The pen comes first. When it lands, the touches on the screen are the hand that holds it: they
 * are let go (a pinch or stroke of theirs ends there) and not heard from again until they lift.
 * So are touches that land while the pen is down.
 *
 * A lift may never be heard of, when the window goes away (onAway). The touches there are, are let
 * go then. The pen may still be drawing: it is let go once a touch lands before it is heard again,
 * or a pen does.
 */
export class EaselPointerPreprocessor {
    private readonly pointerEventChain: EventChain;
    private readonly twoFingerTap: NFingerTapper | undefined;
    private readonly threeFingerTap: NFingerTapper | undefined;
    private readonly mainDoubleTapper: DoubleTapper;
    private readonly middleDoubleTapper: DoubleTapper;
    private readonly pinchZoomer: PinchZoomer;
    private readonly onePointerLimiter: OnePointerLimiter;
    private readonly onChainOut: (e: TPointerEvent) => void;
    private readonly getChangeCount: (() => number) | undefined;
    private readonly onTakeBack: (() => void) | undefined;
    private pen: TPointerEvent | undefined; // the pen that is down: its last event
    private isPenInDoubt: boolean = false; // the window went away since: its lift may never be heard of
    // let go for a touch: not heard until it lifts, hovers, or lands again
    private ignoredPenId: number | undefined;
    private readonly touches = new Set<number>(); // down, and heard
    private readonly ignoredTouches = new Set<number>(); // down, not heard until they lift
    // the touch the tool has now
    private toolTouch: { event: TPointerEvent; downMs: number; changeCount: number } | undefined;

    private letGoOfPen(): void {
        const event = this.pen;
        this.pen = undefined;
        this.isPenInDoubt = false;
        if (event) {
            this.pointerEventChain.chainIn({
                ...event,
                type: 'pointerup',
                button: undefined,
                pressure: undefined,
                coalescedArr: undefined,
                dX: 0,
                dY: 0,
            });
        }
    }

    private letGoOfTouches(doTakeBack: boolean): void {
        this.touches.forEach((id) => this.ignoredTouches.add(id));
        this.touches.clear();
        // (they come before the tool's: no tap, no queued event may follow)
        this.twoFingerTap?.drop();
        this.threeFingerTap?.drop();
        this.mainDoubleTapper.drop();
        this.middleDoubleTapper.drop();
        this.pinchZoomer.drop();
        this.onePointerLimiter.drop();

        const touch = this.toolTouch;
        if (!touch) {
            return;
        }
        this.toolTouch = undefined;
        this.onChainOut({
            ...touch.event,
            type: 'pointerup',
            button: undefined,
            pressure: undefined,
            coalescedArr: undefined,
            dX: 0,
            dY: 0,
        });
        if (
            doTakeBack &&
            performance.now() - touch.downMs < HAND_STROKE_MS &&
            this.getChangeCount?.() !== touch.changeCount
        ) {
            this.onTakeBack?.();
        }
    }

    // false: not to be heard
    private filter(e: TPointerEvent): boolean {
        if (e.pointerType === 'pen') {
            if (this.ignoredPenId === e.pointerId) {
                if (e.type === 'pointermove' && e.button) {
                    return false; // (it was there after all: its stroke has ended)
                }
                this.ignoredPenId = undefined;
                if (e.type === 'pointerup') {
                    return false;
                }
            }
            if (e.type === 'pointerdown') {
                this.letGoOfPen(); // (its lift was never heard of)
                if (this.touches.size > 0) {
                    this.letGoOfTouches(true);
                }
            }
            this.pen = e.type === 'pointerup' || !e.button ? undefined : e;
            this.isPenInDoubt = false;
            return true;
        }
        if (e.pointerType !== 'touch') {
            return true;
        }
        if (e.type === 'pointerdown') {
            this.ignoredTouches.delete(e.pointerId); // (a release never heard of)
            if (this.isPenInDoubt) {
                this.ignoredPenId = this.pen?.pointerId;
                this.letGoOfPen();
            }
            if (this.pen || this.touches.size >= MAX_TOUCHES) {
                this.ignoredTouches.add(e.pointerId);
                return false;
            }
            this.touches.add(e.pointerId);
            return true;
        }
        if (e.type === 'pointerup') {
            this.touches.delete(e.pointerId);
            return !this.ignoredTouches.delete(e.pointerId);
        }
        return !this.ignoredTouches.has(e.pointerId);
    }

    // ----------------------------------- public -----------------------------------
    constructor(p: TEaselPointerPreprocessor) {
        const nFingerSubChain: TChainElement[] = [];
        if (p.onUndo) {
            this.twoFingerTap = new BB.NFingerTapper({
                fingers: 2,
                onTap: p.onUndo,
            });
            nFingerSubChain.push(this.twoFingerTap as TChainElement);
        }
        if (p.onRedo) {
            this.threeFingerTap = new BB.NFingerTapper({
                fingers: 3,
                onTap: p.onRedo,
            });
            nFingerSubChain.push(this.threeFingerTap as TChainElement);
        }
        this.mainDoubleTapper = new BB.DoubleTapper({ onDoubleTap: p.onDoubleTap });
        this.mainDoubleTapper.setAllowedPointerTypeArr(['touch']);
        this.middleDoubleTapper = new BB.DoubleTapper({ onDoubleTap: p.onDoubleTap });
        this.middleDoubleTapper.setAllowedButtonArr(['middle']);
        this.pinchZoomer = new BB.PinchZoomer({
            onPinch: p.onPinch,
        });

        this.onePointerLimiter = new BB.OnePointerLimiter();
        this.onChainOut = p.onChainOut;
        this.getChangeCount = p.getChangeCount;
        this.onTakeBack = p.onTakeBack;

        this.pointerEventChain = new EventChain({
            chainArr: [
                ...nFingerSubChain,
                this.mainDoubleTapper as TChainElement,
                this.middleDoubleTapper as TChainElement,
                this.pinchZoomer as TChainElement,
                this.onePointerLimiter as TChainElement,
            ],
        });
        this.pointerEventChain.setChainOut((e) => {
            if (e.pointerType === 'touch') {
                if (e.type === 'pointerdown') {
                    this.toolTouch = {
                        event: e,
                        downMs: performance.now(),
                        changeCount: this.getChangeCount?.() ?? 0,
                    };
                } else if (e.type === 'pointerup') {
                    this.toolTouch = undefined;
                } else if (this.toolTouch) {
                    this.toolTouch.event = e;
                }
            }
            p.onChainOut(e);
        });
    }

    chainIn(e: TPointerEvent): void {
        if (this.filter(e)) {
            this.pointerEventChain.chainIn(e);
        }
    }

    /** The window lost the focus, or is hidden: what lifts now may never be heard of. */
    onAway(): void {
        this.isPenInDoubt = !!this.pen;
        if (this.touches.size > 0) {
            this.letGoOfTouches(false);
        }
    }

    setDoubleTapPointerTypes(p: TPointerType[]): void {
        this.mainDoubleTapper.setAllowedPointerTypeArr(p);
    }

    destroy() {
        // todo
    }
}
