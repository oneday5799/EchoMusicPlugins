import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

if (typeof globalThis.MouseEvent !== "function") globalThis.MouseEvent = class MouseEvent {};
if (typeof globalThis.HTMLElement !== "function") globalThis.HTMLElement = class HTMLElement {};

const bundleUrl = new URL("../apple-music-style/index.js", import.meta.url);
const loadBundle = async () => {
  const source = await readFile(bundleUrl, "utf8");
  return import("data:text/javascript;base64," + Buffer.from(source).toString("base64"));
};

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

const createHarness = async ({ initialStored = {}, hostClampedSkinSettings = {} } = {}) => {
  const api = await loadBundle();
  const skinKey = JSON.stringify(["apple-music-style", "apple-music"]);

  globalThis.window = {
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (id) => clearTimeout(id),
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {
      return true;
    },
  };
  globalThis.CustomEvent = class CustomEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.detail = init.detail;
    }
  };
  globalThis.document = {
    hidden: false,
    addEventListener() {},
    removeEventListener() {},
    querySelector: () => null,
  };

  const lyricsPageSkinConfigs =
    Object.keys(initialStored).length > 0 ? { [skinKey]: { ...initialStored } } : {};
  const store = {
    lyricsPageSkinConfigs,
    patchLyricSkinConfig(key, config) {
      store.lyricsPageSkinConfigs = {
        ...store.lyricsPageSkinConfigs,
        [key]: { ...config },
      };
    },
    resetLyricSkinConfig(key) {
      const next = { ...store.lyricsPageSkinConfigs };
      delete next[key];
      store.lyricsPageSkinConfigs = next;
    },
  };

  let registeredEntry = null;
  let skinPatchCalls = 0;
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
      onMounted() {},
      onUnmounted() {},
      Teleport: "Teleport",
    },
    ui: {
      components: { Button: "Button", Slider: "Slider", Switch: "Switch" },
      settings: { define: () => () => {} },
      lyricsPage: {
        // 模拟 EchoMusic 2.3.4-beta.5 宿主 useLyricSkin() 将 fontScale 钳到 [0.7, 1.4]、alignPosition 钳到 [0, 1]
        useSkin: () => ({
          settings: { value: { ...hostClampedSkinSettings } },
          patch() {
            skinPatchCalls += 1;
          },
          reset() {},
        }),
        register: (entry) => {
          if (entry.id === "apple-music") registeredEntry = entry;
          return () => {};
        },
        openSkins() {},
      },
    },
    stores: { settings: store, player: { isLyricViewOpen: false } },
    storage: { get: async () => true, set: async () => {} },
    dispose() {},
  };

  await api.activate(ctx);
  assert.ok(registeredEntry, "应注册 apple-music 皮肤");

  const page = {
    state: {
      value: {
        track: { hash: "h", name: "测试", artist: "歌手" },
        isPlaying: false,
        currentTime: 0,
        duration: 180,
        lyrics: { lines: [], currentIndex: -1 },
      },
    },
    lyrics: { getTimelineMs: () => 0 },
    playback: { toggle() {}, prev() {}, next() {}, seek() {}, setMode() {} },
    favorite: { toggle() {} },
    panels: { open() {} },
    share() {},
    close() {},
  };

  const renderSkin = registeredEntry.component.setup({ page });
  const renderDrawer = registeredEntry.settings.component.setup();

  return {
    skinKey,
    store,
    renderSkin,
    renderDrawer,
    getSkinPatchCalls: () => skinPatchCalls,
  };
};

test("绕过宿主 useLyricSkin 对 fontScale/alignPosition 的错误钳制", async () => {
  const h = await createHarness({
    initialStored: { enhanceContrast: true, fontScale: 106, alignPosition: 35 },
    hostClampedSkinSettings: { enhanceContrast: true, fontScale: 1.4, alignPosition: 1 },
  });

  const root = h.renderSkin();
  const rightPanels = collectNodes(root, (n) => n.props?.class === "amms-right-panel");
  assert.equal(rightPanels.length, 1);
  assert.equal(rightPanels[0].props.style["--amll-font-scale"], "1.06");
  assert.equal(rightPanels[0].props.style["--amll-font-weight"], "850");
});

test("换肤抽屉修改 fontScale/alignPosition 直接写入 store，不走宿主钳制", async () => {
  const h = await createHarness({
    initialStored: { fontScale: 106 },
    hostClampedSkinSettings: { fontScale: 1.4 },
  });

  const drawerTree = h.renderDrawer();
  const sliders = collectNodes(drawerTree, (n) => n.type === "Slider");
  const fontScaleSlider = sliders.find((n) => n.props["aria-label"] === "字体缩放");
  const alignSlider = sliders.find((n) => n.props["aria-label"] === "对齐位置");
  assert.ok(fontScaleSlider && alignSlider);
  assert.equal(fontScaleSlider.props.modelValue, 106);

  fontScaleSlider.props["onUpdate:modelValue"](135);
  alignSlider.props["onUpdate:modelValue"](32);

  assert.equal(h.getSkinPatchCalls(), 0, "不应调用会错误钳制字段的宿主 skin.patch()");
  assert.deepEqual(h.store.lyricsPageSkinConfigs[h.skinKey], {
    fontScale: 135,
    alignPosition: 32,
  });

  const root = h.renderSkin();
  const rightPanel = collectNodes(root, (n) => n.props?.class === "amms-right-panel")[0];
  assert.equal(rightPanel.props.style["--amll-font-scale"], "1.35");
});

test("自动兼容历史上被宿主钳制为小数倍率的 fontScale（如 1.4 -> 140%）", async () => {
  const h = await createHarness({
    initialStored: { fontScale: 1.4 },
    hostClampedSkinSettings: { fontScale: 1.4 },
  });

  const root = h.renderSkin();
  const rightPanel = collectNodes(root, (n) => n.props?.class === "amms-right-panel")[0];
  assert.equal(rightPanel.props.style["--amll-font-scale"], "1.4");
});
