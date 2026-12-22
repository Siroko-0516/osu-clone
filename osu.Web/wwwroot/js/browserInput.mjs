import { unlockAudio } from './browserAudio.mjs';

// Preserve input edges between animation frames, including taps shorter than one frame.
export function attachBrowserInput(canvas, useNativeTouch = () => true) {
    let active = true;
    const events = [];
    const keys = new Set();
    const buttons = new Set();
    const remove = [];
    // Framework TouchSource is a fixed pool. DOM pointer IDs may be arbitrarily large.
    const touches = new Map();
    function touch(event, action) {
        if (event.pointerType !== 'touch' || !useNativeTouch() || (action !== 'start' && !touches.has(event.pointerId))) return false;
        event.preventDefault();
        let point = touches.get(event.pointerId);
        if (action === 'start') {
            if (point || touches.size === 10) return true;
            let slot = 0;
            while (Array.from(touches.values()).some(t => t.slot === slot)) slot++;
            point = { slot };
            touches.set(event.pointerId, point);
            unlockAudio();
            canvas.focus({preventScroll:true});
            canvas.setPointerCapture?.(event.pointerId);
        }
        if (!point) return true;
        if (action !== 'cancel') {
            position(event);
            point.x = x;
            point.y = y;
        }
        const pressed = action === 'start' || action === 'move';
        events.push({kind:'touch',button:point.slot,pressed,x:point.x,y:point.y});
        if (!pressed) touches.delete(event.pointerId);
        return true;
    }
    let pointerId = null;
    let x = 0, y = 0;
    const listen = (target, type, fn) => {
        target.addEventListener(type, fn, { passive: false });
        remove.push(() => target.removeEventListener(type, fn));
    };
    const position = event => {
        const rect = canvas.getBoundingClientRect();
        x = (event.clientX - rect.left) * canvas.width / Math.max(1, rect.width);
        y = (event.clientY - rect.top) * canvas.height / Math.max(1, rect.height);
    };
    const move = () => {
        const next = { kind: 'move', x, y };
        if (events.at(-1)?.kind === 'move') events[events.length - 1] = next;
        else events.push(next);
    };
    const setKey = (code, pressed) => {
        if (!active || !code) return;
        unlockAudio();
        if (pressed ? !keys.has(code) : keys.has(code)) {
            if (pressed) keys.add(code); else keys.delete(code);
            events.push({ kind: 'key', code, pressed });
        }
    };
    const releaseButtons = () => {
        for (const button of buttons) events.push({ kind: 'button', button, pressed: false, x, y });
        buttons.clear();
        pointerId = null;
    };
    const reset = () => {
        events.push({ kind: 'reset' });
        touches.clear();
        keys.clear();
        buttons.clear();
        pointerId = null;
    };
    listen(canvas, 'pointermove', event => {
        if (!active || touch(event, 'move')) return;
        if (pointerId !== null && pointerId !== event.pointerId) return;
        position(event);
        move();
    });
    listen(canvas, 'pointerdown', event => {
        if (!active || touch(event, 'start')) return;
        unlockAudio();
        if (pointerId !== null && pointerId !== event.pointerId) return;
        event.preventDefault();
        position(event);
        pointerId = event.pointerId;
        canvas.focus();
        canvas.setPointerCapture?.(pointerId);
        if (!buttons.has(event.button)) {
            buttons.add(event.button);
            events.push({ kind: 'button', button: event.button, pressed: true, x, y });
        }
    });
    listen(window, 'pointerup', event => {
        if (!active || touch(event, 'end')) return;
        if (pointerId !== event.pointerId) return;
        position(event);
        if (buttons.delete(event.button)) events.push({ kind: 'button', button: event.button, pressed: false, x, y });
        if (!buttons.size) pointerId = null;
    });
    const cancel = event => {
        if (touches.has(event.pointerId)) touch(event, 'cancel');
        else if (event.pointerId === pointerId) releaseButtons();
    };
    listen(canvas, 'lostpointercapture', cancel);
    listen(window, 'pointercancel', cancel);
    listen(canvas, 'contextmenu', event => event.preventDefault());
    const isTextEntry = target => typeof target?.matches === 'function'
        && (target.matches('input, textarea, select') || target.isContentEditable);
    listen(window, 'keydown', event => {
        if (!active || isTextEntry(event.target)) return;
        if (!event.code || event.isComposing || event.code === 'Tab' || event.code === 'Escape') return;
        if (event.metaKey || (event.ctrlKey && !event.code.startsWith('Control'))) return;
        event.preventDefault();
        if (event.repeat) return;
        setKey(event.code, true);
    });
    listen(window, 'keyup', event => setKey(event.code, false));
    listen(canvas, 'wheel', event => {
        if (!active) return;
        event.preventDefault();
        const scale = event.deltaMode === 1 ? 1 : event.deltaMode === 2 ? 10 : 1 / 100;
        events.push({ kind: 'wheel', x: -event.deltaX * scale, y: -event.deltaY * scale });
    });
    listen(canvas, 'blur', reset);
    listen(window, 'blur', reset);
    listen(document, 'visibilitychange', () => { if (document.hidden) reset(); });
    return {
        setActive(value) { active = !!value; reset(); },
        drain: () => events.splice(0),
        hasHeldKeys: () => keys.size > 0,
        heldKeys: () => [...keys],
        setKey,
        reset,
        dispose() { for (const fn of remove) fn(); events.length = 0; touches.clear(); keys.clear(); buttons.clear(); }
    };
}

