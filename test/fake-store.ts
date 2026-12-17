import { vi } from "vitest";
import { signFile, type Store } from "../src/remote-store";

export const SECRET = "a".repeat(40);

/** A store whose rows are signed with `SECRET`, as this server would write them. */
export function fakeStore(rows: Record<string, Buffer> = {}) {
  const files = new Map(Object.entries(rows));
  const shas = new Map(
    [...files].map(([path, content]) => [path, signFile(SECRET, path, content)]),
  );
  return {
    files,
    shas,
    all: vi.fn(async () =>
      [...files].map(([path, content]) => ({ path, content, sha256: shas.get(path) ?? "" })),
    ),
    put: vi.fn(async (path: string, content: Buffer, sha256: string) => {
      files.set(path, Buffer.from(content));
      shas.set(path, sha256);
    }),
    remove: vi.fn(async (path: string) => {
      files.delete(path);
      shas.delete(path);
    }),
  } satisfies Store & { files: Map<string, Buffer>; shas: Map<string, string> };
}
