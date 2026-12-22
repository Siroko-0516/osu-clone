import { createFrameworkDraw } from './browserDraw.mjs';
import { attachBrowserInput } from './browserInput.mjs';

let inputBridge;
let animationFrame;
let canvas;
let gl;
let dotnet;
let program;
let frameworkProgram;
let frameworkDraw;
let frameworkBuffer;
let frameworkBufferCapacity = 0;
let diagnosticBuffer;
let hostGeneration = 0;
let fallbackTexture;
let frame = 0;
let pumpPending = false;
let gpuFence = null;
let gpuSkippedFrames = 0;
let pointer = { x: 0, y: 0, down: false };
let activePointerId = null;
const keys = new Set();
let ruleset = "osu";
let frameworkFrame;
let frameworkFrameLength = 0;
let frameworkFramePrepared = false;
let needsPresent = true;
let emptyPending = false;
let frameworkVertices = new Float32Array(0);
const frameworkDrawStarts = [];
const frameworkDrawCounts = [];
const frameworkDrawTextures = [];
const quadTriangleOrder = [0, 1, 2, 2, 3, 0];
let frameworkDrawCount = 0;
let frameworkPosition;
let frameworkColour;
let frameworkTexCoord;
let frameworkViewport;
let frameworkSampler;
const frameworkTextures = new Map();
const listeners = [];
let lastPointerReport = 0;
let lastKeyboardState = "";
let canvasScale = 1;
let resizeCanvas;
let gameplayActive = true;
let pumpStarted = 0;
let drawFailures = 0;
let hostFailureReported = false;

const rulesetKeys = {
    osu: new Set(["KeyZ", "KeyX"]),
    mania: new Set(["KeyD", "KeyF", "KeyJ", "KeyK"]),
    taiko: new Set(["KeyD", "KeyF", "KeyJ", "KeyK"]),
    catch: new Set(["KeyZ", "KeyX", "ArrowLeft", "ArrowRight", "ShiftLeft", "ShiftRight"])
};

export function isPointerDrag(mode, pointerDown, keyboardDown) {
    // In osu!standard a keyboard hit button and pointer movement are one combined
    // aim/hold gesture. Other rulesets use lane/drum/movement keys independently.
    return pointerDown || (mode === "osu" && keyboardDown);
}

function reportKeyboardState(action) {
    const active = [...keys].sort().join(" + ") || "none";
    const state = `${action} · held: ${active}`;

    if (state === lastKeyboardState || !dotnet)
        return;

    lastKeyboardState = state;
    dotnet.invokeMethodAsync("ReportInput", state, pointer.x, pointer.y);
}

function releaseAllKeys(action = "keyboard reset") {
    if (keys.size === 0)
        return;

    keys.clear();
    reportKeyboardState(action);
}

const vertexSource = `#version 300 es
in vec2 a_position;
void main() { gl_Position = vec4(a_position, 0.0, 1.0); }`;

const fragmentSource = `#version 300 es
precision highp float;
uniform vec2 u_resolution;
uniform vec2 u_pointer;
uniform float u_time;
uniform float u_down;
uniform float u_keys;
out vec4 colour;

void main() {
    vec2 uv = gl_FragCoord.xy / u_resolution;
    vec2 centred = uv - .5;
    centred.x *= u_resolution.x / u_resolution.y;
    float glow = exp(-length(centred) * (3.2 + sin(u_time) * .25));
    vec3 background = mix(vec3(.025, .018, .035), vec3(.22, .075, .17), glow);

    vec2 grid = abs(fract(gl_FragCoord.xy / 40.0) - .5) / fwidth(gl_FragCoord.xy / 40.0);
    float line = 1.0 - min(min(grid.x, grid.y), 1.0);
    background += vec3(line * .035);

    vec2 cursor = vec2(u_pointer.x, u_resolution.y - u_pointer.y);
    float distanceToCursor = distance(gl_FragCoord.xy, cursor);
    float radius = mix(18.0, 26.0, u_down);
    float disc = 1.0 - smoothstep(radius - 1.5, radius + 1.5, distanceToCursor);
    float rim = smoothstep(radius - 7.0, radius - 4.0, distanceToCursor) * disc;
    vec3 cursorColour = mix(vec3(.94, .28, .59), vec3(1.0), u_down);
    cursorColour = mix(cursorColour, vec3(.45, .75, 1.0), min(u_keys, 1.0) * .35);
    colour = vec4(mix(background, mix(cursorColour, vec3(1.0), rim), disc), 1.0);
}`;

const frameworkVertexSource = `#version 300 es
in vec2 a_position;
in vec4 a_colour;
in vec2 a_tex_coord;
uniform vec2 u_viewport;
out vec4 v_colour;
out vec2 v_tex_coord;
void main() {
    vec2 clip = (a_position / u_viewport) * 2.0 - 1.0;
    gl_Position = vec4(clip.x, -clip.y, 0.0, 1.0);
    v_colour = a_colour;
    v_tex_coord = a_tex_coord;
}`;

const frameworkFragmentSource = `#version 300 es
precision highp float;
in vec4 v_colour;
in vec2 v_tex_coord;
uniform sampler2D u_texture;
out vec4 colour;
void main() { colour = texture(u_texture, v_tex_coord) * v_colour; }`;

function listen(target, event, handler, options) {
    target.addEventListener(event, handler, options);
    listeners.push(() => target.removeEventListener(event, handler, options));
}

function shader(type, source) {
    const result = gl.createShader(type);
    gl.shaderSource(result, source);
    gl.compileShader(result);
    if (!gl.getShaderParameter(result, gl.COMPILE_STATUS)) {
        const message = gl.getShaderInfoLog(result);
        gl.deleteShader(result);
        throw new Error(message);
    }
    return result;
}

function linkProgram(vertex, fragment) {
    const result = gl.createProgram();
    const shaders = [];
    try {
        shaders.push(shader(gl.VERTEX_SHADER, vertex));
        shaders.push(shader(gl.FRAGMENT_SHADER, fragment));
        for (const compiled of shaders) gl.attachShader(result, compiled);
        gl.linkProgram(result);
        if (!gl.getProgramParameter(result, gl.LINK_STATUS))
            throw new Error(gl.getProgramInfoLog(result));
        return result;
    } catch (error) {
        gl.deleteProgram(result);
        throw error;
    } finally {
        for (const compiled of shaders) gl.deleteShader(compiled);
    }
}

// Grow geometrically and release peak allocations after a substantially smaller scene.
function capacityFor(required, current, minimum) {
    if (required <= current && (current <= minimum || required > current / 4)) return current;
    return Math.max(minimum, 2 ** Math.ceil(Math.log2(Math.max(1, required))));
}

function prepareFrameworkFrame(state) {
    const liveFloatCount = frameworkFrameLength - 8;
    const quadCount = Math.floor(liveFloatCount / 36);
    const frameEnd = 8 + quadCount * 36;
    const required = quadCount * 48;
    const capacity = capacityFor(required, frameworkVertices.length, 4096);
    if (frameworkVertices.length !== capacity)
        frameworkVertices = new Float32Array(capacity);

    let target = 0;
    frameworkDrawCount = 0;
    let previousTexture = -1;
    for (let offset = 8; offset + 35 < frameEnd; offset += 36) {
        const texture = state[offset + 8];
        if (texture !== previousTexture) {
            frameworkDrawStarts[frameworkDrawCount] = target / 8;
            frameworkDrawCounts[frameworkDrawCount] = 0;
            frameworkDrawTextures[frameworkDrawCount] = texture;
            frameworkDrawCount++;
            previousTexture = texture;
        }
        for (const vertex of quadTriangleOrder) {
            const source = offset + vertex * 9;
            for (let component = 0; component < 8; component++)
                frameworkVertices[target++] = state[source + component];
        }
        frameworkDrawCounts[frameworkDrawCount - 1] += 6;
    }

    frameworkDrawStarts.length = frameworkDrawCount;
    frameworkDrawCounts.length = frameworkDrawCount;
    frameworkDrawTextures.length = frameworkDrawCount;
    gl.bindBuffer(gl.ARRAY_BUFFER, frameworkBuffer);
    const byteLength = target * Float32Array.BYTES_PER_ELEMENT;
    const bufferCapacity = capacityFor(byteLength, frameworkBufferCapacity, 16384);
    if (frameworkBufferCapacity !== bufferCapacity) {
        frameworkBufferCapacity = bufferCapacity;
        gl.bufferData(gl.ARRAY_BUFFER, frameworkBufferCapacity, gl.DYNAMIC_DRAW);
    }
    if (target > 0)
        gl.bufferSubData(gl.ARRAY_BUFFER, 0, frameworkVertices, 0, target);
    frameworkFramePrepared = true;
}

function drawFrameworkFrame(state) {
    if (state[5] === 1) {
        frameworkDraw ??= createFrameworkDraw(gl, frameworkTextures, fallbackTexture);
        frameworkDraw.render(state, frameworkFrameLength, state[6] || canvas.width, state[7] || canvas.height, !frameworkFramePrepared);
        frameworkFramePrepared = true;
        return;
    }
    const viewportWidth = state[6] > 0 ? state[6] : canvas.width;
    const viewportHeight = state[7] > 0 ? state[7] : canvas.height;
    if (!frameworkFramePrepared) prepareFrameworkFrame(state);

    gl.enable(gl.BLEND);
    gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.useProgram(frameworkProgram);
    gl.bindBuffer(gl.ARRAY_BUFFER, frameworkBuffer);
    gl.enableVertexAttribArray(frameworkPosition);
    gl.enableVertexAttribArray(frameworkColour);
    gl.enableVertexAttribArray(frameworkTexCoord);
    gl.vertexAttribPointer(frameworkPosition, 2, gl.FLOAT, false, 32, 0);
    gl.vertexAttribPointer(frameworkColour, 4, gl.FLOAT, false, 32, 8);
    gl.vertexAttribPointer(frameworkTexCoord, 2, gl.FLOAT, false, 32, 24);
    gl.uniform2f(frameworkViewport, viewportWidth, viewportHeight);

    for (let index = 0; index < frameworkDrawCount; index++) {
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, frameworkTextures.get(frameworkDrawTextures[index]) ?? fallbackTexture);
        gl.uniform1i(frameworkSampler, 0);
        gl.drawArrays(gl.TRIANGLES, frameworkDrawStarts[index], frameworkDrawCounts[index]);
    }
}

export async function startBrowserHost(target, dotnetReference) {
    stopBrowserHost();
    const generation = hostGeneration;
    canvas = target;
    dotnet = dotnetReference;
    gl = canvas.getContext("webgl2", { alpha: false, antialias: false, powerPreference: "high-performance", desynchronized: false });

    if (!gl) {
        await dotnet.invokeMethodAsync("ReportRenderer", "WebGL2 unavailable");
        return false;
    }

    program = linkProgram(vertexSource, fragmentSource);
    frameworkProgram = linkProgram(frameworkVertexSource, frameworkFragmentSource);
    frameworkBuffer = gl.createBuffer();
    frameworkPosition = gl.getAttribLocation(frameworkProgram, "a_position");
    frameworkColour = gl.getAttribLocation(frameworkProgram, "a_colour");
    frameworkTexCoord = gl.getAttribLocation(frameworkProgram, "a_tex_coord");
    frameworkViewport = gl.getUniformLocation(frameworkProgram, "u_viewport");
    frameworkSampler = gl.getUniformLocation(frameworkProgram, "u_texture");
    fallbackTexture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, fallbackTexture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([255, 255, 255, 255]));
    const buffer = diagnosticBuffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1,-1, 3,-1, -1,3]), gl.STATIC_DRAW);
    const positionLocation = gl.getAttribLocation(program, "a_position");
    gl.enableVertexAttribArray(positionLocation);
    gl.vertexAttribPointer(positionLocation, 2, gl.FLOAT, false, 0, 0);
    gl.useProgram(program);

    const uniforms = {
        resolution: gl.getUniformLocation(program, "u_resolution"),
        pointer: gl.getUniformLocation(program, "u_pointer"),
        time: gl.getUniformLocation(program, "u_time"),
        down: gl.getUniformLocation(program, "u_down"),
        keys: gl.getUniformLocation(program, "u_keys")
    };

    const resize = resizeCanvas = () => {
        const rect = canvas.getBoundingClientRect();
        const cssPixels = Math.max(1, rect.width * rect.height);
        const coarsePointer = globalThis.matchMedia?.("(pointer: coarse)")?.matches ?? false;
        const memory = globalThis.navigator?.deviceMemory || 4;
        const pixelBudget = coarsePointer ? (memory <= 4 ? 700000 : 1000000) : 1600000;
        const densityLimit = coarsePointer ? 1.25 : 1.5;
        canvasScale = Math.max(0.65, Math.min(
            window.devicePixelRatio || 1,
            densityLimit,
            Math.sqrt(pixelBudget / cssPixels)));
        // Assigning even the same dimensions discards the drawing buffer.
        const width = Math.max(1, Math.round(rect.width * canvasScale));
        const height = Math.max(1, Math.round(rect.height * canvasScale));
        if (canvas.width === width && canvas.height === height) return;
        if (canvas.width !== width) canvas.width = width;
        if (canvas.height !== height) canvas.height = height;
        needsPresent = true;
        gl.viewport(0, 0, canvas.width, canvas.height);
    };

    const position = event => {
        const rect = canvas.getBoundingClientRect();
        const scaleX = canvas.width / Math.max(1, rect.width);
        const scaleY = canvas.height / Math.max(1, rect.height);
        pointer.x = Math.max(0, Math.min(canvas.width, (event.clientX - rect.left) * scaleX));
        pointer.y = Math.max(0, Math.min(canvas.height, (event.clientY - rect.top) * scaleY));
    };

    listen(canvas, "pointermove", event => {
        event.preventDefault();
        position(event);

        // Keep the diagnostic text responsive without flooding the .NET bridge.
        const now = performance.now();
        if (now - lastPointerReport >= 50) {
            lastPointerReport = now;
            const dragging = isPointerDrag(ruleset, pointer.down, inputBridge?.hasHeldKeys() ?? false);
            dotnet.invokeMethodAsync("ReportInput", dragging ? "pointer drag" : "pointer move", pointer.x, pointer.y);
        }
    }, { passive: false });
    listen(canvas, "pointerdown", event => {
        if (activePointerId !== null && activePointerId !== event.pointerId)
            return;

        event.preventDefault();
        position(event);
        activePointerId = event.pointerId;
        pointer.down = true;
        canvas.setPointerCapture?.(event.pointerId);
        canvas.focus();
        dotnet.invokeMethodAsync("ReportInput", "pointer down", pointer.x, pointer.y);
    }, { passive: false });
    listen(window, "pointerup", event => {
        if (event.pointerId !== activePointerId)
            return;

        position(event);
        pointer.down = false;
        activePointerId = null;
        dotnet.invokeMethodAsync("ReportInput", "pointer up", pointer.x, pointer.y);
    });
    listen(window, "pointercancel", event => {
        if (event.pointerId !== activePointerId)
            return;

        pointer.down = false;
        activePointerId = null;
        dotnet.invokeMethodAsync("ReportInput", "pointer cancel", pointer.x, pointer.y);
    });
    // Track physical key state ourselves. Browser key-repeat has a platform-defined delay
    // and is unsuitable for rhythm input; a Set also preserves simultaneous key presses.
    listen(window, "keydown", event => {
        const target = event.target;
        if (typeof target?.matches === "function"
            && (target.matches("input, textarea, select") || target.isContentEditable)) return;
        if (!gameplayActive || !rulesetKeys[ruleset]?.has(event.code)) return;
        event.preventDefault();
        if (event.repeat || keys.has(event.code)) return;
        keys.add(event.code);
        reportKeyboardState(`${event.code} down`);
    }, { capture: true });
    listen(window, "keyup", event => {
        if (!keys.delete(event.code)) return;
        event.preventDefault();
        reportKeyboardState(`${event.code} up`);
    }, { capture: true });
    // Original GlobalAction bindings. Confirm only a continuous hold during this attempt.
    let timer, retryButton;
    const cancelRetry = () => {
        clearTimeout(timer);
        retryButton?.classList.remove('holding');
        retryButton = undefined;
    };
    listeners.push(cancelRetry);
    listen(window, 'blur', cancelRetry);
    listen(window, 'keyup', event => {
        if (['Backquote','KeyR','ControlLeft','ControlRight'].includes(event.code)) cancelRetry();
    }, {capture:true});
    listen(window, 'keydown', event => {
        const find = selector => document.querySelector?.(selector);
        if (event.target?.matches?.('input,textarea,select,[contenteditable=true]')) return;
        if (find('.mods-sheet')) {
            if (['F1','Escape','Enter'].includes(event.code)) {
                event.preventDefault();
                event.stopImmediatePropagation();
                if (!event.repeat) find('.mods-done')?.click();
            }
            return;
        }
        if (event.code === 'F1' && find('.mods-toggle')) {
            event.preventDefault();
            if (!event.repeat) find('.mods-toggle').click();
            return;
        }
        if (event.code === 'Space' && find('.skip-intro') && !rulesetKeys[ruleset]?.has(event.code)) {
            event.preventDefault();
            event.stopImmediatePropagation();
            if (!event.repeat) find('.skip-intro').click();
            return;
        }
        if (!(event.code === 'Backquote' || (event.ctrlKey && event.code === 'KeyR'))) return;
        const button = find('.retry-hold');
        if (!button || event.shiftKey || event.altKey || event.metaKey) return;
        if (event.code === 'Backquote' && rulesetKeys[ruleset]?.has('Backquote')) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        if (event.repeat || retryButton) return;
        retryButton = button;
        retryButton.classList.add('holding');
        timer = setTimeout(() => {
            cancelRetry();
            if (button.isConnected && !document.hidden) button.click();
        }, 500);
    }, {capture:true});
    const pause = toggle => {
        if (dotnet) void dotnet.invokeMethodAsync("PauseFromBrowser", toggle).catch(() => {});
    };
    listen(window, "keydown", event => {
        if (event.code !== "Escape" || event.repeat || event.target?.matches?.("input, textarea, select")) return;
        pause(true);
    });
    listen(window, "blur", () => { releaseAllKeys(); pause(false); });
    listen(document, "visibilitychange", () => {
        if (document.hidden) { releaseAllKeys(); pause(false); }
    });
    listen(window, "resize", resize);
    // The touch row appears after the session starts, changing the canvas
    // bounds without a window resize on tablets.
    if (typeof ResizeObserver !== "undefined") {
        const observer = new ResizeObserver(() => {
            if (canvas && canvas.clientWidth && canvas.clientHeight) resize();
        });
        observer.observe(canvas);
        listeners.push(() => observer.disconnect());
    }
    listen(canvas, "webglcontextlost", event => {
        event.preventDefault();
        reportHostFailure("The graphics context was lost. Reload the player to restore rendering.");
    });

    resize();
    inputBridge = attachBrowserInput(canvas, () => ruleset === 'osu');
    pointer.x = canvas.width / 2;
    pointer.y = canvas.height / 2;
    await dotnet.invokeMethodAsync("ReportRenderer", `WebGL2 · ${gl.getParameter(gl.RENDERER)}`);

    if (generation !== hostGeneration) return false;
    const render = time => {
        if (generation !== hostGeneration) return;
        // Reserve the next turn before invoking either renderer or managed code.
        // A thrown WebGL error must never permanently kill requestAnimationFrame.
        animationFrame = requestAnimationFrame(render);
        try {
        // Never queue another scene while the GPU is still consuming the last
        // one. Poll without blocking so input and managed updates keep running.
        // Replaying stale geometry on every rAF can otherwise fill the driver
        // queue while a slow GPU is still rendering the previous frame.
        let canDraw = true;
        if (gpuFence) {
            const status = gl.clientWaitSync(gpuFence, 0, 0);
            if (status === gl.TIMEOUT_EXPIRED) {
                canDraw = false;
                gpuSkippedFrames++;
            } else {
                gl.deleteSync(gpuFence);
                gpuFence = null;
                if (status === gl.WAIT_FAILED) throw new Error('GPU frame synchronization failed');
            }
        }
        // Keep the composited image when the managed side has not sent
        // another packet. Input and the simulation below still tick every rAF.
        if (canDraw && (needsPresent || frameworkFrameLength < 8)) {
        // The first framework frames may contain only the clear colour and viewport
        // while the scene graph is still loading. Keep the diagnostic surface visible
        // until drawable geometry is actually available instead of showing a black box.
        if (frameworkFrameLength >= 8) {
            const [r, g, b, a] = frameworkFrame;
            gl.clearColor(r, g, b, a);
            gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT | gl.STENCIL_BUFFER_BIT);
            drawFrameworkFrame(frameworkFrame);
            drawNumbers(frameworkFrame[6] || canvas.width, frameworkFrame[7] || canvas.height);
        } else {
            gl.useProgram(program);
            gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
            gl.enableVertexAttribArray(positionLocation);
            gl.vertexAttribPointer(positionLocation, 2, gl.FLOAT, false, 0, 0);
            gl.uniform2f(uniforms.resolution, canvas.width, canvas.height);
            gl.uniform2f(uniforms.pointer, pointer.x, pointer.y);
            gl.uniform1f(uniforms.time, time / 1000);
            gl.uniform1f(uniforms.down, isPointerDrag(ruleset, pointer.down, inputBridge?.hasHeldKeys() ?? false) ? 1 : 0);
            gl.uniform1f(uniforms.keys, keys.size);
            gl.drawArrays(gl.TRIANGLES, 0, 3);
        }
        gpuFence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
        if (!gpuFence) throw new Error('Could not synchronize the GPU frame');
        gl.flush();
        needsPresent = false;
        }

        drawFailures = 0;
        } catch (error) {
            if (++drawFailures >= 3) reportHostFailure(`Rendering stopped: ${error.message ?? error}`);
        }

        frame++;
        if (pumpPending && performance.now() - pumpStarted > 20000)
            reportHostFailure("The game stopped responding while loading or updating a map. Reload the player and try the difficulty again.");
        if (!pumpPending && !hostFailureReported) {
            pumpPending = true;
            pumpStarted = performance.now();
            dotnet.invokeMethodAsync("PumpGameFrame", frame, inputBridge.drain(), canvas.width, canvas.height)
                .catch(error => { if (generation === hostGeneration) reportHostFailure(`Game update failed: ${error.message ?? error}`); })
                .finally(() => { if (generation === hostGeneration) pumpPending = false; });
        }
    };
    animationFrame = requestAnimationFrame(render);
    return true;
}

export function stopBrowserHost() {
    hostGeneration++;
    inputBridge?.dispose();
    inputBridge = undefined;
    if (animationFrame) cancelAnimationFrame(animationFrame);
    for (const remove of listeners.splice(0)) remove();
    animationFrame = undefined;
    pumpPending = false;
    drawFailures = 0;
    hostFailureReported = false;
    globalThis.document?.querySelector?.(".host-failure")?.remove();
    activePointerId = null;
    pointer.down = false;
    if (gl) {
        frameworkDraw?.dispose();
        frameworkDraw = undefined;
        for (const texture of frameworkTextures.values()) gl.deleteTexture(texture);
        if (fallbackTexture) gl.deleteTexture(fallbackTexture);
        if (frameworkBuffer) gl.deleteBuffer(frameworkBuffer);
        if (gpuFence) gl.deleteSync(gpuFence);
        if (diagnosticBuffer) gl.deleteBuffer(diagnosticBuffer);
        if (frameworkProgram) gl.deleteProgram(frameworkProgram);
        if (program) gl.deleteProgram(program);
    }
    keys.clear();
    frame = 0;
    lastKeyboardState = "";
    lastPointerReport = 0;
    canvas = undefined;
    resizeCanvas = undefined;
    emptyPending = false;
    needsPresent = true;
    gameplayActive = false;
    dotnet = undefined;
    gl = undefined;
    program = undefined;
    gpuFence = null;
    gpuSkippedFrames = 0;
    diagnosticBuffer = undefined;
    frameworkProgram = undefined;
    frameworkBuffer = undefined;
    frameworkBufferCapacity = 0;
    fallbackTexture = undefined;
    frameworkTextures.clear();
    frameworkFrame = undefined;
    numberLayer = labels = undefined;
    atlas?.close(); atlas = glyphs = undefined;
    frameworkFrameLength = 0;
    frameworkVertices = new Float32Array(0);
    frameworkDrawStarts.length = frameworkDrawCounts.length = frameworkDrawTextures.length = 0;
    frameworkFramePrepared = false;
    frameworkDrawCount = 0;
}

export function setVirtualKey(code, pressed) {
    inputBridge?.setKey(code, pressed);
}

export function setRuleset(mode, keyboardCodes = []) {
    inputBridge?.reset();
    ruleset = mode;
    rulesetKeys[mode] = new Set(keyboardCodes);
    releaseAllKeys("ruleset changed");
    if (dotnet) dotnet.invokeMethodAsync("ReportInput", `ruleset ${mode}`, pointer.x, pointer.y);
}

export function applyFrameworkFrame(state, numbers) {

    // Never retain a view into the managed WebAssembly heap. Keeping that view as
    // the current frame pins/references a new .NET byte[] every transfer and
    // eventually exhausts memory on mobile browsers.
    const source = state instanceof Uint8Array
        ? new Float32Array(state.buffer, state.byteOffset, state.byteLength / Float32Array.BYTES_PER_ELEMENT)
        : state;
    if (source.length < 8 || !Number.isFinite(source[4]) || source[4] < 0)
        throw new Error("Invalid framework frame header");
    const stride = source[5] === 1 ? 76 : 36;
    const liveLength = 8 + Math.floor(Math.min(source.length - 8, source[4]) / stride) * stride;
    // Debounce a single clear-only packet between gameplay frames.
    // A second empty packet is a real break and must clear the old scene.
    if (gameplayActive && liveLength === 8 && frameworkFrameLength > 8 && !emptyPending) {
        emptyPending = true;
        return;
    }
    emptyPending = false;
    needsPresent = true;
    labels = numbers;
    const capacity = capacityFor(liveLength, frameworkFrame?.length ?? 0, 4096);
    if (!frameworkFrame || frameworkFrame.length !== capacity)
        frameworkFrame = new Float32Array(capacity);
    frameworkFrame.set(source.subarray(0, liveLength));
    frameworkFrameLength = liveLength;
    frameworkFramePrepared = false;
}

export function applyTextureUploads(uploads) {
    if (!gl) return;
    if (uploads.length) needsPresent = true;
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    // BrowserRenderer reports top-left UVs. Typed-array uploads keep row zero at
    // texture coordinate zero, so atlas regions must retain their original Y.
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);

    for (const upload of uploads) {
        let entry = frameworkTextures.get(upload.textureId);

        if (upload.deleted) {
            if (entry) gl.deleteTexture(entry);
            frameworkTextures.delete(upload.textureId);
            continue;
        }

        if (!entry) {
            entry = gl.createTexture();
            frameworkTextures.set(upload.textureId, entry);
            gl.bindTexture(gl.TEXTURE_2D, entry);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, upload.textureWidth, upload.textureHeight, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
        } else {
            gl.bindTexture(gl.TEXTURE_2D, entry);
        }

        const y = upload.y;
        // Blazor serialises nested byte arrays as base64 strings. WebGL requires
        // an ArrayBufferView, not a string or a plain JavaScript array.
        const pixels = typeof upload.data === "string"
            ? Uint8Array.from(atob(upload.data), character => character.charCodeAt(0))
            : upload.data instanceof Uint8Array ? upload.data : new Uint8Array(upload.data);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, upload.x, y, upload.width, upload.height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
    }
}

// Buffer reservations only; this deliberately excludes textures and the WASM heap.
export function rendererMemory() {
    return {
        frameBytes: frameworkFrame?.byteLength ?? 0,
        vertexBytes: frameworkVertices.byteLength + (frameworkDraw?.memory().vertexBytes ?? 0),
        gpuVertexBytes: frameworkBufferCapacity + (frameworkDraw?.memory().gpuVertexBytes ?? 0) + (frameworkDraw?.memory().pathBytes ?? 0),
        liveFloats: frameworkFrameLength,
        textures: frameworkTextures.size
    };
}

export function setGameplayActive(active) {
    emptyPending = false;
    gameplayActive = !!active;
    inputBridge?.setActive(gameplayActive);
    releaseAllKeys("play state changed");
}

export function focusPlayfield() {
    resizeCanvas?.();
    canvas?.focus();
}

export async function toggleFullscreen() {
    const target = canvas?.closest?.(".play-section") ?? canvas;
    try {
        if (document.fullscreenElement) await document.exitFullscreen();
        else await target?.requestFullscreen?.();
        resizeCanvas?.();
    } catch {
        // Fullscreen is optional; keep the embedded player usable if denied.
    }
}

export async function exitFullscreen() {
    try {
        if (document.fullscreenElement) await document.exitFullscreen();
        resizeCanvas?.();
    } catch {
        // A browser may already have ended fullscreen during a focus change.
    }
}

function reportHostFailure(message) {
    if (hostFailureReported) return;
    hostFailureReported = true;
    inputBridge?.setActive(false);
    const parent = canvas?.parentElement;
    if (parent && document.createElement) {
        const notice = document.createElement('div');
        notice.className = 'pause-overlay host-failure';
        notice.setAttribute('role', 'alert');
        const text = document.createElement('p');text.textContent = message;
        const reload = document.createElement('button');reload.textContent = 'Reload player';
        reload.addEventListener('click', () => location.reload());
        notice.append(text, reload);parent.append(notice);
    }
    if (dotnet) void dotnet.invokeMethodAsync('ReportHostFailure', message).catch(() => {});
}

// On-demand diagnostics for reproducing loading/clock stalls without a per-frame UI refresh.
export async function playerDiagnostics(includeManaged = true) {
    return {frame,pumpPending,drawFailures,hostFailureReported,gameplayActive,gpuPending:!!gpuFence,gpuSkippedFrames,heldKeys:inputBridge?.heldKeys(),memory:rendererMemory(),
        managed:includeManaged && dotnet ? await dotnet.invokeMethodAsync('GetPlayerDiagnostics') : null};
}


// SpriteText fallback for the browser renderer. The original framework supplies
// the centre, diameter, ordinal and alpha of every active circle and slider head.
let labels, numberLayer, atlas, glyphs;
export async function loadCircleFont(metrics, png) {
    if (!metrics.length || !png.length) return;
    const view = new DataView(metrics.buffer, metrics.byteOffset, metrics.byteLength);
    const chars = new Map();
    for (let at = 4; at + 5 <= view.byteLength;) {
        const kind = view.getUint8(at);
        const end = at + 5 + view.getUint32(at + 1, true);
        if (end > view.byteLength) return;
        if (kind === 4) {
            // BMFont binary v3 character entries.
            for (let i = at + 5; i + 20 <= end; i += 20) {
                const id = view.getUint32(i, true);
                if (id < 48 || id > 57 || view.getUint8(i + 18)) continue;
                chars.set(String.fromCharCode(id), {
                    x:view.getUint16(i+4,true), y:view.getUint16(i+6,true),
                    w:view.getUint16(i+8,true), h:view.getUint16(i+10,true),
                    left:view.getInt16(i+12,true), advance:view.getInt16(i+16,true)
                });
            }
        }
        at = end;
    }
    if (chars.size !== 10) return;
    const bitmap = await createImageBitmap(new Blob([png], {type:'image/png'}));
    atlas?.close();
    atlas = bitmap;
    glyphs = chars;
}
function drawNumbers(width, height) {
    if (!numberLayer && !labels?.length) return;
    numberLayer ??= canvas?.parentNode?.querySelector?.('.circle-numbers');
    if (!numberLayer) return;
    if (numberLayer.width !== width) numberLayer.width = width;
    if (numberLayer.height !== height) numberLayer.height = height;
    const ctx = numberLayer.getContext('2d');
    ctx.clearRect(0, 0, width, height);
    if (!labels?.length) return;
    ctx.fillStyle = '#fff';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    for (let i = 0; i + 4 < labels.length; i += 5) {
        const x = labels[i], diameter = labels[i+2], y = labels[i+1] - diameter * 2/128;
        if (labels[i+3] <= 0) {
            drawJudgement(ctx, x, y, diameter, -labels[i+3], labels[i+4]);
            continue;
        }
        const text = String(labels[i+3]), size = diameter * 52/128;
        ctx.globalAlpha = Math.min(1, Math.max(0, labels[i+4]));
        if (!atlas || !/^\d+$/.test(text)) {
            ctx.font = 'bold ' + size + 'px system-ui';
            ctx.fillText(text, x, y);
            continue;
        }
        const scale = size / 100;
        let left = x;
        for (const digit of text) left -= glyphs.get(digit).advance * scale / 2;
        for (const digit of text) {
            const g = glyphs.get(digit);
            ctx.drawImage(atlas, g.x,g.y,g.w,g.h, left+g.left*scale,y-g.h*scale/2,g.w*scale,g.h*scale);
            left += g.advance * scale;
        }
    }
}

// ArgonJudgementPiece.PlayAnimation: use game time so pausing holds the animation.
const judgementText = ['', 'GREAT', 'OK', 'MEH', 'MISS'];
const judgementColour = ['', '#83eaff', '#a2ff86', '#ffe58b', '#ff6688'];
function drawJudgement(ctx, x, y, diameter, kind, elapsed) {
    if (!kind || elapsed < 0 || elapsed >= 420) return;
    const t = elapsed / 420;
    const miss = kind === 4;
    const eased = 1 - (1-t)**5;
    ctx.save();
    ctx.translate(x, y + diameter * (miss ? t**5 * .32 : -.42 - .12*eased));
    if (miss) ctx.rotate(40 * Math.PI/180 * t**5);
    const scale = miss ? 1.08 - .08*eased : 1;
    ctx.globalAlpha = 1-eased;
    ctx.fillStyle = judgementColour[kind];
    ctx.font = '600 ' + Math.min(19, Math.max(10,diameter * scale * 16/128)) + 'px system-ui';
    ctx.fillText(judgementText[kind],0,0);
    ctx.restore();
}

// Original assets are already in the client's resource assembly. Each local
// blob URL is reused by the HUD until replaced, including across retries.
const interfaceAssets = new Map();
export function setInterfaceAsset(key, bytes) {
    const type = key === 'menu-art' ? 'image/jpeg' : key.startsWith('sample-') ? 'audio/wav' : 'image/png';
    const url = URL.createObjectURL(new Blob([bytes], {type}));
    const previous = interfaceAssets.get(key);
    interfaceAssets.set(key,url);
    if (type === 'audio/wav') {
        document.dispatchEvent(new CustomEvent('deck-sample',{detail:{name:key.slice(7),url}}));
    } else {
        document.body.style.setProperty('--'+key, 'url("'+url+'")');
        if (key === 'argon-wireframes' && interfaceAssets.has('argon-9'))
            document.body.classList.add('has-argon');
    }
    if (previous) URL.revokeObjectURL(previous);
}
