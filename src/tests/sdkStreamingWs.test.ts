import { StellarFootprintClient } from "../../packages/sdk/src/client";
import { StellarFootprintWsClient } from "../../packages/sdk/src/ws";
import type {
  BatchStreamEvent,
  WsLike,
} from "../../packages/sdk/src/types";

describe("TS SDK SSE & WebSocket clients", () => {
  it("parses chunked SSE frames and ignores : ping comments", async () => {
    const encoder = new TextEncoder();
    const chunks = [
      ": ping\n\nevent: prog",
      'ress\ndata: {"index":0,"total":1,"status":"simulating"}\n\n',
      ': ping\n\nevent: result\ndata: {"index":0,"success":true,"footprint":null,"cost":null}\n\n',
      'event: complete\ndata: {"total":1,"message":"Batch simulation finished"}\n\n',
    ];

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) {
          controller.enqueue(encoder.encode(chunk));
        }
        controller.close();
      },
    });

    const mockFetch: typeof globalThis.fetch = async () =>
      new Response(stream, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });

    const client = new StellarFootprintClient({
      baseURL: "http://localhost:3000/api/v1",
      fetch: mockFetch,
    });

    const events: BatchStreamEvent[] = [];
    for await (const event of client.simulateBatchStream(["AAA"])) {
      events.push(event);
    }

    expect(events).toHaveLength(3);
    expect(events[0]).toEqual({
      type: "progress",
      data: { index: 0, total: 1, status: "simulating" },
    });
    expect(events[1]).toEqual({
      type: "result",
      data: { index: 0, success: true, footprint: null, cost: null },
    });
    expect(events[2]).toEqual({
      type: "complete",
      data: { total: 1, message: "Batch simulation finished" },
    });
  });

  it("handles WebSocket subscribe, correlated simulate, and clean close", async () => {
    const sent: Array<Record<string, unknown>> = [];
    let closed = false;
    let capturedHeaders: Record<string, string> | undefined;

    class MockWebSocket implements WsLike {
      readyState = 1;
      onopen: ((event: unknown) => void) | null = null;
      onclose: ((event: { code?: number; reason?: string }) => void) | null =
        null;
      onerror: ((event: unknown) => void) | null = null;
      onmessage: ((event: { data: unknown }) => void) | null = null;

      constructor(
        _url: string,
        options?: { headers?: Record<string, string> },
      ) {
        capturedHeaders = options?.headers;
        queueMicrotask(() => {
          this.onopen?.({});
        });
      }

      send(raw: string): void {
        const msg = JSON.parse(raw) as Record<string, unknown>;
        sent.push(msg);

        if (msg.action === "subscribe") {
          this.onmessage?.({
            data: JSON.stringify({
              type: "subscribed",
              channel: msg.channel,
            }),
          });
        } else if (msg.action === "simulate") {
          this.onmessage?.({
            data: JSON.stringify({
              type: "simulation_result",
              id: msg.id,
              success: true,
              resourceFee: "2500",
            }),
          });
        }
      }

      close(): void {
        closed = true;
        this.readyState = 3;
        this.onclose?.({ code: 1000, reason: "normal" });
      }
    }

    const wsClient = new StellarFootprintWsClient({
      url: "http://localhost:3000/api/v1",
      apiKey: "test-key",
      reconnect: false,
      WebSocket: MockWebSocket,
    });

    await wsClient.subscribe("network_status");
    const result = await wsClient.simulate("AAA_XDR", { network: "testnet" });
    wsClient.close();

    expect(capturedHeaders).toEqual({ "x-api-key": "test-key" });
    expect(result.success).toBe(true);
    expect(result.resourceFee).toBe("2500");
    expect(sent.some((m) => m.action === "subscribe")).toBe(true);
    expect(sent.some((m) => m.action === "simulate" && Boolean(m.id))).toBe(
      true,
    );
    expect(closed).toBe(true);
  });
});
