import { expect, test } from '@playwright/test';
import { FakeApp } from './fakes';

let app: FakeApp;

test.beforeEach(async ({ page }) => {
  app = new FakeApp(page);
  await app.open();
  await app.start();
});

test.afterEach(() => {
  expect(app.pageErrors).toEqual([]);
});

test('a spoken question is sent and the answer is shown', async ({ page }) => {
  await app.hear('what is FastAPI');
  await expect.poll(() => app.queries()).toEqual([
    { type: 'text-query', text: 'what is FastAPI', generationId: 1 },
  ]);
  app.text('A **web** framework.', 1);
  app.complete(1);
  await expect(page.locator('strong', { hasText: 'web' })).toBeVisible();
  await app.expectMic(true);
});

const REPLY = 'FastAPI is a modern web framework for building APIs with Python. ';

/** Get an answer that is on screen and being spoken aloud. */
async function startAnswer(seconds = 8) {
  const id = await app.ask('what is it');
  app.text(REPLY, id);
  app.audio(seconds, id);
  await expect(app.page.getByText('AI is speaking...')).toBeVisible();
  await app.page.waitForTimeout(200); // Let the audio start.
  return id;
}

test('the mic stays open while the assistant speaks', async () => {
  await startAnswer();
  expect(await app.micIsOpen()).toBe(true);
});

test('there is no manual interrupt button', async ({ page }) => {
  await startAnswer();
  await expect(page.getByRole('button', { name: 'Interrupt' })).toHaveCount(0);
});

test('the assistant hearing itself does not interrupt it', async ({ page }) => {
  await startAnswer();
  await app.hear('modern web', false);
  await app.hear('FastAPI is a modern web framework for building APIs');
  await app.hear('FastAPI is a modern wet framework'); // One misheard word.
  await app.hear('um'); // Noise.
  await page.waitForTimeout(300);
  expect(app.interrupts()).toBe(0);
  expect(app.queries()).toHaveLength(1);
  await expect(page.getByText('(Interrupted)')).toHaveCount(0);
  await expect(page.getByText('You (speaking)')).toHaveCount(0);
});

test('talking over the assistant stops it and asks the new question', async ({ page }) => {
  const id = await startAnswer();
  await app.hear('how do I', false);
  await expect.poll(() => app.interrupts()).toBe(1);
  await expect(page.getByText('(Interrupted)')).toBeVisible();
  await app.hear('how do I install it');
  await expect.poll(() => app.queries().at(-1)?.text).toBe('how do I install it');
  expect(app.interrupts()).toBe(1);
  app.text('STALE', id); // Late output of the interrupted answer.
  app.audio(5, id);
  await page.waitForTimeout(300);
  await expect(page.getByText('STALE')).toHaveCount(0);
});

test('echo merged in front of the user\'s words is trimmed off', async () => {
  await startAnswer();
  await app.hear('a modern web framework how do I install it');
  await expect.poll(() => app.queries().at(-1)?.text).toBe('how do I install it');
});

for (const command of ['stop', 'wait', 'रुको']) {
  test(`saying "${command}" silences the assistant without asking anything`, async ({ page }) => {
    await startAnswer();
    await app.hear(command);
    await expect.poll(() => app.interrupts()).toBe(1);
    await expect(page.getByText('Listening...')).toBeVisible();
    expect(app.queries()).toHaveLength(1);
  });
}

test('speaking while it is still thinking replaces the question', async () => {
  const first = await app.ask('first question');
  await app.hear('actually tell me about pricing');
  await expect.poll(() => app.queries().at(-1)?.text).toBe('actually tell me about pricing');
  expect(app.interrupts()).toBe(1);
  expect(app.queries().at(-1)!.generationId).toBeGreaterThan(first);
});

test('the tail of the reply heard just after playback is ignored', async ({ page }) => {
  const id = await startAnswer(0.5);
  app.complete(id);
  await expect(page.getByText('Listening...')).toBeVisible();
  await app.hear('APIs with Python');
  await page.waitForTimeout(300);
  expect(app.queries()).toHaveLength(1);
});

test('a short reply-like question is accepted once the echo has passed', async ({ page }) => {
  const id = await startAnswer(0.3);
  app.complete(id);
  await page.waitForTimeout(2200);
  await app.hear('web framework');
  await expect.poll(() => app.queries().at(-1)?.text).toBe('web framework');
});

test('listening resumes, with no stale bubble, when recognition ends by itself', async ({ page }) => {
  const id = await startAnswer(0.3);
  await app.hear('how do I', false);
  await expect(page.getByText('You (speaking)')).toBeVisible();
  await app.endRecognition();
  await expect(page.getByText('You (speaking)')).toHaveCount(0);
  await app.expectMic(true);
  app.complete(id);
});

test('a typed follow-up discards late output of the previous answer', async ({ page }) => {
  const first = await app.ask('one');
  app.text('OLD-START', first);
  await expect(page.getByText('OLD-START')).toBeVisible();
  const second = await app.ask('two');
  expect(second).toBeGreaterThan(first);
  app.text('STALE', first);
  app.text('FRESH', second);
  await expect(page.getByText('FRESH', { exact: true })).toBeVisible();
  await expect(page.getByText('STALE')).toHaveCount(0);
});

test('a server error is reported and listening continues', async () => {
  const id = await app.ask('one');
  app.send({ type: 'error', message: 'model unavailable', generationId: id });
  await expect.poll(() => app.dialogs).toEqual(['Server Error: model unavailable']);
  await app.expectMic(true);
});

test('Clear History empties the transcript', async ({ page }) => {
  const id = await app.ask('remember me');
  app.text('OK', id);
  app.complete(id);
  await page.getByRole('button', { name: 'Clear History' }).click();
  await expect(page.getByText('remember me')).toHaveCount(0);
  expect(app.sent.at(-1)?.type).toBe('clear-memory');
});

test('End Conversation closes the mic and disables typing', async ({ page }) => {
  await page.getByRole('button', { name: 'End Conversation' }).click();
  await app.expectMic(false);
  await expect(page.getByPlaceholder('Start conversation to type...')).toBeDisabled();
});

for (const [name, reply] of [
  ['a space before the language', '``` python\nprint(1)\n```'],
  ['words after the language', '```python title\nprint(1)\n```'],
  ['code on the same line', '```print(1)```'],
]) {
  test(`a code fence with ${name} does not freeze the page`, async ({ page }) => {
    test.setTimeout(15_000);
    const id = await app.ask('code');
    app.text(reply, id);
    app.complete(id);
    await expect(page.getByText('print(1)')).toBeVisible({ timeout: 5_000 });
  });
}
