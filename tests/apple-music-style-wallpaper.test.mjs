import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

// AMLL 打包产物顶层继承浏览器原生构造器，Node 环境先补齐最小全局桩再导入
if (typeof globalThis.MouseEvent !== "function") globalThis.MouseEvent = class MouseEvent {};
if (typeof globalThis.HTMLElement !== "function") globalThis.HTMLElement = class HTMLElement {};

const bundleSource = await readFile(
  new URL("../apple-music-style/index.js", import.meta.url),
  "utf8",
);
const api = await import(
  "data:text/javascript;base64," + Buffer.from(bundleSource).toString("base64")
);
const manifest = JSON.parse(
  await readFile(new URL("../apple-music-style/manifest.json", import.meta.url), "utf8"),
);
const styleCss = await readFile(
  new URL("../apple-music-style/style.css", import.meta.url),
  "utf8",
);

const MODE_EVENT = "echomusic:wallpaper-mode";
const LYRICS_EVENT = "echomusic:wallpaper-lyrics";

const flushTimers = () => new Promise((resolve) => setTimeout(resolve, 20));

const createFakeWindow = () => {
  const listeners = new Map();
  const lyricsReplies = [];
  return {
    lyricsReplies,
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (id) => clearTimeout(id),
    addEventListener(type, handler) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(handler);
    },
    removeEventListener(type, handler) {
      listeners.get(type)?.delete(handler);
    },
    dispatchEvent(event) {
      if (event.type === LYRICS_EVENT) lyricsReplies.push(event.detail);
      for (const handler of [...(listeners.get(event.type) ?? [])]) handler(event);
      return true;
    },
    listenerCount(type) {
      return listeners.get(type)?.size ?? 0;
    },
  };
};

const createHarness = async ({ wallpaper, clearBackground = false }) => {
  const fakeWindow = createFakeWindow();
  globalThis.window = fakeWindow;
  globalThis.CustomEvent = class CustomEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.detail = init.detail;
    }
  };

  const mounted = [];
  const unmounted = [];
  const fakeHostContent = {
    parentElement: { tagName: "DIV" },
    addEventListener() {},
    removeEventListener() {},
  };
  globalThis.document = {
    hidden: false,
    addEventListener() {},
    removeEventListener() {},
    querySelector: () => fakeHostContent,
  };

  const pageState = {
    track: { hash: "hash", name: "测试歌曲", artist: "歌手" },
    isPlaying: false,
    currentTime: 0,
    duration: 180,
    lyrics: { lines: [], currentIndex: -1 },
    view: {
      wallpaper,
      clearBackground,
      frame: { fps: 30, frozen: false },
    },
  };
  const playbackCalls = [];
  const record =
    (name) =>
    (...args) => {
      playbackCalls.push([name, ...args]);
    };
  const page = {
    state: {
      get value() {
        return pageState;
      },
    },
    lyrics: { getTimelineMs: () => 0 },
    playback: {
      toggle: record("toggle"),
      prev: record("prev"),
      next: record("next"),
      seek: record("seek"),
      setMode: record("setMode"),
    },
    favorite: { toggle() {} },
    panels: { open() {} },
    share() {},
    close() {},
  };

  let skinComponent = null;
  const ctx = {
    id: "apple-music-style",
    vue: {
      defineComponent: (value) => value,
      defineAsyncComponent: (value) => value,
      h: (type, props, children) => ({ type, props: props || {}, children }),
      ref: (value) => ({ value }),
      shallowRef: (value) => ({ value }),
      computed: (getter) => ({
        get value() {
          return getter();
        },
      }),
      watch: () => () => {},
      onMounted: (fn) => mounted.push(fn),
      onUnmounted: (fn) => unmounted.push(fn),
      Teleport: "Teleport",
    },
    ui: {
      components: {},
      settings: { define: () => () => {} },
      lyricsPage: {
        useSkin: () => ({ settings: { value: {} }, patch() {}, reset() {} }),
        register: (entry) => {
          if (entry.id === "apple-music") skinComponent = entry.component;
          return () => {};
        },
        openSkins() {},
      },
    },
    stores: { settings: { lyricsPageSkinConfigs: {} }, player: { isLyricViewOpen: false } },
    storage: { get: async () => true, set: async () => {} },
    dispose() {},
  };

  await api.activate(ctx);
  assert.ok(skinComponent, "应注册 apple-music 皮肤组件");

  const props = { page };
  let render = null;
  const instanceSetup = () => {
    render = skinComponent.setup(props);
    for (const fn of mounted) fn();
  };

  // 深度优先收集渲染树中的元素节点（跳过 Teleport 子树由调用方判断）
  const collectNodes = (node, predicate, acc = []) => {
    if (node === null || node === undefined || typeof node !== "object") return acc;
    if (Array.isArray(node)) {
      for (const child of node) collectNodes(child, predicate, acc);
      return acc;
    }
    if (predicate(node)) acc.push(node);
    if (node.type !== "Teleport" && node.children) {
      collectNodes(node.children, predicate, acc);
    }
    return acc;
  };

  return {
    fakeWindow,
    playbackCalls,
    pageState,
    mount: instanceSetup,
    unmount: () => {
      for (const fn of unmounted) fn();
    },
    render: () => render(),
    collectNodes,
    askMode: (mode) => fakeWindow.dispatchEvent({ type: MODE_EVENT, detail: { mode } }),
  };
};

test("壁纸窗口下挂载即主动声明接管，并响应 follow / lyric 模式询问", async () => {
  const h = await createHarness({ wallpaper: true, clearBackground: true });
  h.mount();
  await flushTimers();
  assert.deepEqual(h.fakeWindow.lyricsReplies, [{ available: true }]);

  h.askMode("lyric");
  await flushTimers();
  h.askMode("follow");
  await flushTimers();
  assert.deepEqual(h.fakeWindow.lyricsReplies, [
    { available: true },
    { available: true },
    { available: true },
  ]);

  // 非法模式不回应
  h.askMode("other");
  await flushTimers();
  assert.equal(h.fakeWindow.lyricsReplies.length, 3);

  // 卸载时归还歌词并移除监听，之后宿主重问也不再接管
  h.unmount();
  assert.equal(h.fakeWindow.lyricsReplies.at(-1).available, false);
  assert.equal(h.fakeWindow.listenerCount(MODE_EVENT), 0);
  h.askMode("lyric");
  await flushTimers();
  assert.equal(h.fakeWindow.lyricsReplies.at(-1).available, false);
});

test("壁纸仅歌词模式隐藏模糊背景、左栏样式与侧边工具，并拦截播放写操作", async () => {
  const h = await createHarness({ wallpaper: true, clearBackground: true });
  h.mount();
  await flushTimers();

  const root = h.render();
  const rootClasses = Array.isArray(root.props.class)
    ? root.props.class.filter((item) => typeof item === "string").join(" ") +
      " " +
      JSON.stringify(root.props.class)
    : String(root.props.class);
  assert.ok(rootClasses.includes("is-wallpaper"));
  assert.ok(rootClasses.includes("is-clear-wallpaper"));
  assert.ok(
    h.collectNodes(root, (n) => n.props?.class === "amms-blur-bg").length === 0,
    "仅歌词模式不应渲染模糊封面背景节点",
  );
  assert.equal(
    h.collectNodes(root, (n) => n.type === "Teleport").length,
    0,
    "壁纸下不应传送评论/分享侧边工具",
  );

  // 模拟点击播放/下一首按钮，壁纸只读镜像下不应触发 playback 写操作
  const buttons = h.collectNodes(
    root,
    (n) =>
      n.type === "button" &&
      String([n.props?.class ?? ""].flat().join(" ")).includes("play-btn"),
  );
  assert.equal(buttons.length, 1);
  buttons[0].props.onClick();
  assert.deepEqual(h.playbackCalls, []);

  h.unmount();
});

test("非壁纸窗口不声明接管、不拦截播放控制且样式不受影响", async () => {
  const h = await createHarness({ wallpaper: false, clearBackground: false });
  h.mount();
  await flushTimers();
  h.askMode("lyric");
  await flushTimers();
  assert.deepEqual(h.fakeWindow.lyricsReplies, []);

  const root = h.render();
  assert.ok(
    h.collectNodes(root, (n) => n.props?.class === "amms-blur-bg").length === 1,
    "非壁纸窗口应保留模糊封面背景",
  );
  assert.equal(h.collectNodes(root, (n) => n.type === "Teleport").length, 1);

  const buttons = h.collectNodes(
    root,
    (n) =>
      n.type === "button" &&
      String([n.props?.class ?? ""].flat().join(" ")).includes("play-btn"),
  );
  buttons[0].props.onClick();
  assert.deepEqual(h.playbackCalls, [["toggle"]]);

  h.unmount();
  assert.deepEqual(h.fakeWindow.lyricsReplies, []);
});

test("样式表包含壁纸仅歌词透明与只读控制规则", () => {
  assert.ok(styleCss.includes(".amms-root.is-clear-wallpaper"));
  assert.ok(styleCss.includes(".amms-root.is-wallpaper .amms-playback-controls"));
  assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
});
