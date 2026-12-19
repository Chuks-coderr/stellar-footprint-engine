import { sanitizeRpcError } from "../rpcErrorSanitizer";

describe("sanitizeRpcError", () => {
  // Known pattern mappings
  it("maps contract not found error", () => {
    expect(sanitizeRpcError("no such contract on ledger")).toEqual({
      message: "Contract not found on the specified network.",
    });
  });

  it("maps invalid XDR error", () => {
    expect(sanitizeRpcError("failed to decode transaction XDR")).toEqual({
      message: "Invalid transaction XDR provided.",
    });
  });

  it("maps insufficient balance error", () => {
    expect(sanitizeRpcError("account not found in ledger")).toEqual({
      message: "Source account not found or has insufficient balance.",
    });
  });

  // Resource limit error fixtures
  describe("Resource Limit Exceeded errors (RESOURCE_LIMIT_EXCEEDED)", () => {
    it("identifies CPU instructions limit overage and provides remediation", () => {
      const fixtures = [
        "Resource limit exceeded: cpu_instructions > 100000000",
        "exceeded instructions limit",
        "cpu_instructions limit of 100000000 exceeded",
        "exceeded cpu limit",
      ];

      for (const raw of fixtures) {
        const result = sanitizeRpcError(raw);
        expect(result).toEqual({
          message: "Transaction exceeded CPU instruction limit.",
          remediation:
            "Consider splitting the operation into multiple transactions or optimizing loops.",
          resourceExceeded: "cpu_instructions",
        });
      }
    });

    it("identifies memory bytes limit overage and provides remediation", () => {
      const fixtures = [
        "Resource limit exceeded: memory_bytes > 40000000",
        "exceeded memory limit",
        "memory_bytes limit of 40000000 exceeded",
      ];

      for (const raw of fixtures) {
        const result = sanitizeRpcError(raw);
        expect(result).toEqual({
          message: "Transaction exceeded memory limit.",
          remediation:
            "Reduce the contract's memory footprint by minimizing data structures or splitting operations.",
          resourceExceeded: "memory_bytes",
        });
      }
    });

    it("identifies footprint entries limit overage and provides remediation", () => {
      const fixtures = [
        "Resource limit exceeded: footprint_entries > 100",
        "exceeded footprint_entries limit",
        "footprint_entries limit of 100 exceeded",
      ];

      for (const raw of fixtures) {
        const result = sanitizeRpcError(raw);
        expect(result).toEqual({
          message: "Transaction exceeded footprint entry limit.",
          remediation:
            "Reduce the number of ledger keys accessed in a single transaction or split into multiple transactions.",
          resourceExceeded: "footprint_entries",
        });
      }
    });
  });

  it("maps host/wasm error", () => {
    expect(sanitizeRpcError("wasm trap: unreachable")).toEqual({
      message: "Contract execution failed during simulation.",
    });
  });

  it("maps network timeout error", () => {
    expect(sanitizeRpcError("ECONNREFUSED")).toEqual({
      message: "RPC network error. Please try again.",
    });
  });

  // Stack trace stripping
  it("strips stack traces from error strings", () => {
    const raw =
      "Something went wrong\n    at Object.<anonymous> (/app/src/services/simulator.ts:42:10)\n    at processTicksAndRejections (node:internal/process/task_queues:95:5)";
    const result = sanitizeRpcError(raw);
    expect(result.message).not.toContain("at Object");
    expect(result.message).not.toContain("simulator.ts");
  });

  // Internal URL stripping
  it("strips internal RPC provider URLs", () => {
    const raw =
      "Request failed: https://mainnet.stellar.validationcloud.io/v1/SECRETAPIKEY123456789";
    const result = sanitizeRpcError(raw);
    expect(result.message).not.toContain("validationcloud.io");
    expect(result.message).not.toContain("SECRETAPIKEY");
  });

  // File path stripping
  it("strips Unix file paths", () => {
    const raw = "Error loading /etc/stellar/config.json: permission denied";
    const result = sanitizeRpcError(raw);
    expect(result.message).not.toContain("/etc/stellar/config.json");
  });

  // Provider identifier stripping
  it("strips provider-specific API key identifiers in URL paths", () => {
    const raw = "Failed at /v1/abcdefghijklmnopqrstuvwxyz123456";
    const result = sanitizeRpcError(raw);
    expect(result.message).not.toContain("abcdefghijklmnopqrstuvwxyz123456");
  });

  // Actionable fallback
  it("returns a non-empty fallback for unknown errors", () => {
    const result = sanitizeRpcError("some unknown rpc error");
    expect(result.message.length).toBeGreaterThan(0);
  });

  // Diverse RPC error shape matrix (#100)
  describe("error shape matrix", () => {
    it("handles standard Soroban JSON-RPC error with code and message", () => {
      const jsonRpcError = {
        jsonrpc: "2.0",
        id: 1,
        error: {
          code: -32602,
          message: "failed to decode transaction XDR",
        },
      };
      expect(sanitizeRpcError(jsonRpcError)).toEqual({
        message: "Invalid transaction XDR provided.",
      });
      expect(sanitizeRpcError(JSON.stringify(jsonRpcError))).toEqual({
        message: "Invalid transaction XDR provided.",
      });
    });

    it("handles raw HTML error page from Cloudflare proxy without leaking markup", () => {
      const htmlPage = `<!DOCTYPE html>
<html>
  <head><title>502 Bad Gateway | Cloudflare</title></head>
  <body><h1>502 Bad Gateway</h1><p>Ray ID: 8a1b2c3d4e5f</p></body>
</html>`;
      const result = sanitizeRpcError(htmlPage);
      expect(result).toEqual({
        message: "RPC service returned an unexpected error. Please try again.",
      });
      expect(result.message).not.toContain("<html");
      expect(result.message).not.toContain("Cloudflare");
    });

    it("handles Axios network timeout error (ETIMEDOUT)", () => {
      const axiosTimeout = {
        isAxiosError: true,
        code: "ETIMEDOUT",
        message: "timeout of 10000ms exceeded",
        config: {
          url: "https://internal-rpc.example.com/v1/secretkey1234567890",
        },
      };
      const result = sanitizeRpcError(axiosTimeout);
      expect(result).toEqual({
        message: "RPC network error. Please try again.",
      });
      expect(result.message).not.toContain("internal-rpc");
    });

    it("handles Stellar Core host panic error with nested diagnostic events", () => {
      const hostPanic = {
        error: {
          code: -32000,
          message:
            "HostError: Error(Contract, #1) - panicked at 'explicit panic' in /usr/src/soroban-env-host/src/vm.rs:120",
          diagnosticEvents: [
            {
              event: {
                type: "diagnostic",
                contractId:
                  "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM",
                topics: ["fn_call"],
              },
            },
          ],
        },
      };
      const result = sanitizeRpcError(hostPanic);
      expect(result).toEqual({
        message: "Contract execution failed during simulation.",
      });
      expect(result.message).not.toContain("soroban-env-host");
      expect(result.message).not.toContain("diagnosticEvents");
    });

    it("handles malformed error object missing message property", () => {
      expect(sanitizeRpcError({})).toEqual({
        message: "An unexpected RPC error occurred.",
      });
      expect(sanitizeRpcError({ status: 500 })).toEqual({
        message: "An unexpected RPC error occurred.",
      });
      expect(sanitizeRpcError(null)).toEqual({
        message: "An unexpected RPC error occurred.",
      });
      expect(sanitizeRpcError(undefined)).toEqual({
        message: "An unexpected RPC error occurred.",
      });
    });
  });

  // Security & cycle guard (#334)
  describe("URL credential/port/query, IP scrubbing, and cycle guard (#334)", () => {
    it("strips full URL including credentials, host, IP, port, path, and query string", () => {
      const raw = "https://user:pass@10.0.0.5:8000/v1/abc?key=secret";
      const result = sanitizeRpcError(raw);
      expect(result.message).not.toContain("user");
      expect(result.message).not.toContain("pass");
      expect(result.message).not.toContain("10.0.0.5");
      expect(result.message).not.toContain("8000");
      expect(result.message).not.toContain("abc");
      expect(result.message).not.toContain("key=secret");
      expect(result.message).toBe("An unexpected RPC error occurred.");
    });

    it("scrubs standalone IPv4 and IPv6 addresses", () => {
      const v4 = sanitizeRpcError("Failed connecting to 192.168.1.42:8080");
      expect(v4.message).not.toContain("192.168.1.42");
      expect(v4.message).not.toContain("8080");

      const v6 = sanitizeRpcError("Failed connecting to [fe80::1]:9000");
      expect(v6.message).not.toContain("fe80::1");
      expect(v6.message).not.toContain("9000");
    });

    it("caps unrecognized fallback messages", () => {
      const longMsg = "x".repeat(500);
      const result = sanitizeRpcError(longMsg);
      expect(result.message.length).toBeLessThanOrEqual(203);
    });

    it("handles circular error objects without throwing RangeError", () => {
      const circular: Record<string, unknown> = {};
      circular.error = circular;
      expect(() => sanitizeRpcError(circular)).not.toThrow();
      expect(sanitizeRpcError(circular)).toEqual({
        message: "An unexpected RPC error occurred.",
      });

      const axiosCircular: Record<string, unknown> = { response: {} };
      (axiosCircular.response as Record<string, unknown>).data = axiosCircular;
      expect(() => sanitizeRpcError(axiosCircular)).not.toThrow();
      expect(sanitizeRpcError(axiosCircular)).toEqual({
        message: "An unexpected RPC error occurred.",
      });
    });
  });
});
