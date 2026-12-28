/**
 * Hidden (no-echo) interactive prompt for local-secret's CLI.
 *
 * Ported from local-secret's src/lib/prompt.ts (promptHiddenPassword), which
 * this library generalizes from IMAP passwords to arbitrary secret values.
 */
import * as readline from 'node:readline';
import { PassThrough, type Readable, type Writable } from 'node:stream';

const INPUT_IDLE_MS = 50;
const PASTE_IDLE_MS = 1000;
const ENABLE_PASTE = '\x1b[?2004h';
const DISABLE_PASTE = '\x1b[?2004l';
const PASTE_START = '\x1b[200~';
const PASTE_END = '\x1b[201~';

/** Internal CLI error; never includes the input or an underlying I/O message. */
export class PromptError extends Error {
  constructor(readonly reason: 'SIGINT' | 'EOF' | 'IO' | 'MULTILINE') {
    super(reason === 'SIGINT' ? 'Interactive prompt interrupted.'
      : reason === 'EOF' ? 'Interactive input ended before an answer was submitted.'
      : reason === 'MULTILINE' ? 'Interactive input contains multiple lines. No value was saved. Use lsec set <key> --stdin < file.'
      : 'Interactive prompt failed.');
    this.name = 'PromptError';
  }

  get exitCode(): number {
    return this.reason === 'SIGINT' ? 130 : 1;
  }
}

function promptLine(question: string, input: Readable, output: Writable, hidden: boolean): Promise<string> {
  return new Promise((resolve, reject) => {
    const terminal = input as Readable & { isRaw?: boolean; setRawMode?: (mode: boolean) => unknown };
    const wasRaw = Boolean(terminal.isRaw);
    let rl: readline.Interface | undefined;
    let settled = false;
    let answered = false;
    let finalizing = false;
    let hiddenAnswer: string | undefined;
    let pasteEnabled = false;
    let inPaste = false;
    let sawNewline = false;
    let afterCR = false;
    let multiline = false;
    let interrupt: 'SIGINT' | 'EOF' | undefined;
    let markerPrefix = '';
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    let pendingOutput = 0;
    let pendingOutputErrors = 0;
    let outputFailed = false;
    let streamError: 'none' | 'pending' | 'emitted' = 'none';
    let outputClosed = false;
    // readline also writes cursor controls outside _writeToOutput. Forward
    // through an owned stream so synchronous failures during editing reject
    // the prompt rather than escaping from an input event handler.
    const display = new PassThrough();
    Object.defineProperty(display, 'columns', { get: () => (output as NodeJS.WriteStream).columns });
    function writeOutput(chunk: string | Buffer, onSuccess?: () => void): void {
      pendingOutput++;
      try {
        output.write(chunk, (error) => {
          pendingOutput--;
          if (error) {
            // A Writable can reject several buffered writes with its one stream error.
            if (error !== output.errored) pendingOutputErrors++;
            else if (streamError === 'none') streamError = 'pending';
            failOutput();
          } else {
            onSuccess?.();
          }
          releaseOutputErrorListener();
        });
      } catch {
        pendingOutput--;
        failOutput();
      }
    }
    function forwardOutput(chunk: Buffer): void {
      if (!settled && !outputFailed) writeOutput(chunk);
    }
    display.on('data', forwardOutput);
    const onResize = () => display.emit('resize');
    // Construction can throw after readline attaches listeners but before it
    // returns an interface. Track only those additions so cleanup still works.
    const tracked = [
      ...['error', 'end', 'keypress'].map((event) => ({ stream: input, event })),
      { stream: display, event: 'resize' },
    ].map(({ stream, event }) => ({
      stream, event, before: stream.listeners(event), added: [] as ReturnType<Readable['listeners']>,
    }));

    function finish(error?: PromptError, answer?: string): void {
      if (settled) return;
      settled = true;
      clearTimeout(idleTimer);
      disablePaste();
      try {
        rl?.close();
      } catch {
        error = new PromptError('IO');
      } finally {
        try {
          if (terminal.setRawMode && Boolean(terminal.isRaw) !== wasRaw) terminal.setRawMode(wasRaw);
        } catch {
          error = new PromptError('IO');
        }
        for (const { stream, event, added } of tracked) {
          for (const listener of added) stream.removeListener(event, listener as (...args: unknown[]) => void);
        }
        input.removeListener('end', onEnd);
        input.removeListener('close', onEnd);
        input.removeListener('error', onError);
        input.removeListener('data', onHiddenData);
        releaseOutputErrorListener();
        output.removeListener('finish', failOutput);
        output.removeListener('resize', onResize);
        rl?.removeListener('error', onError);
        rl?.removeListener('SIGINT', onInterrupt);
        rl?.removeListener('close', onEnd);
        display.removeListener('data', forwardOutput);
        display.destroy();
      }
      if (error) reject(error);
      else resolve(answer!);
    }

    function onEnd(): void {
      if (hidden && !finalizing) completeHidden();
      else if (!answered) finish(new PromptError('EOF'));
    }
    function onInterrupt(): void {
      if (!answered) finish(new PromptError('SIGINT'));
    }
    function onError(): void {
      finish(new PromptError('IO'));
    }
    function failOutput(): void {
      outputFailed = true;
      if (hidden && !settled && !finalizing && (drainPending() || markerPrefix)) {
        detachKeypress();
        restartIdleTimer();
      } else {
        onError();
      }
    }
    function disablePaste(): void {
      if (!pasteEnabled) return;
      pasteEnabled = false;
      if (outputFailed || output.errored || output.destroyed || output.writableEnded) return;
      writeOutput(DISABLE_PASTE);
    }
    function completeHidden(): void {
      if (settled || finalizing) return;
      finalizing = true;
      if (outputFailed) {
        finish(new PromptError('IO'));
      } else if (interrupt) {
        finish(new PromptError(interrupt));
      } else if (multiline || (sawNewline && markerPrefix)) {
        finish(new PromptError('MULTILINE'));
      } else if (inPaste || hiddenAnswer === undefined) {
        finish(new PromptError('EOF'));
      } else {
        const answer = hiddenAnswer;
        disablePaste();
        if (!settled) writeOutput('\n', () => finish(undefined, answer));
      }
    }
    function drainPending(): boolean {
      return inPaste || sawNewline || interrupt !== undefined;
    }
    function detachKeypress(): void {
      for (const { event, added } of tracked) {
        if (event === 'keypress') {
          for (const listener of added) input.removeListener(event, listener as (...args: unknown[]) => void);
        }
      }
    }
    function restartIdleTimer(): void {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(onInputIdle, inPaste || markerPrefix ? PASTE_IDLE_MS : INPUT_IDLE_MS);
    }
    function onInputIdle(): void {
      // Readline does not submit on Escape followed by Enter, so keep waiting.
      if (hiddenAnswer === undefined && !inPaste && !multiline && !markerPrefix && !interrupt && !outputFailed) {
        sawNewline = false;
        afterCR = false;
      } else {
        completeHidden();
      }
    }
    function onHiddenData(chunk: Buffer | string): void {
      if (settled || finalizing) return;
      const bytes = markerPrefix + chunk.toString();
      const escape = bytes.lastIndexOf('\x1b');
      markerPrefix = escape < 0 ? '' : bytes.slice(escape);
      if (markerPrefix.length >= PASTE_END.length ||
          (!PASTE_START.startsWith(markerPrefix) && !PASTE_END.startsWith(markerPrefix))) {
        markerPrefix = '';
      }
      // Readline emits an answer at the first break. The terminal bytes still
      // determine whether it was a trailing break or the start of another line.
      for (const [token] of bytes.slice(0, bytes.length - markerPrefix.length).matchAll(/\x1b\[20[01]~|[\r\n]|[^\x1b\r\n]+|\x1b/g)) {
        if (token === PASTE_START) {
          inPaste = true;
          multiline ||= sawNewline;
        } else if (token === PASTE_END && inPaste) {
          inPaste = false;
        } else if (sawNewline && !(afterCR && token === '\n')) {
          multiline = true;
        } else if (token === '\r' || token === '\n') {
          sawNewline = true;
        } else if (!inPaste && token.includes('\x03')) {
          onInterrupt();
          return;
        } else if (inPaste && !interrupt) {
          const control = /[\x03\x04\x1a]/.exec(token);
          if (control) interrupt = control[0] === '\x03' ? 'SIGINT' : 'EOF';
        }
        afterCR = token === '\r';
      }
      // Readline could close or suspend on a later control key, leaving the rest to the shell.
      if (multiline || interrupt) detachKeypress();
      clearTimeout(idleTimer);
      if (drainPending() || outputFailed) restartIdleTimer();
    }
    function releaseOutputErrorListener(): void {
      // Cancellation can finish before an earlier write fails. Keep the error
      // handler until all write callbacks AND any subsequent error event run.
      const outputDrained = pendingOutput === 0 && pendingOutputErrors === 0 && streamError !== 'pending';
      if (settled && (outputClosed || outputDrained)) {
        output.removeListener('error', onOutputError);
        output.removeListener('close', onOutputClose);
      }
    }
    function onOutputError(error: Error): void {
      if (error === output.errored) streamError = 'emitted';
      else if (pendingOutputErrors > 0) pendingOutputErrors--;
      failOutput();
      releaseOutputErrorListener();
    }
    function onOutputClose(): void {
      outputClosed = true;
      failOutput();
      releaseOutputErrorListener();
    }

    // Run before readline's EOF handler, which can emit an unterminated line
    // as an answer. Only Enter submits a secret or a destructive confirmation.
    input.on('end', onEnd);
    input.on('close', onEnd);
    output.on('error', onOutputError);
    output.on('close', onOutputClose);
    output.on('finish', failOutput);
    output.on('resize', onResize);
    try {
      if (input.readableEnded || input.destroyed) {
        onEnd();
        return;
      }
      if (output.errored || output.destroyed || output.writableEnded) {
        failOutput();
        return;
      }
      try {
        rl = readline.createInterface({
          input, output: display, terminal: true,
          // A shorter wait would turn a slowly split paste marker into part of the answer.
          ...(hidden && { escapeCodeTimeout: PASTE_IDLE_MS }),
        });
      } finally {
        for (const entry of tracked) {
          entry.added = entry.stream.listeners(entry.event).filter((listener) =>
            !entry.before.includes(listener) && listener !== onEnd && listener !== onError);
        }
      }
      rl.on('error', onError);
      rl.on('SIGINT', onInterrupt);
      rl.on('close', onEnd);
      // readline must receive the stream error before our cleanup removes its
      // error listener; EventEmitter may already be dispatching both handlers.
      input.on('error', onError);
      if (hidden) {
        const rlAny = rl as unknown as { _writeToOutput: (s: string) => void };
        // Line refresh erases the prompt before this hook runs. Re-emit only
        // the question, swallowing both the partial line and typed characters.
        rlAny._writeToOutput = (str) => {
          if (str.startsWith(question)) display.write(question);
        };
        input.prependListener('data', onHiddenData);
        pasteEnabled = true;
        writeOutput(ENABLE_PASTE);
      }
      if (settled) return;
      rl.question(question, (answer) => {
        if (settled || answered) return;
        answered = true;
        if (hidden) {
          hiddenAnswer = answer;
          // Keep consuming bytes without letting pasted control keys close
          // readline or edit the submitted answer while we drain the input.
          detachKeypress();
        } else {
          // Wait for pending question and echo writes before accepting.
          writeOutput('', () => finish(undefined, answer));
        }
      });
    } catch {
      onError();
    }
  });
}

/**
 * Prompts the user for a line of input on `input`/`output` without echoing
 * the typed characters back (suitable for secret values entered at a
 * terminal). Resolves with the entered line (without its trailing newline).
 */
export function promptHiddenPassword(
  question: string,
  input: Readable = process.stdin,
  output: Writable = process.stdout
): Promise<string> {
  return promptLine(question, input, output, true);
}

/**
 * Prompts the user with a y/N confirmation on `input`/`output`, echoing the
 * typed characters normally. Resolves `true` only for an answer starting
 * with `y`/`Y` (matching the conventional "default no" y/N phrasing);
 * anything else (including an empty answer) resolves `false`.
 */
export function promptConfirm(
  question: string,
  input: Readable = process.stdin,
  output: Writable = process.stdout
): Promise<boolean> {
  return promptLine(question, input, output, false).then((answer) => /^y/i.test(answer.trim()));
}
