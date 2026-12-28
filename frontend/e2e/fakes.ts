/**
 * Stand-ins for the backend and the browser's speech recognition, so the tests
 * need no API key, microphone or running backend. Audio playback is real.
 */
import { expect, type Page, type WebSocketRoute } from '@playwright/test';

type Sent = { type: string; text?: string; generationId?: number };

/** A silent WAV of the given length, base64-encoded like the server's audio. */
function silence(seconds: number): string {
  const samples = Math.floor(8000 * seconds);
  const wav = Buffer.alloc(44 + samples * 2);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(36 + samples * 2, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20); // PCM
  wav.writeUInt16LE(1, 22); // mono
  wav.writeUInt32LE(8000, 24);
  wav.writeUInt32LE(16000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(samples * 2, 40);
  return wav.toString('base64');
}

export class FakeApp {
  sent: Sent[] = [];
  dialogs: string[] = [];
  pageErrors: string[] = [];
  private socket?: WebSocketRoute;

  constructor(readonly page: Page) {}

  async open(pdfs: object[] = []) {
    this.page.on('pageerror', (error) => this.pageErrors.push(error.message));
    this.page.on('dialog', (dialog) => {
      this.dialogs.push(dialog.message());
      void dialog.accept();
    });
    // Catch-all first: nothing may reach a real backend. Later routes win.
    await this.page.route('**/api/**', (route) => route.fulfill({ status: 404, json: {} }));
    await this.page.route('**/api/pdfs/list', (route) => route.fulfill({ json: pdfs }));
    await this.page.routeWebSocket(/\/ws\/chat\//, (socket) => {
      this.socket = socket;
      socket.onMessage((message) => {
        const data = JSON.parse(String(message)) as Sent;
        this.sent.push(data);
        if (data.type === 'clear-memory') this.send({ type: 'memory-cleared' });
      });
    });
    await this.page.addInitScript(() => {
      const w = window as unknown as Record<string, unknown>;
      w.__mic = null;
      class FakeRecognition {
        onstart: (() => void) | null = null;
        onend: (() => void) | null = null;
        onresult: ((event: unknown) => void) | null = null;
        start() {
          w.__mic = this;
          setTimeout(() => this.onstart?.(), 0);
        }
        stop() {
          if (w.__mic === this) w.__mic = null;
          setTimeout(() => this.onend?.(), 0);
        }
      }
      w.SpeechRecognition = w.webkitSpeechRecognition = FakeRecognition;
    });
    await this.page.goto('/');
  }

  async start() {
    await this.page.getByRole('button', { name: 'Start Conversation' }).click();
    await this.expectMic(true);
  }

  send(message: object) {
    this.socket!.send(JSON.stringify(message));
  }

  text(text: string, generationId: number) {
    this.send({ type: 'llm-chunk', text, generationId });
  }

  audio(seconds: number, generationId: number) {
    this.send({ type: 'audio-chunk', audio: silence(seconds), generationId });
  }

  complete(generationId: number) {
    this.send({ type: 'response-complete', generationId });
  }

  queries() {
    return this.sent.filter((m) => m.type === 'text-query');
  }

  /** Type a question and return the request number the app gave it. */
  async ask(question: string): Promise<number> {
    const before = this.queries().length;
    const box = this.page.getByPlaceholder('Type a question manually...');
    await box.fill(question);
    await box.press('Enter'); // The debug panel can cover the Send button.
    await expect.poll(() => this.queries().length).toBe(before + 1);
    return this.queries()[before].generationId!;
  }

  /** Simulate what the browser's speech recognition hears through the mic. */
  async hear(transcript: string, isFinal = true) {
    await this.page.evaluate(([transcript, isFinal]) => {
      const mic = (window as unknown as { __mic: { onresult: (e: unknown) => void } }).__mic;
      mic.onresult({ resultIndex: 0, results: [{ isFinal, 0: { transcript } }] });
    }, [transcript, isFinal] as const);
  }

  /** The browser ends a recognition session on its own now and then. */
  async endRecognition() {
    await this.page.evaluate(() => {
      (window as unknown as { __mic: { stop: () => void } }).__mic.stop();
    });
  }

  interrupts() {
    return this.sent.filter((m) => m.type === 'interrupt').length;
  }

  micIsOpen(): Promise<boolean> {
    return this.page.evaluate(() => (window as unknown as { __mic: unknown }).__mic !== null);
  }

  async expectMic(open: boolean) {
    await expect.poll(() => this.micIsOpen()).toBe(open);
  }
}
