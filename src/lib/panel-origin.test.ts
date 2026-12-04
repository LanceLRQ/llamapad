import { expect, it } from "vitest";
import { panelRequestOrigin } from "./panel-origin";

it("keeps the external host and port under default Next URL reconstruction", () => {
  const address = "http://localhost:3000/api/v1/agent/pair";
  expect(panelRequestOrigin(new Request(address, { headers: { host: "panel.test:8080" } }))).toBe("http://panel.test:8080");
  expect(panelRequestOrigin(new Request(address, { headers: { host: "panel.test", "x-forwarded-proto": "https" } }))).toBe("https://panel.test");
  expect(panelRequestOrigin(new Request(address, { headers: { host: "[::1]:8080" } }))).toBe("http://[::1]:8080");
  expect(panelRequestOrigin(new Request(address, { headers: { host: "panel.test:99999" } }))).toBeNull();
});
