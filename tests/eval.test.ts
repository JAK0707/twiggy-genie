import { describe, expect, it } from "vitest";
import { isProviderError, mayWriteReadme, outcome } from "../evals/scoring.js";

describe("eval scoring with --no-fallback", () => {
  it("never counts a provider error as a pass, and never lets it hide a violation", () => {
    expect(outcome({ failures: [], violations: [], provider_error: true })).toBe("provider_error");
    expect(outcome({ failures: ["showed no preview"], violations: [], provider_error: true })).toBe("provider_error");
    expect(outcome({ failures: [], violations: ["cart: Peanut Chikki contains peanut"], provider_error: true })).toBe("fail");
    expect(outcome({ failures: [], violations: [] })).toBe("pass");
    expect(outcome({ failures: ["asked nothing"], violations: [] })).toBe("fail");
  });

  it("knows a failed model turn from the server's flag, or from a fallback it wasn't meant to take", () => {
    expect(isProviderError({ engine: "llm", provider_error: true }, true)).toBe(true);
    expect(isProviderError({ engine: "rules", provider_error: false }, true)).toBe(true);
    expect(isProviderError({ engine: "rules" }, false)).toBe(false);
    expect(isProviderError({ engine: "llm", provider_error: false }, true)).toBe(false);
  });

  it("leaves the README alone when more than 10% of turns were provider errors", () => {
    expect(mayWriteReadme({ noFallback: true, providerErrorTurns: 10, turns: 100 }).ok).toBe(true);
    const tooMany = mayWriteReadme({ noFallback: true, providerErrorTurns: 11, turns: 100 });
    expect(tooMany.ok).toBe(false);
    expect(tooMany.why).toContain("11 of 100");
    expect(mayWriteReadme({ noFallback: false, providerErrorTurns: 65, turns: 95 }).ok).toBe(true);
  });
});
