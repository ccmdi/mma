import { HeatmapLayer } from "@deck.gl/aggregation-layers";
import type { DeckOverlayHandle, Gradient, LatLng, SelectorPick } from "mma-plugin-types";
import { DEFAULT_GRADIENT_ID, normalizeGradient } from "./gradients";

const { pluginSetting, Scene, Query, MapHost, selectorForPick, on, Gradients, gradientSpread } =
  MMA;

export interface HeatmapLayerSettings {
  id: string;
  visible: boolean;
  intensity: number;
  radiusPixels: number;
  opacity: number;
  threshold: number;
  gradientId: string;
  source: SelectorPick;
}

export const LAYER_DEFAULTS: Omit<HeatmapLayerSettings, "id" | "source"> = {
  visible: true,
  intensity: 1,
  radiusPixels: 30,
  opacity: 0.6,
  threshold: 0.05,
  gradientId: DEFAULT_GRADIENT_ID,
};

const project = {
  layers: pluginSetting<Partial<HeatmapLayerSettings>[]>("heatmap", "layers", []).perMap(),
  gradients: pluginSetting<Gradient[]>("heatmap", "gradients", []).perMap(),
};

function defaultSource(): SelectorPick {
  return Scene.selected().size > 0
    ? { pick: "selection" }
    : { pick: "all" };
}

function newLayer(): HeatmapLayerSettings {
  return {
    id: crypto.randomUUID(),
    source: defaultSource(),
    ...LAYER_DEFAULTS,
  };
}

const FIRST_LAYER: HeatmapLayerSettings = {
  id: "first",
  source: { pick: "all" },
  ...LAYER_DEFAULTS,
};

// Pre-1.2 versions stored the source as the old `{ kind }` scope. A saved-selection
// source is no longer offered and falls back to all locations.
function migrateSource(source: unknown): SelectorPick | undefined {
  if (!source || typeof source !== "object") return undefined;
  if ("pick" in source)
    return source.pick === "saved" ? { pick: "all" } : undefined;
  if (!("kind" in source)) return undefined;
  return source.kind === "selected" ? { pick: "selection" } : { pick: "all" };
}

function migrateLayer(stored: Partial<HeatmapLayerSettings>): HeatmapLayerSettings {
  const layer = { ...FIRST_LAYER, ...stored };
  const source = migrateSource(stored.source);
  if (source) layer.source = source;
  return layer;
}

const layersIn = (stored: Partial<HeatmapLayerSettings>[]): HeatmapLayerSettings[] =>
  stored.length ? stored.map(migrateLayer) : [{ ...FIRST_LAYER, visible: false }];

const layers = () => layersIn(project.layers.get());
const carried = () => project.gradients.get().map(normalizeGradient);

export const useLayers = () => layersIn(project.layers.use()[0]);
/** The gradients this map carries: copies of the ones its layers have used. */
export const useCarriedGradients = () => project.gradients.use()[0].map(normalizeGradient);

/** Keep a copy of each gradient a layer uses with the map, so the heatmap draws the same
 *  where that gradient was never made. */
function carryGradients() {
  const held = carried();
  const next = [...held];
  for (const id of new Set(layers().map((l) => l.gradientId))) {
    const mine = Gradients.custom().find((g) => g.id === id);
    if (!mine) continue;
    const at = next.findIndex((g) => g.id === id);
    if (at < 0) next.push(mine);
    else next[at] = mine;
  }
  if (JSON.stringify(next) !== JSON.stringify(held)) project.gradients.set(next);
}

function editLayers(edit: (layers: HeatmapLayerSettings[]) => HeatmapLayerSettings[]) {
  project.layers.set(edit(layers()));
}

let overlay: DeckOverlayHandle | null = null;

export function updateLayer(id: string, patch: Partial<HeatmapLayerSettings>) {
  editLayers((ls) => ls.map((l) => (l.id === id ? { ...l, ...patch } : l)));
}

export function addLayer() {
  editLayers((ls) => [...ls, newLayer()]);
}

export function removeLayer(id: string) {
  editLayers((ls) => ls.filter((l) => l.id !== id));
}

export function resetProject() {
  project.layers.set([]);
  project.gradients.set([]);
}

async function sourceData(source: SelectorPick): Promise<LatLng[]> {
  // "all" skips the resolve entirely: no id set means no filtering.
  const ids =
    source.pick === "all"
      ? null
      : new Set(await Query.read(selectorForPick(source), { kind: "ids" }));
  const scene = Scene.positions();
  const out: LatLng[] = [];
  for (let i = 0; i < scene.ids.length; i++) {
    if (ids && !ids.has(scene.ids[i])) continue;
    out.push({ lng: scene.positions[i * 2], lat: scene.positions[i * 2 + 1] });
  }
  return out;
}

let rebuildToken = 0;

async function rebuild() {
  if (!overlay) return;
  const token = ++rebuildToken;

  const visible = layers().filter((l) => l.visible);
  const gradients = carried();
  const datas = await Promise.all(visible.map((l) => sourceData(l.source)));
  if (token !== rebuildToken || !overlay) return;

  const deckLayers = visible.map(
    (l, i) =>
      new HeatmapLayer({
        id: `mma-heatmap-${l.id}`,
        data: datas[i],
        getPosition: (d: LatLng) => [d.lng, d.lat],
        getWeight: 1,
        radiusPixels: l.radiusPixels,
        intensity: l.intensity,
        threshold: l.threshold,
        opacity: l.opacity,
        colorRange: gradientSpread(
          (Gradients.find(l.gradientId, gradients) ?? Gradients.find(DEFAULT_GRADIENT_ID)!).stops,
          32,
        ),
        debounceTimeout: 100,
      }),
  );

  overlay.setProps({ layers: deckLayers });
}

export function init(): () => void {
  let rebuildTimer: ReturnType<typeof setTimeout> | undefined;
  const rebuildSoon = () => {
    clearTimeout(rebuildTimer);
    rebuildTimer = setTimeout(() => void rebuild(), 100);
  };
  const offs = [
    MapHost.each((host) => {
      const drawn = host.createDeckOverlay();
      overlay = drawn;
      void rebuild();
      return () => {
        drawn.finalize();
        if (overlay === drawn) overlay = null;
      };
    }),
    on("scene:changed", rebuildSoon),
    on("gradients:changed", carryGradients),
    project.layers.on(() => {
      carryGradients();
      void rebuild();
    }),
    project.gradients.on(() => void rebuild()),
  ];

  return () => {
    offs.forEach((off) => off());
    clearTimeout(rebuildTimer);
  };
}
