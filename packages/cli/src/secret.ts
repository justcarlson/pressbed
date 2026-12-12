/**
 * Read one secret line from stdin. On a terminal the key is never echoed and the read ends at Enter.
 * On a pipe the read ends at the first newline or at end of input. Both return at once; neither
 * waits for the stream to close.
 */
export interface SecretInput {
  readonly isTTY?: boolean;
  readonly setRawMode?: (mode: boolean) => unknown;
  readonly setEncoding: (encoding: "utf8") => unknown;
  readonly resume: () => unknown;
  readonly pause: () => unknown;
  /** A pipe socket has `unref`; a terminal does not. */
  readonly unref?: () => unknown;
  readonly on: (event: "data" | "end", listener: (chunk: string) => void) => unknown;
  readonly off: (event: "data" | "end", listener: (chunk: string) => void) => unknown;
}

const CTRL_C = "\u0003";
const CTRL_D = "\u0004";
const BACKSPACE = new Set(["\u007f", "\b"]);

const firstLine = (text: string): string => (text.split("\n")[0] ?? "").trim();

export const readSecretLine = (
  input: SecretInput,
  prompt: string,
  write: (text: string) => void,
  interrupt: () => void,
): Promise<string> =>
  new Promise((resolve) => {
    input.setEncoding("utf8");
    const raw = input.isTTY === true && input.setRawMode !== undefined;
    let buffer = "";
    const finish = (value: string, newline: boolean): void => {
      input.off("data", onData);
      input.off("end", onEnd);
      if (raw) input.setRawMode?.(false);
      input.pause();
      // A pipe that stays open must not keep the process alive after the line is read.
      input.unref?.();
      if (newline) write("\n");
      resolve(value);
    };
    function onEnd(): void {
      finish(firstLine(buffer), false);
    }
    function onData(chunk: string): void {
      if (!raw) {
        buffer += chunk;
        if (buffer.includes("\n")) finish(firstLine(buffer), false);
        return;
      }
      for (const char of chunk) {
        if (char === "\r" || char === "\n" || (char === CTRL_D && buffer === ""))
          return finish(buffer.trim(), true);
        if (char === CTRL_C) {
          finish("", true);
          return interrupt();
        }
        if (BACKSPACE.has(char)) buffer = buffer.slice(0, -1);
        else if (char >= " ") buffer += char;
      }
    }
    if (raw) {
      // Raw mode first: once the prompt shows, nothing the user types is echoed.
      input.setRawMode?.(true);
      write(prompt);
    }
    input.on("data", onData);
    input.on("end", onEnd);
    input.resume();
  });
