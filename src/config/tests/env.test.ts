import {
  EnvSchema,
  compileOriginPattern,
  parseCorsOrigins,
  getCorsConfig,
  validateEnv,
  resolveAllowCacheFallback,
  parseApiKeysConfig,
} from "../env";
import { logger } from "../../utils/logger";

describe("env config", () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe("EnvSchema", () => {
    it("applies default values for an empty environment", () => {
      const parsed = EnvSchema.parse({});
      expect(parsed.NETWORK).toBe("testnet");
      expect(parsed.PORT).toBe(3000);
      expect(parsed.NODE_ENV).toBe("development");
      expect(parsed.CACHE_COMPRESSION_ENABLED).toBe(true);
      expect(parsed.ENABLE_CACHE_WARMING).toBe(false);
      expect(parsed.ALLOW_CACHE_FALLBACK).toBeUndefined();
      expect(parsed.CORS_ALLOW_CREDENTIALS).toBe(false);
      expect(parsed.CORS_ALLOW_AUTHORIZATION_HEADER).toBe(false);
    });

    it("coerces numeric and boolean string values", () => {
      const parsed = EnvSchema.parse({
        PORT: "8080",
        CACHE_COMPRESSION_ENABLED: "false",
        ENABLE_CACHE_WARMING: "true",
        ALLOW_CACHE_FALLBACK: "false",
        CORS_ALLOW_CREDENTIALS: "true",
        CORS_ALLOW_AUTHORIZATION_HEADER: "true",
      });

      expect(parsed.PORT).toBe(8080);
      expect(parsed.CACHE_COMPRESSION_ENABLED).toBe(false);
      expect(parsed.ENABLE_CACHE_WARMING).toBe(true);
      expect(parsed.ALLOW_CACHE_FALLBACK).toBe(false);
      expect(parsed.CORS_ALLOW_CREDENTIALS).toBe(true);
      expect(parsed.CORS_ALLOW_AUTHORIZATION_HEADER).toBe(true);
    });
  });

  describe("compileOriginPattern", () => {
    it("matches a single valid hostname label case-insensitively", () => {
      const regex = compileOriginPattern("https://*.stellar.org");
      expect(regex.test("https://app.stellar.org")).toBe(true);
      expect(regex.test("HTTPS://DEV-1.STELLAR.ORG")).toBe(true);
    });

    it("rejects empty labels, nested subdomains, slashes, and ports", () => {
      const regex = compileOriginPattern("https://*.stellar.org");
      expect(regex.test("https://.stellar.org")).toBe(false);
      expect(regex.test("https://a.b.stellar.org")).toBe(false);
      expect(regex.test("https://app.stellar.org/path")).toBe(false);
      expect(regex.test("https://app.stellar.org:8443")).toBe(false);
      expect(regex.test("https://appXstellar.org")).toBe(false);
    });
  });

  describe("parseCorsOrigins", () => {
    it("parses exact origins, strips trailing slashes, and compiles wildcards", () => {
      const result = parseCorsOrigins(
        "https://app.example.com/, https://*.stellar.org , http://localhost:3000///",
        false,
      );

      expect(result.exactOrigins).toEqual([
        "https://app.example.com",
        "http://localhost:3000",
      ]);
      expect(result.patterns).toHaveLength(1);
      expect(result.patterns[0].test("https://docs.stellar.org")).toBe(true);
      expect(result.allowCredentials).toBe(false);
    });

    it("allows '*' when credentials are disabled", () => {
      const result = parseCorsOrigins("*", false);
      expect(result.exactOrigins).toEqual(["*"]);
      expect(result.patterns).toEqual([]);
    });

    it("ignores '*' and logs a warning when credentials are enabled", () => {
      const warnSpy = jest
        .spyOn(logger, "warn")
        .mockImplementation(() => logger);

      const result = parseCorsOrigins("*, https://trusted.example.com", true);

      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("wildcard '*' origin is not allowed"),
      );
      expect(result.exactOrigins).toEqual(["https://trusted.example.com"]);
      expect(result.allowCredentials).toBe(true);
    });
  });

  describe("getCorsConfig", () => {
    it("prefers CORS_ALLOWED_ORIGINS over legacy CORS_ORIGIN", () => {
      const cfg = EnvSchema.parse({
        CORS_ALLOWED_ORIGINS: "https://primary.example.com",
        CORS_ORIGIN: "https://legacy.example.com",
        CORS_ALLOW_CREDENTIALS: "true",
      });

      const cors = getCorsConfig(cfg);
      expect(cors.exactOrigins).toEqual(["https://primary.example.com"]);
      expect(cors.allowCredentials).toBe(true);
    });

    it("falls back to CORS_ORIGIN when CORS_ALLOWED_ORIGINS is blank", () => {
      const cfg = EnvSchema.parse({
        CORS_ALLOWED_ORIGINS: "   ",
        CORS_ORIGIN: "https://legacy.example.com",
      });

      const cors = getCorsConfig(cfg);
      expect(cors.exactOrigins).toEqual(["https://legacy.example.com"]);
    });
  });

  describe("validateEnv", () => {
    it("returns parsed config when valid", () => {
      const cfg = validateEnv({ NODE_ENV: "test", PORT: "4000" });
      expect(cfg.NODE_ENV).toBe("test");
      expect(cfg.PORT).toBe(4000);
    });

    it("warns and falls back to defaults for invalid values in non-production", () => {
      const warnSpy = jest
        .spyOn(logger, "warn")
        .mockImplementation(() => logger);

      const cfg = validateEnv({
        NODE_ENV: "test",
        PORT: "not-a-number",
        NETWORK: "invalid-net",
      });

      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("Environment validation warnings"),
      );
      expect(cfg.PORT).toBe(3000);
      expect(cfg.NETWORK).toBe("testnet");
    });

    it("logs error and exits with code 1 on validation failure in production", () => {
      const errorSpy = jest
        .spyOn(logger, "error")
        .mockImplementation(() => logger);
      const exitSpy = jest
        .spyOn(process, "exit")
        .mockImplementation((() => {
          throw new Error("process.exit");
        }) as never);

      expect(() =>
        validateEnv({ NODE_ENV: "production", PORT: "bad" }),
      ).toThrow("process.exit");

      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining("Environment validation failed:"),
      );
      expect(exitSpy).toHaveBeenCalledWith(1);
    });
  });

  describe("resolveAllowCacheFallback", () => {
    it("returns explicit ALLOW_CACHE_FALLBACK when set", () => {
      expect(
        resolveAllowCacheFallback(
          EnvSchema.parse({ NODE_ENV: "production", ALLOW_CACHE_FALLBACK: "true" }),
        ),
      ).toBe(true);
      expect(
        resolveAllowCacheFallback(
          EnvSchema.parse({ NODE_ENV: "development", ALLOW_CACHE_FALLBACK: "false" }),
        ),
      ).toBe(false);
    });

    it("defaults to false in production and true otherwise", () => {
      expect(
        resolveAllowCacheFallback(EnvSchema.parse({ NODE_ENV: "production" })),
      ).toBe(false);
      expect(
        resolveAllowCacheFallback(EnvSchema.parse({ NODE_ENV: "test" })),
      ).toBe(true);
    });
  });

  describe("parseApiKeysConfig", () => {
    it("parses JSON object with array, string, and invalid scope entries", () => {
      const cfg = EnvSchema.parse({
        API_KEYS_CONFIG: JSON.stringify({
          "key-1": ["simulate:read", "simulate:batch", 123],
          "key-2": "admin:cache, simulate:read",
          "key-3": 42,
          "": ["ignored"],
        }),
      });

      const keys = parseApiKeysConfig(cfg);
      expect(keys.get("key-1")).toEqual(["simulate:read", "simulate:batch"]);
      expect(keys.get("key-2")).toEqual(["admin:cache", "simulate:read"]);
      expect(keys.get("key-3")).toEqual([]);
      expect(keys.has("")).toBe(false);
    });

    it("warns when API_KEYS_CONFIG is not a JSON object", () => {
      const warnSpy = jest
        .spyOn(logger, "warn")
        .mockImplementation(() => logger);

      const keys = parseApiKeysConfig(
        EnvSchema.parse({ API_KEYS_CONFIG: '["not-an-object"]' }),
      );

      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("API_KEYS_CONFIG must be a JSON object"),
      );
      expect(keys.size).toBe(0);
    });

    it("warns when API_KEYS_CONFIG is malformed JSON", () => {
      const warnSpy = jest
        .spyOn(logger, "warn")
        .mockImplementation(() => logger);

      const keys = parseApiKeysConfig(
        EnvSchema.parse({ API_KEYS_CONFIG: "{bad-json" }),
      );

      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("Failed to parse API_KEYS_CONFIG:"),
      );
      expect(keys.size).toBe(0);
    });

    it("falls back to legacy API_KEYS without overwriting API_KEYS_CONFIG keys", () => {
      const cfg = EnvSchema.parse({
        API_KEYS_CONFIG: JSON.stringify({ "key-1": ["admin:cache"] }),
        API_KEYS: "key-1, key-legacy, ",
      });

      const keys = parseApiKeysConfig(cfg);
      expect(keys.get("key-1")).toEqual(["admin:cache"]);
      expect(keys.get("key-legacy")).toEqual([]);
    });
  });
});
