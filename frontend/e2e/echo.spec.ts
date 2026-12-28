import { expect, test } from '@playwright/test';
import { isStopCommand, stripEcho, userSpeech } from '../src/app/echo';

const reply = 'FastAPI is a modern web framework. पायथन एक भाषा है। これは便利なツールです。';

test('echo is rejected in languages with and without spaces', () => {
  for (const echo of ['modern web framework', 'MODERN, web!', 'पायथन एक भाषा है', 'これは便利なツール', '']) {
    expect(userSpeech(echo, reply), echo).toBe('');
  }
});

test('the user is recognised over the reply', () => {
  for (const speech of ['how much does it cost', 'मुझे कीमत बताओ', '値段を教えて']) {
    expect(userSpeech(speech, reply), speech).toBe(speech);
  }
});

test('leading echo is trimmed but a short overlap is kept', () => {
  expect(stripEcho('a modern web framework what about Django', reply)).toBe('what about Django');
  expect(stripEcho('modern web servers', reply)).toBe('modern web servers');
});

test('stop commands', () => {
  expect(isStopCommand('Stop.')).toBe(true);
  expect(isStopCommand('please stop')).toBe(true);
  expect(isStopCommand('how do I stop a running server')).toBe(false);
  expect(userSpeech('stop', 'Press stop to end.')).toBe(''); // The assistant said it.
});
