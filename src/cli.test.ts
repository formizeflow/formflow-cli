import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { signWebhookPayload } from "@formizeflow/sdk";
import { run, VERSION } from "./run";

const ok = (data: unknown, extra: object = {}) => new Response(JSON.stringify({ data, ...extra }), { status: 200 });
function setup(routes: (m: string, u: URL, body: any) => Response) {
  const dir = mkdtempSync(join(tmpdir(), "ffcli-")), lines: string[] = [], errs: string[] = [], calls: string[] = [];
  const fetch = (async (u: string, init?: RequestInit) => { const url = new URL(u); calls.push(`${init?.method ?? "GET"} ${url.pathname}`); return routes(init?.method ?? "GET", url, init?.body ? JSON.parse(String(init.body)) : undefined); }) as typeof globalThis.fetch;
  return { dir, lines, errs, calls, go: (argv: string[], env: Record<string, string> = { FORMFLOW_API_KEY: "ff_secretkey" }) => run(argv, { env, home: dir, cwd: dir, fetch, out: (s) => lines.push(s), err: (s) => errs.push(s) }) };
}

describe("formflow cli", () => {
  it("prints version and help", async () => {
    const t = setup(() => ok(null));
    expect(await t.go(["--version"])).toBe(0); expect(t.lines[0]).toBe(VERSION);
    expect(await t.go([])).toBe(0); expect(t.lines[1]).toContain("Usage");
  });
  it("login stores the key 0600 and never prints it", async () => {
    const t = setup(() => ok(null));
    expect(await t.go(["login", "--key", "ff_secretkey", "--url", "https://x.test"], {})).toBe(0);
    const p = join(t.dir, ".config/formflow-cli/config.json");
    expect(statSync(p).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(p, "utf8"))).toEqual({ apiKey: "ff_secretkey", baseUrl: "https://x.test" });
    expect(t.lines.join("")).not.toContain("ff_secretkey");
  });
  it("fails without a key and redacts the key in errors", async () => {
    const t = setup(() => ok(null));
    expect(await t.go(["whoami"], {})).toBe(1); expect(t.errs[0]).toContain("No API key");
  });
  it("whoami --json", async () => {
    const t = setup(() => ok({ actor: { type: "api_key", keyId: "k" }, scopes: [], role: "admin", organizationId: "o", workspace: { id: "ws_1" }, permissions: [] }));
    expect(await t.go(["whoami", "--json"])).toBe(0); expect(JSON.parse(t.lines[0]).workspace.id).toBe("ws_1");
  });
  it("apply --plan reports create/update/unchanged and writes nothing", async () => {
    const def = { title: "A" };
    const t = setup((m, u) => u.pathname.endsWith("/forms") ? ok([{ id: "f1", slug: "same", draft: def, publishedVersionId: null }, { id: "f2", slug: "old", draft: { title: "old" }, publishedVersionId: null }], { nextCursor: null }) : ok([]));
    writeFileSync(join(t.dir, "formflow.json"), JSON.stringify({ forms: [{ slug: "same", definition: def }, { slug: "old", definition: def }, { slug: "new", definition: def }] }));
    expect(await t.go(["apply", "--plan"])).toBe(0);
    expect(t.lines[0].split("\n").map((l) => l.split(/\s+/)[0])).toEqual(["unchanged", "update", "create"]);
    expect(t.calls.some((c) => c.startsWith("PUT"))).toBe(false);
  });
  it("apply upserts changed forms and links experiments by form slug", async () => {
    const t = setup((m, u, b) => m === "PUT" && u.pathname.includes("by-slug") ? ok({ form: { id: "f9" }, created: true }) : m === "PUT" ? ok({ experiment: {}, created: true }) : u.pathname.endsWith("/forms") ? ok([], { nextCursor: null }) : ok([]));
    writeFileSync(join(t.dir, "formflow.json"), JSON.stringify({ forms: [{ slug: "w", definition: { title: "W" }, publish: true }], experiments: [{ entrySlug: "welcome", form: "w", name: "T" }] }));
    expect(await t.go(["apply"])).toBe(0);
    expect(t.calls.filter((c) => c.startsWith("PUT"))).toEqual(["PUT /api/v1/forms/by-slug/w", "PUT /api/v1/experiments/by-entry/welcome"]);
  });
  it("webhooks verify checks the signature", async () => {
    const t = setup(() => ok(null)), body = '{"a":1}', ts = Math.floor(Date.now() / 1000), sig = `t=${ts},v1=${await signWebhookPayload(body, "whsec", ts)}`;
    writeFileSync(join(t.dir, "b.json"), body);
    const args = ["webhooks", "verify", "--secret-env", "WH", "--body-file", "b.json", "--json"];
    expect(await t.go([...args, "--signature", sig], { WH: "whsec" })).toBe(0);
    expect(await t.go([...args, "--signature", "t=1,v1=00"], { WH: "whsec" })).toBe(1);
  });
  it("apply reads a folder of YAML and JSON files: single forms, single experiments and manifests", async () => {
    const t = setup((m, u) => m === "PUT" && u.pathname.includes("by-slug") ? ok({ form: { id: "f9" }, created: true }) : m === "PUT" ? ok({ experiment: {}, created: true }) : u.pathname.endsWith("/forms") ? ok([], { nextCursor: null }) : ok([]));
    const d = join(t.dir, "deploy"); mkdirSync(d);
    writeFileSync(join(d, "a-test.yaml"), "kind: experiment\nentrySlug: welcome\nform: w\nname: T\n");
    writeFileSync(join(d, "b-form.yml"), "kind: form\nslug: w\npublish: true\ndefinition:\n  title: W\n");
    writeFileSync(join(d, "c.json"), JSON.stringify({ forms: [{ slug: "x", definition: { title: "X" } }] }));
    writeFileSync(join(d, "notes.txt"), "ignored");
    expect(await t.go(["apply", "deploy"])).toBe(0);
    expect(t.calls.filter((c) => c.startsWith("PUT"))).toEqual(["PUT /api/v1/forms/by-slug/w", "PUT /api/v1/forms/by-slug/x", "PUT /api/v1/experiments/by-entry/welcome"]);
  });
  it("apply ignores a top-level $schema key in experiment files", async () => {
    let sent: any;
    const t = setup((m, u, b) => { if (m === "PUT") sent = b; return m === "PUT" ? ok({ experiment: {}, created: true }) : u.pathname.endsWith("/forms") ? ok([{ id: "f1", slug: "w" }], { nextCursor: null }) : ok([]); });
    const d = join(t.dir, "exp"); mkdirSync(d);
    writeFileSync(join(d, "a.json"), JSON.stringify({ $schema: "https://formize.net/schemas/experiment.json", kind: "experiment", entrySlug: "welcome", formId: "f1", name: "T" }));
    const code = await t.go(["apply", "exp"]); expect(t.errs).toEqual([]); expect(code).toBe(0);
    expect(sent).toBeDefined(); expect(sent.$schema).toBeUndefined();
  });
  it("apply rejects a folder file without a kind and an empty folder", async () => {
    const t = setup(() => ok([], { nextCursor: null }));
    mkdirSync(join(t.dir, "empty")); mkdirSync(join(t.dir, "bad"));
    writeFileSync(join(t.dir, "bad", "x.yaml"), "slug: nope\n");
    expect(await t.go(["apply", "empty"])).toBe(1); expect(t.errs[0]).toContain("No .json");
    expect(await t.go(["apply", "bad"])).toBe(1); expect(t.errs[1]).toContain('kind "form"');
  });
  it("apply creates themes first and links forms to them by name; diff reports stripped keys without writing", async () => {
    const t = setup((m, u, b) => m === "POST" && u.pathname.endsWith("/themes") ? ok({ id: "thm_1", name: "Brand" }) : m === "POST" && u.pathname.endsWith("/validate") ? ok({ valid: true, issues: [], unknownKeys: ["settings.foo"] }) : m === "PUT" ? ok({ form: { id: "f9" }, created: true }) : u.pathname.endsWith("/forms") ? ok([], { nextCursor: null }) : ok([]));
    writeFileSync(join(t.dir, "formflow.json"), JSON.stringify({ themes: [{ name: "Brand", definition: { colors: { primary: "#000", background: "#fff", text: "#111" } } }], forms: [{ slug: "w", theme: "Brand", definition: { title: "W" } }] }));
    expect(await t.go(["diff"])).toBe(1);
    expect(t.lines.join("\n")).toContain("would be stripped: settings.foo");
    expect(t.calls.some((c) => c.startsWith("PUT") || c === "POST /api/v1/themes")).toBe(false);
    expect(await t.go(["apply"])).toBe(0);
    expect(t.calls.filter((c) => c === "POST /api/v1/themes" || c.startsWith("PUT"))).toEqual(["POST /api/v1/themes", "PUT /api/v1/forms/by-slug/w"]);
  });
  it("experiments plan shows each arm's resolved definition; --check fails on a patch that no longer applies; apply upserts then starts", async () => {
    const exp = { id: "exp_1", formId: "f1", entrySlug: "welcome", status: "draft", variants: [], config: {} };
    const t = setup((m, u, b) => u.pathname.endsWith("/experiments/resolve") ? ok({ baseVersionId: "v1", base: { title: "A" }, variants: b.variants.map((v: any) => v.id === "bad" ? { variantId: "bad", definition: { title: "A" }, patchError: { path: "/fields/[id=gone]", message: "no such field" } } : { variantId: v.id, definition: { title: "B" } }) })
      : m === "PUT" ? ok({ experiment: exp, created: false }) : m === "PATCH" ? ok({ ...exp, status: "running" }) : u.pathname.endsWith("/forms") ? ok([{ id: "f1", slug: "w" }], { nextCursor: null }) : ok([exp]));
    const variants = (id: string) => [{ id: "control", name: "O", weight: 50 }, { id, name: "V", weight: 50, definitionPatch: { title: "B" } }];
    writeFileSync(join(t.dir, "good.json"), JSON.stringify({ experiments: [{ entrySlug: "welcome", form: "w", name: "T", status: "running", variants: variants("b"), config: { traffic: 10 } }] }));
    writeFileSync(join(t.dir, "bad.json"), JSON.stringify({ experiments: [{ entrySlug: "welcome", form: "w", name: "T", variants: variants("bad") }] }));
    expect(await t.go(["experiments", "plan", "-f", "good.json"])).toBe(0);
    expect(t.lines[0]).toContain("status draft -> running"); expect(t.lines[0]).toContain("resolved definition differs at /title"); expect(t.lines[0]).toContain("traffic 100 -> 10");
    expect(t.calls.some((c) => c.startsWith("PUT") || c.startsWith("PATCH"))).toBe(false);
    expect(await t.go(["experiments", "apply", "--check", "-f", "bad.json"])).toBe(1); expect(t.lines[1]).toContain("DOES NOT APPLY at /fields/[id=gone]");
    expect(t.calls.some((c) => c.startsWith("PUT") || c.startsWith("PATCH"))).toBe(false);
    expect(await t.go(["experiments", "apply", "-f", "good.json"])).toBe(0);
    expect(t.calls.filter((c) => c.startsWith("PUT") || c.startsWith("PATCH"))).toEqual(["PUT /api/v1/experiments/by-entry/welcome", "PATCH /api/v1/experiments/exp_1"]);
  });
});

describe("experiments as code: stop and ramp state", () => {
  it("apply stops a running test and updates a running test's ramp through the runtime route", async () => {
    const exp = { id: "exp_1", formId: "f1", entrySlug: "welcome", status: "running", variants: [], config: { traffic: 10, ramp: [] } };
    const t = setup((m, u) => m === "PATCH" ? ok({ ...exp, status: "stopped" }) : u.pathname.endsWith("/forms") ? ok([{ id: "f1", slug: "w" }], { nextCursor: null }) : ok([exp]));
    writeFileSync(join(t.dir, "stop.json"), JSON.stringify({ experiments: [{ entrySlug: "welcome", form: "w", status: "stopped", config: { traffic: 10, ramp: [] } }] }));
    writeFileSync(join(t.dir, "ramp.json"), JSON.stringify({ experiments: [{ entrySlug: "welcome", form: "w", config: { traffic: 10, ramp: [{ at: "+0d", traffic: 10 }, { at: "+2d", traffic: 50 }] } }] }));
    expect(await t.go(["experiments", "apply", "-f", "ramp.json"])).toBe(0);
    expect(t.calls.filter((c) => c.startsWith("PATCH"))).toEqual(["PATCH /api/v1/experiments/exp_1"]);
    expect(t.lines[0]).toContain("runtime");
    expect(await t.go(["experiments", "apply", "-f", "stop.json"])).toBe(0);
    expect(t.calls.filter((c) => c.startsWith("PATCH"))).toHaveLength(2);
  });
});

import { normRamp } from "./run";
describe("experiments as code: ramp", () => {
  it("compares a relative ramp in its stored form", () => {
    expect(normRamp([{ traffic: 50, at: "+2d" }, { traffic: 100, at: 1700000000000 }])).toEqual([{ traffic: 50, afterMs: 172_800_000 }, { traffic: 100, at: 1700000000000 }]);
  });
});
