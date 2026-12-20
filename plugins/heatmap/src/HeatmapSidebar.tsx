import {
  useLayers,
  useCarriedGradients,
  updateLayer,
  addLayer,
  removeLayer,
  resetProject,
  type HeatmapLayerSettings,
} from "./heatmap";
import type { SelectorPick } from "mma-plugin-types";

const RESET_ICON =
  "M13,3A9,9 0 0,0 4,12H1L4.89,15.89L4.96,16.03L9,12H6A7,7 0 0,1 13,5A7,7 0 0,1 20,12A7,7 0 0,1 13,19C11.07,19 9.32,18.21 8.06,16.94L6.64,18.36C8.27,20 10.5,21 13,21A9,9 0 0,0 22,12A9,9 0 0,0 13,3Z";

const {
  Store,
  Scene,
  selectorForPick,
  ui: {
    Button,
    ConfirmButton,
    Field,
    GradientPicker,
    Section,
    SelectorPicker,
    Sidebar,
    Slider,
    Switch,
  },
} = MMA;

export function HeatmapSidebar({ onClose }: { onClose: () => void }) {
  const layers = useLayers();
  const allCount = Store.use((s) => s.locationCount);
  const selectedIds = Scene.useSelected();

  return (
    <Sidebar
      title="Heatmap"
      onBack={onClose}
      actions={
        <ConfirmButton icon={RESET_ICON} small onConfirm={resetProject}>
          Reset
        </ConfirmButton>
      }
    >
      {layers.map((l, i) => (
        <LayerControls
          key={l.id}
          layer={l}
          index={i}
          allCount={allCount}
          selectionCount={selectedIds.size}
        />
      ))}
      <Button onClick={addLayer}>Add heatmap</Button>
    </Sidebar>
  );
}

function LayerControls({
  layer: l,
  index,
  allCount,
  selectionCount,
}: {
  layer: HeatmapLayerSettings;
  index: number;
  allCount: number;
  selectionCount: number;
}) {
  const carried = useCarriedGradients();
  const set = (patch: Partial<HeatmapLayerSettings>) =>
    updateLayer(l.id, patch);

  return (
    <Section
      title={`Heatmap ${index + 1}`}
      collapsible={false}
      addons={
        <>
          <Switch
            checked={l.visible}
            onChange={(visible) => set({ visible })}
            label="Visible"
          />
          <Button variant="ghost" small onClick={() => removeLayer(l.id)}>
            Remove
          </Button>
        </>
      }
    >

      <SelectorPicker
        ctl={{
          selector: selectorForPick(l.source),
          choice: l.source,
          setChoice: (c: SelectorPick) => set({ source: c }),
          allCount,
          selectionCount,
        }}
      />

      <Field label="Intensity">
        <Slider
          value={l.intensity}
          min={0.1}
          max={10}
          step={0.1}
          onChange={(e) => set({ intensity: Number(e.target.value) })}
          format={round2}
        />
      </Field>
      <Field label="Radius">
        <Slider
          value={l.radiusPixels}
          min={1}
          max={100}
          step={1}
          onChange={(e) => set({ radiusPixels: Number(e.target.value) })}
          format={(v) => `${v}px`}
        />
      </Field>
      <Field label="Opacity">
        <Slider
          value={l.opacity}
          min={0}
          max={1}
          step={0.05}
          onChange={(e) => set({ opacity: Number(e.target.value) })}
          format={round2}
        />
      </Field>
      <Field label="Threshold">
        <Slider
          value={l.threshold}
          min={0}
          max={1}
          step={0.01}
          onChange={(e) => set({ threshold: Number(e.target.value) })}
          format={round2}
        />
      </Field>

      <Field label="Gradient">
        <GradientPicker
          value={l.gradientId}
          onChange={(gradientId) => set({ gradientId })}
          extra={carried}
        />
      </Field>
    </Section>
  );
}

const round2 = (v: number) => String(Math.round(v * 100) / 100);
