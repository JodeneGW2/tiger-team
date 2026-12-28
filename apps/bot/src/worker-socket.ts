import { forwardGatewayEvents, type GatewaySocket } from "@tiger/core/discord-gateway";

export function workerSocket(url: string, transport: typeof fetch): GatewaySocket {
  let upgraded: WorkerWebSocket | null | undefined;
  let closed = false;

  const socket: GatewaySocket = {
    onmessage: null,
    onclose: null,
    onerror: null,
    send(data) { upgraded?.send(data); },
    close(code) {
      closed = true;
      upgraded?.close(code);
    },
  };

  void transport(url.replace(/^wss:/u, "https:"), { headers: { Upgrade: "websocket" } }).then(response => {
    upgraded = response.webSocket;

    if (!upgraded) throw new Error("No WebSocket upgrade");
    upgraded.accept();

    if (closed) {
      upgraded.close(4000);

      return;
    }

    forwardGatewayEvents(upgraded, socket);
  }).catch(() => socket.onerror?.());

  return socket;
}
