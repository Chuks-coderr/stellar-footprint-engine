declare module "node:test" {
  export function describe(name: string, fn: () => void | Promise<void>): void;
  export function it(name: string, fn: () => void | Promise<void>): void;
}

declare module "node:assert/strict" {
  const assert: {
    equal(actual: unknown, expected: unknown, message?: string): void;
    deepEqual(actual: unknown, expected: unknown, message?: string): void;
    ok(value: unknown, message?: string): void;
    rejects(
      fn: Promise<unknown> | (() => Promise<unknown>),
      error?: unknown,
    ): Promise<void>;
    match(value: string, regexp: RegExp, message?: string): void;
  };
  export default assert;
}
