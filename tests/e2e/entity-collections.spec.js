/**
 * Couverture e2e de l'ADR-0009 : deux `CzmlDataSource` ont chacune leur manager,
 * et l'application peut relier explicitement `viewer.entities` aux deux. Les
 * assertions portent sur les versions et les requêtes `viewOf()`, jamais sur
 * une durée ni sur le contenu d'une frame.
 */
import { expect, test } from "@playwright/test";

const READY_TIMEOUT = 60000;

async function openBanc(page) {
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto("/tests/e2e/fixtures/entity-collections.html");
  await page.waitForFunction(
    () => window.__collectionsState && window.__collectionsState.ready,
    null,
    { timeout: READY_TIMEOUT },
  );
  const state = await page.evaluate(() => window.__collectionsState.error);
  expect(state).toBeNull();
  return errors;
}

test("deux sources CZML gardent des managers distincts et partagent les occulteurs attachés", async ({
  page,
}) => {
  const errors = await openBanc(page);

  const before = await page.evaluate(() => window.__collections.snapshot());
  expect(before.visualizers).toBe(2);
  expect(before.managersDistinct).toBe(true);
  expect(before.views.length).toBe(2);
  expect(before.views.every((view) => view && !view.occluded)).toBe(true);

  const attached = await page.evaluate(() => {
    window.__collections.attach(0);
    window.__collections.attach(1);
    return window.__collections.snapshot();
  });
  expect(attached.versions[0]).toBeGreaterThan(before.versions[0]);
  expect(attached.versions[1]).toBeGreaterThan(before.versions[1]);
  expect(
    attached.views.every(
      (view) =>
        view && view.occluded && view.kind === "entity" && view.id === "wall",
    ),
  ).toBe(true);

  const detached = await page.evaluate(() => {
    const removed = window.__collections.detach(0);
    return { removed: removed, state: window.__collections.snapshot() };
  });
  expect(detached.removed).toBe(true);
  expect(detached.state.views[0].occluded).toBe(false);
  expect(detached.state.views[1].occluded).toBe(true);

  expect(errors).toEqual([]);
});

test("une collision d’identifiants est refusée sans modifier le registre", async ({
  page,
}) => {
  const errors = await openBanc(page);
  await page.evaluate(() => window.__collections.attach(0));

  const collision = await page.evaluate(() => window.__collections.collision());
  expect(collision.message).toMatch(/identifiant/);
  expect(collision.countAfter).toBe(collision.countBefore);
  expect(errors).toEqual([]);
});
