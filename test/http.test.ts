import { expect, it, vi } from "vitest";

const main = vi.fn();
vi.mock("../src/remote-http", () => ({ main }));

it("starts the remote server with the environment", async () => {
  await import("../src/http");
  expect(main).toHaveBeenCalledWith(process.env);
});
