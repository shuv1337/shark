import { afterEach, expect, it, vi } from "vitest";
import { api } from "./api";
import { getCookie } from "./auth";

vi.mock("./auth", () => ({
  API_URL: "https://shark.example.test",
  getCookie: vi.fn(() => "session=synthetic"),
}));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it("uses only the session captured at sign-out for the authenticated DELETE", async () => {
  const fetch = vi.fn(async () => Response.json({ ok: true }));
  vi.stubGlobal("fetch", fetch);
  const input = { expoPushToken: "synthetic-expo" };
  await api.unregisterDevice(input, "session=signing-out");
  expect(getCookie).not.toHaveBeenCalled();
  expect(fetch).toHaveBeenCalledExactlyOnceWith("https://shark.example.test/api/devices", {
    method: "DELETE",
    credentials: "omit",
    headers: { "content-type": "application/json", cookie: "session=signing-out" },
    body: JSON.stringify(input),
  });
});

it("sends proof in the POST body without reading or attaching session cookies", async () => {
  const fetch = vi.fn(async () => Response.json({ ok: true }));
  vi.stubGlobal("fetch", fetch);
  const proof = { deviceId: "dev_1", unregisterSecret: "a".repeat(43) };
  await api.unregisterWithProof(proof);
  expect(getCookie).not.toHaveBeenCalled();
  expect(fetch).toHaveBeenCalledExactlyOnceWith(
    "https://shark.example.test/api/devices/unregister",
    {
      method: "POST",
      credentials: "omit",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(proof),
    },
  );
});

it("keeps native authentication on the Apple challenge and deletion requests", async () => {
  const fetch = vi.fn(async () => Response.json({ success: true }));
  vi.stubGlobal("fetch", fetch);
  await api.appleDeleteChallenge();
  const input = { nonce: "a".repeat(64), identityToken: "synthetic.apple.jwt" };
  await api.deleteWithApple(input);
  const init = {
    method: "POST",
    credentials: "omit",
    headers: { "content-type": "application/json", cookie: "session=synthetic" },
  };
  expect(fetch.mock.calls).toEqual([
    ["https://shark.example.test/api/apple-auth/delete-challenge", init],
    [
      "https://shark.example.test/api/apple-auth/delete-account",
      { ...init, body: JSON.stringify(input) },
    ],
  ]);
});
