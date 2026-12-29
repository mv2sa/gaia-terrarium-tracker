const { expect } = require('@playwright/test');

async function holdProfileSave(page, profile, staleEpoch, currentEpoch) {
  const committed = Promise.withResolvers();
  const reply = Promise.withResolvers();
  let puts = 0;
  let denied = false;
  await page.route(`**${profile}`, async route => {
    if (route.request().method() !== 'PUT') return route.fallback();
    puts++;
    expect(route.request().postDataJSON()).toMatchObject({
      context_epoch: puts === 1 ? staleEpoch : currentEpoch,
      story: denied ? 'Private' : 'Draft'
    });
    if (puts === 1) return route.fallback();
    expect(puts).toBe(denied ? 3 : 2);
    if (denied) return route.fulfill({ status: 403, json: {} });
    const response = await route.fetch();
    expect(response.ok()).toBe(true);
    committed.resolve((await response.json()).profile.revision);
    await reply.promise;
    await route.fulfill({ response });
  });

  return {
    async saveWithReplyHeld(save, edit) {
      try {
        await save.click();
        expect(await committed.promise).toBeTruthy();
        await expect(save).toBeDisabled();
        await edit();
      } finally {
        reply.resolve();
      }
    },
    denyNextSave() {
      expect(puts).toBe(2);
      denied = true;
    },
    async expectPersisted(request) {
      const persisted = await request.get(profile);
      expect(persisted.ok()).toBe(true);
      expect((await persisted.json()).profile).toMatchObject({ story: 'Draft', revision: await committed.promise });
      expect(puts).toBe(3);
    }
  };
}

module.exports = { holdProfileSave };
