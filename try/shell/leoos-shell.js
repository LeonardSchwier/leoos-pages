const POINTER_KIND = { pointerdown: 0, pointermove: 1, pointerup: 2, pointercancel: 3 };
const MOCK_BATTERY = 87;

function fixedDate(text) {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(text ?? "");
  if (!match) return null;
  const [, y, mo, d, h, mi] = match.map(Number);
  return new Date(y, mo - 1, d, h, mi);
}

function parseBattery(text) {
  const match = /^(\d{1,3})(\+?)$/.exec(text ?? "");
  if (!match || Number(match[1]) > 100) return { percent: MOCK_BATTERY, charging: false };
  return { percent: Number(match[1]), charging: match[2] === "+" };
}

async function instantiate(url, imports) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`leoos-shell: cannot load ${url} (HTTP ${response.status})`);
  const bytes = await response.arrayBuffer();
  return (await WebAssembly.instantiate(bytes, imports)).instance.exports;
}

async function loadShell(url, onLaunch) {
  const decoder = new TextDecoder();
  let wasm = null;
  const imports = {
    env: {
      leoos_launch: (pointer, length) => {
        const id = decoder.decode(new Uint8Array(wasm.memory.buffer, pointer, length));
        return onLaunch(id) ? 0 : 1;
      },
      leoos_random: (pointer, length) => {
        if (!globalThis.crypto?.getRandomValues) return -1;
        globalThis.crypto.getRandomValues(new Uint8Array(wasm.memory.buffer, pointer, length));
        return 0;
      },
    },
  };
  wasm = await instantiate(url, imports);
  return wasm;
}

function bindControls(canvas, wasm, now, update) {
  const addedTabIndex = !canvas.hasAttribute("tabindex");
  if (addedTabIndex) canvas.tabIndex = 0;
  let active = null;
  const send = (event) => {
    const kind = POINTER_KIND[event.type];
    if (kind === 0) {
      if (active !== null) return;
      active = event.pointerId;
      canvas.setPointerCapture(event.pointerId);
      canvas.focus({ preventScroll: true });
    } else if (event.pointerId !== active) {
      return;
    }
    if (kind >= 2) active = null;
    const box = canvas.getBoundingClientRect();
    const x = Math.round(((event.clientX - box.left) * canvas.width) / box.width);
    const y = Math.round(((event.clientY - box.top) * canvas.height) / box.height);
    wasm.leoos_pointer(kind, x, y, now());
    event.preventDefault();
    update();
  };
  const keydown = (event) => {
    if (event.isComposing || event.metaKey ||
        ((event.ctrlKey || event.altKey) && !event.getModifierState("AltGraph"))) return;
    const codepoint = event.key.codePointAt(0);
    if (event.key === "Backspace") wasm.leoos_key(1, 0, now());
    else if (event.key === "Enter" && !event.repeat) wasm.leoos_key(2, 0, now());
    else if (codepoint >= 32 && event.key.length === (codepoint > 65535 ? 2 : 1)) wasm.leoos_key(0, codepoint, now());
    else return;
    event.preventDefault();
    update();
  };
  canvas.addEventListener("keydown", keydown);
  for (const type of Object.keys(POINTER_KIND)) canvas.addEventListener(type, send);
  return () => {
    canvas.removeEventListener("keydown", keydown);
    if (addedTabIndex) canvas.removeAttribute("tabindex");
    for (const type of Object.keys(POINTER_KIND)) canvas.removeEventListener(type, send);
  };
}

export async function startShell(canvas, options = {}) {
  const url = options.wasmUrl ?? new URL("./leoos-shell.wasm", import.meta.url);
  const onLaunch = options.onLaunch ?? (() => false);
  const wasm = await loadShell(url, onLaunch);
  const width = options.width ?? canvas.width;
  const height = options.height ?? canvas.height;
  if (wasm.leoos_init(width, height) !== 0) throw new Error(`leoos-shell: cannot start at ${width}x${height}`);
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d");
  const image = context.createImageData(width, height);
  const fixed = fixedDate(options.time);
  const battery = parseBattery(options.battery);
  wasm.leoos_set_battery(battery.percent, battery.charging ? 1 : 0);
  const now = () => Math.floor(performance.now()) >>> 0;
  if (options.setup) wasm.leoos_enable_setup(now());

  const setClock = () => {
    const d = fixed ?? new Date();
    wasm.leoos_set_clock(d.getFullYear(), d.getMonth() + 1, d.getDate(), d.getDay(), d.getHours(), d.getMinutes());
    wasm.leoos_set_second(d.getSeconds());
    if (!fixed) wasm.leoos_set_utc(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), d.getUTCDay(), d.getUTCHours(), d.getUTCMinutes());
  };

  let scheduled = null;
  let inputTimer = null;
  const draw = () => {
    scheduled = null;
    if (!wasm.leoos_frame()) return;
    image.data.set(new Uint8ClampedArray(wasm.memory.buffer, wasm.leoos_pixels(), width * height * 4));
    context.putImageData(image, 0, 0);
    canvas.dataset.frames = String(Number(canvas.dataset.frames ?? 0) + 1);
  };
  const request = () => {
    if (scheduled === null) scheduled = requestAnimationFrame(draw);
  };

  const scheduleInput = () => {
    clearTimeout(inputTimer);
    const due = wasm.leoos_timeout_ms();
    if (due < 0) return;
    inputTimer = setTimeout(() => {
      wasm.leoos_tick(now());
      request();
      scheduleInput();
    }, due);
  };

  const unbind = bindControls(canvas, wasm, now, () => {
    request();
    scheduleInput();
  });

  setClock();
  const timer = setInterval(() => {
    setClock();
    wasm.leoos_tick(now());
    request();
    scheduleInput();
  }, 1000);
  request();

  return {
    lock() {
      wasm.leoos_lock(now());
      request();
      scheduleInput();
    },
    stop() {
      clearInterval(timer);
      clearTimeout(inputTimer);
      if (scheduled !== null) cancelAnimationFrame(scheduled);
      unbind();
    },
  };
}
