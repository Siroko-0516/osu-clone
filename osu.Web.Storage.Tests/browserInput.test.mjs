import assert from 'node:assert/strict';
import test from 'node:test';
import { attachBrowserInput } from '../osu.Web/wwwroot/js/browserInput.mjs';
import { disposeAudio } from '../osu.Web/wwwroot/js/browserAudio.mjs';

test('input bridge preserves short taps, focus release, and scaled pointer coordinates', () => {
    globalThis.window = new EventTarget();
    globalThis.document = new EventTarget();
    let audioUnlocks = 0;
    globalThis.AudioContext = class { async resume() {audioUnlocks++;} async close() {} };
    const canvas = new EventTarget();
    canvas.width = 1280;
    canvas.height = 960;
    canvas.focus = () => {};
    canvas.getBoundingClientRect = () => ({left:10,top:20,width:640,height:480});
    const bridge = attachBrowserInput(canvas);
    const emit = (target, name, props) => target.dispatchEvent(Object.assign(new Event(name, {cancelable:true}), props));
    try {
        emit(window, 'keydown', {code:'KeyZ'});
        assert.equal(audioUnlocks, 1, 'the first user gesture unlocks audio before frame processing');
        assert.equal(bridge.hasHeldKeys(), true);
        assert.deepEqual(bridge.heldKeys(), ['KeyZ']);
        emit(window, 'keydown', {code:'KeyZ',repeat:true});
        emit(window, 'keyup', {code:'KeyZ'});
        assert.equal(bridge.hasHeldKeys(), false);
        assert.deepEqual(bridge.drain(), [
            {kind:'key',code:'KeyZ',pressed:true},
            {kind:'key',code:'KeyZ',pressed:false}
        ]);
        emit(window, 'keydown', {code:'KeyX'});
        emit(window, 'keyup', {code:'KeyX'});
        assert.deepEqual(bridge.drain(), [
            {kind:'key',code:'KeyX',pressed:true},
            {kind:'key',code:'KeyX',pressed:false}
        ], 'gameplay keys remain active after focus leaves the canvas');
        emit(canvas, 'pointermove', {clientX:20,clientY:30,pointerId:1});
        emit(canvas, 'pointermove', {clientX:110,clientY:120,pointerId:1});
        emit(canvas, 'pointerdown', {clientX:110,clientY:120,pointerId:1,button:0});
        emit(window, 'pointerup', {clientX:130,clientY:140,pointerId:1,button:0});
        assert.deepEqual(bridge.drain(), [
            {kind:'move',x:200,y:200},
            {kind:'button',button:0,pressed:true,x:200,y:200},
            {kind:'button',button:0,pressed:false,x:240,y:240}
        ]);
        emit(window, 'keydown', {code:'KeyD'});
        emit(window, 'keydown', {code:'KeyF'});
        emit(window, 'blur', {});
        const reset = bridge.drain();
        assert.equal(reset.length, 3);
        assert.equal(reset[2].kind, 'reset');
        emit(window, 'keydown', {code:'KeyD'});
        assert.equal(bridge.drain()[0].pressed, true, 'held keys are released on blur');
        emit(canvas, 'pointerdown', {clientX:10,clientY:20,pointerId:1,button:0});
        emit(window, 'pointercancel', {pointerId:1});
        assert.deepEqual(bridge.drain().map(x => x.pressed), [true,false]);
        bridge.setActive(false);
        bridge.drain();
        const menuKey = new Event('keydown', {cancelable:true});
        Object.assign(menuKey, {code:'KeyZ'});
        window.dispatchEvent(menuKey);
        assert.equal(menuKey.defaultPrevented, false, 'menu keys must stay available to controls');
        assert.deepEqual(bridge.drain(), []);
        bridge.setActive(true);
        bridge.drain();
        const tab = new Event('keydown', {cancelable:true});
        Object.assign(tab, {code:'Tab'});
        window.dispatchEvent(tab);
        assert.equal(tab.defaultPrevented, false, 'Tab remains available during gameplay');
        assert.deepEqual(bridge.drain(), []);
        bridge.dispose();
        emit(window, 'keydown', {code:'KeyX'});
        assert.deepEqual(bridge.drain(), []);
    } finally {
        bridge.dispose();
        disposeAudio();
        delete globalThis.AudioContext;
        delete globalThis.window;
        delete globalThis.document;
    }
});

test('standard passes independent touch sources through holds, short taps, capture loss and blur', () => {
    globalThis.window = new EventTarget();
    globalThis.document = new EventTarget();
    globalThis.AudioContext = class { async resume() {} async close() {} };
    const canvas = new EventTarget();
    canvas.width=800; canvas.height=600; canvas.focus=()=>{};
    canvas.getBoundingClientRect=()=>({left:20,top:30,width:400,height:300});
    const bridge=attachBrowserInput(canvas);
    const emit=(target,name,pointerId,clientX=31)=>target.dispatchEvent(Object.assign(
        new Event(name,{cancelable:true}),{pointerId,pointerType:'touch',clientX,clientY:40,button:0}));
    try {
        emit(canvas,'pointerdown',500);
        emit(canvas,'pointerdown',77,90);
        emit(canvas,'pointermove',500,61);
        emit(window,'pointerup',77,95);
        emit(canvas,'lostpointercapture',77);
        emit(canvas,'pointerdown',73,190);
        emit(window,'pointercancel',500);
        emit(window,'blur',0);
        emit(window,'pointerup',73);
        assert.deepEqual(bridge.drain().map(e=>[e.kind,e.button,e.pressed,e.x]),[
            ['touch',0,true,22],['touch',1,true,140],['touch',0,true,82],
            ['touch',1,false,150],['touch',1,true,340],['touch',0,false,82],
            ['reset',undefined,undefined,undefined]
        ]);
    } finally {bridge.dispose();disposeAudio();}
});
