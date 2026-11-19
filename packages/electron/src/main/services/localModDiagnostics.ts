import { open } from "node:fs/promises";
import { stripVTControlCharacters } from "node:util";
import type { ModLogTail } from "../../shared/localMods";

/** Read only the bounded end of the app-owned log, never a renderer-supplied path. */
export async function readLocalModLog(
  path: string,
  requestId: string
): Promise<ModLogTail> {
  let file;
  try {
    file = await open(path, "r");
    const stat = await file.stat();
    const size = Math.min(stat.size, 64 * 1024);
    const buffer = Buffer.alloc(size);
    const { bytesRead } = await file.read(buffer, 0, size, stat.size - size);
    let text = buffer.subarray(0, bytesRead).toString("utf8");
    if (stat.size > size) text = text.slice(text.indexOf("\n") + 1);
    const lines = text.replace(/\r\n/g, "\n").split("\n");
    if (lines.at(-1) === "") lines.pop();
    return {
      requestId,
      text: stripVTControlCharacters(lines.slice(-200).join("\n")).replace(
        /[\x00-\x08\x0b-\x1f\x7f]/g,
        ""
      ),
      truncated: stat.size > size || lines.length > 200,
      version: `${stat.size}:${stat.mtimeMs}`,
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      return { requestId, text: "", truncated: false, version: "missing" };
    throw error;
  } finally {
    await file?.close();
  }
}
