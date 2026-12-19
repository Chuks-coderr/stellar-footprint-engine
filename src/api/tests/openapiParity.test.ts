import fs from "fs";
import path from "path";

import YAML from "yaml";

import router from "../routes";

interface RouteEntry {
  method: string;
  path: string;
}

function getExpressRoutes(): RouteEntry[] {
  const stack = (
    router as unknown as {
      stack: Array<{
        route?: { path: string; methods: Record<string, boolean> };
      }>;
    }
  ).stack;

  const routes: RouteEntry[] = [];
  for (const layer of stack) {
    if (!layer.route) continue;
    const openApiPath = layer.route.path.replace(/:([A-Za-z0-9_]+)/g, "{$1}");
    for (const [method, enabled] of Object.entries(layer.route.methods)) {
      if (enabled) {
        routes.push({ method: method.toLowerCase(), path: openApiPath });
      }
    }
  }
  return routes;
}

describe("OpenAPI route parity", () => {
  it("documents every route registered in src/api/routes.ts in openapi.yaml", () => {
    const specPath = path.resolve(__dirname, "../../../openapi.yaml");
    const spec = YAML.parse(fs.readFileSync(specPath, "utf8")) as {
      paths?: Record<string, Record<string, unknown>>;
    };

    const routes = getExpressRoutes();
    expect(routes).toHaveLength(26);

    const missing: string[] = [];
    for (const { method, path: routePath } of routes) {
      if (!spec.paths?.[routePath]?.[method]) {
        missing.push(`${method.toUpperCase()} ${routePath}`);
      }
    }

    expect(missing).toEqual([]);
  });
});
