import { createHash, randomBytes } from 'node:crypto';
import { expect, test } from '@playwright/test';
import {
  buildServer,
  InMemoryBotsRepository,
  parseServerEnv,
} from '@bots/server/testing';

test('served share page runs inline scripts, resolves window.botsState.ready() with frozen snapshot, and rejects patch()', async ({
  page,
}) => {
  const repository = new InMemoryBotsRepository();
  const env = parseServerEnv({
    NODE_ENV: 'test',
    SESSION_SECRET: 'test-session-secret-0123456789abcdef',
    PORT: '0',
    ENABLE_DEV_LOGIN: 'true',
  });
  const ctx = await buildServer({ env, repository });

  try {
    const { user, defaultBot } = await repository.createUserWithDefaultBot({
      email: 'share-pw@bots.local',
      passwordHash: 'hash',
      displayName: 'Share PW',
    });
    const artifact = await repository.createArtifact({
      userId: user.id,
      title: 'PW Share Test',
      kind: 'html',
      content: `<!DOCTYPE html>
<html>
  <body>
    <div id="status">booting</div>
    <div id="write-result">pending</div>
    <script>
      window.botsState.ready().then(function (snap) {
        document.getElementById('status').textContent =
          snap.state.label + ':' + snap.version + ':' + window.botsState.mode;
        return window.botsState.patch({ label: 'hacked' });
      }).then(
        function () {
          document.getElementById('write-result').textContent = 'ALLOWED';
        },
        function (err) {
          document.getElementById('write-result').textContent = 'REJECTED:' + (err && err.message);
        }
      );
    </script>
  </body>
</html>`,
      authorBotId: defaultBot.id,
    });
    await repository.patchArtifactState({
      userId: user.id,
      artifactId: artifact.artifact.id,
      patch: { label: 'frozen' },
      updatedBy: user.id,
    });

    const token = `shr_${randomBytes(24).toString('base64url')}`;
    const tokenHash = createHash('sha256').update(token).digest('hex');
    const share = await repository.createOrReplaceShare({
      userId: user.id,
      artifactId: artifact.artifact.id,
      tokenHash,
      tokenPrefix: token.slice(0, 12),
    });
    expect(share.status).toBe('ok');

    const address = await ctx.app.listen({ port: 0, host: '127.0.0.1' });
    await page.goto(`${address}/api/shared/artifacts/${token}`);

    const frame = page.frameLocator('iframe');
    await expect(frame.locator('#status')).toHaveText('frozen:1:readonly');
    await expect(frame.locator('#write-result')).toContainText('REJECTED:');
  } finally {
    await ctx.app.close();
  }
});
