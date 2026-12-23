import { getCesium } from "../src/cesium.js";
import { OpenViewshed } from "../src/render/OpenViewshed.js";
import { ViewshedGizmo } from "../src/render/ViewshedGizmo.js";

describe("v2.6 Lot 5 — Interactive ViewshedGizmo", () => {
  it("synchronizes parameters, notifies listeners, toggles enabled state, and destroys cleanly", () => {
    const { Cartesian3 } = getCesium();
    const origin = Cartesian3.fromDegrees(6.03, 45.05, 1450);
    const viewshed = new OpenViewshed({
      origin,
      azimuth: 75,
      elevation: -5,
      fovHorizontal: 90,
      maxRange: 3000,
    });

    const events = [];
    const gizmo = new ViewshedGizmo({
      viewshed,
      enabled: true,
      onChange: (state) => events.push(state),
    });

    expect(gizmo.isEnabled()).toBe(true);
    expect(gizmo.getState().azimuth).toBe(75);

    gizmo.setParams({ azimuth: 145, elevation: -12, maxRange: 4500 });
    expect(events.length).toBe(1);
    expect(events[0].azimuth).toBe(145);
    expect(gizmo.getState().maxRange).toBe(4500);

    gizmo.setEnabled(false);
    expect(gizmo.isEnabled()).toBe(false);

    gizmo.destroy();
    expect(gizmo.isDestroyed()).toBe(true);
    viewshed.destroy();
  });
});
