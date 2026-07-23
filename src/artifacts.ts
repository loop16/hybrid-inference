import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { redactSensitiveData } from "./redaction.js";

export class ArtifactStore {
  readonly directory: string;

  constructor(stateDir: string) {
    this.directory = path.join(stateDir, "artifacts");
  }

  async write(value: unknown): Promise<string> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const id = randomUUID();
    await writeFile(path.join(this.directory, `${id}.json`), `${JSON.stringify(redactSensitiveData(value), null, 2)}\n`, { mode: 0o600 });
    return id;
  }

  async readLines(id: string, startLine = 1, endLine = 200): Promise<string> {
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw new Error("Invalid artifact id.");
    if (!Number.isSafeInteger(startLine) || !Number.isSafeInteger(endLine) || startLine < 1 || endLine < startLine) {
      throw new Error("Invalid line range.");
    }
    const text = await readFile(path.join(this.directory, `${id}.json`), "utf8");
    return text.split("\n").slice(startLine - 1, Math.min(endLine, startLine + 399)).join("\n");
  }
}
