import assert from "node:assert/strict";
import { test } from "node:test";
import { workerSocket } from "../src/worker-socket.ts";
import { settle } from "./standby-fixture.ts";

type Listener = (event: { readonly data: string | ArrayBuffer | undefined; readonly code: number }) => void;

class UpgradedSocket {
  accepted = false;
  sent: string[] = [];
  closedWith: number | undefined;
  private readonly listeners = new Map<string, Listener[]>();

  accept(): void { this.accepted = true; }
  send(data: string): void { this.sent.push(data); }
  close(code?: number): void { this.closedWith = code; }
  addEventListener(type: "message", listener: (event: { readonly data: unknown }) => void): void;
  addEventListener(type: "close", listener: (event: { readonly code: number }) => void): void;
  addEventListener(type: "error", listener: () => void): void;

  addEventListener(type: string, listener: Listener): void {
    this.listeners.set(type, [...this.listeners.get(type) ?? [], listener]);
  }

  private emit(type: string, data: string | ArrayBuffer | undefined, code: number): void {
    for (const listener of this.listeners.get(type) ?? []) listener({ data, code });
  }

  message(data: string | ArrayBuffer): void { this.emit("message", data, 0); }
  serverClose(code: number): void { this.emit("close", undefined, code); }
  serverError(): void { this.emit("error", undefined, 0); }
}

function transport(upgraded: UpgradedSocket | null) {
  const calls: { url: string; upgrade: string | null }[] = [];

  const fetcher: typeof fetch = async (input, init) => {
    calls.push({ url: String(input), upgrade: new Headers(init?.headers).get("upgrade") });

    return Object.assign(new Response(null), { webSocket: upgraded });
  };

  return { fetcher, calls };
}

test("the adapter opens the Gateway with an https Upgrade request, accepts the socket, and passes text frames on", async () => {
  const upgraded = new UpgradedSocket();
  const { fetcher, calls } = transport(upgraded);
  const socket = workerSocket("wss://gateway.discord.gg/?v=10&encoding=json", fetcher);
  const received: string[] = [];

  socket.onmessage = event => { received.push(event.data); };

  await settle();
  assert.deepEqual(calls, [{ url: "https://gateway.discord.gg/?v=10&encoding=json", upgrade: "websocket" }]);
  assert.equal(upgraded.accepted, true);
  upgraded.message(JSON.stringify({ op: 10 }));
  assert.deepEqual(received, ['{"op":10}']);
  socket.send("ping");
  assert.deepEqual(upgraded.sent, ["ping"]);
});

test("the adapter reports the close code of the server, and a close or error of its own as a failure", async () => {
  const upgraded = new UpgradedSocket();
  const socket = workerSocket("wss://gateway.discord.gg", transport(upgraded).fetcher);
  const closes: number[] = [];
  let errors = 0;

  socket.onclose = event => { closes.push(event.code); };

  socket.onerror = () => { errors += 1; };

  await settle();
  upgraded.serverClose(4000);
  upgraded.serverError();
  assert.deepEqual(closes, [4000]);
  assert.equal(errors, 1);
  socket.close(4000);
  assert.equal(upgraded.closedWith, 4000, "a close from the client keeps the session resumable");
});

test("a binary frame is refused with the resumable code 4000, never 1000 or 1001", async () => {
  const upgraded = new UpgradedSocket();
  const socket = workerSocket("wss://gateway.discord.gg", transport(upgraded).fetcher);
  const received: string[] = [];

  socket.onmessage = event => { received.push(event.data); };

  await settle();
  upgraded.message(new ArrayBuffer(4));
  assert.deepEqual(received, []);
  assert.equal(upgraded.closedWith, 4000);
});

test("a close before the upgrade ends closes the new socket at once, with 4000", async () => {
  const upgraded = new UpgradedSocket();
  const socket = workerSocket("wss://gateway.discord.gg", transport(upgraded).fetcher);

  socket.close(4000);
  await settle();
  assert.equal(upgraded.accepted, true);
  assert.equal(upgraded.closedWith, 4000);
});

test("a refused upgrade or a failed fetch is an error, not a hang", async () => {
  for (const fetcher of [transport(null).fetcher, (async () => { throw new Error("network"); }) satisfies typeof fetch]) {
    const socket = workerSocket("wss://gateway.discord.gg", fetcher);
    let errors = 0;
    socket.onerror = () => { errors += 1; };

    await settle();
    assert.equal(errors, 1);
  }
});
