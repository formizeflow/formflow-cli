import { parseArgs } from "node:util";
import { chmodSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, extname, join, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import { FormFlowClient, NotFoundError, verifyWebhookSignature, type ExperimentInput, type Form } from "@formizeflow/sdk";

export const VERSION = "0.4.13";
const DEFAULT_URL = "https://formize.net";

export type Env = Record<string, string | undefined>;
export type Deps = { env?: Env; home?: string; cwd?: string; fetch?: typeof fetch; out?: (s: string) => void; err?: (s: string) => void; stdin?: () => Promise<string> };
type Cfg = { apiKey?: string; baseUrl: string };

const HELP = `formflow ${VERSION} - FormFlow command line

Usage: formflow <command> [options]   (add --json for machine output)

  login [--key K] [--url U]       store credentials in ~/.config/formflow-cli/config.json
  whoami
  forms ls | get <id|slug> | pull <id> [file] | push <file> | publish <id> [--force]
  apply [file|folder] [--plan]    themes, destinations, forms and experiments as code (JSON or YAML)
  diff [file|folder]              what apply would change, and keys the API would silently strip
  experiments ls | results <id> | previews <id>
  experiments plan|apply [--check] -f <file|folder>
                                  tests as code: status (draft|running|stopped), traffic and ramp; plan shows each arm's resolved
                                  definition; --check only verifies every arm's patch still applies (exit 1 if not)
  submissions export <formId> [--format csv|json] [--out file]
  keys create --name N --scopes a,b [--workspace ws_]
  decide --entry E --uid U [--sig S]
  webhooks verify --secret-env VAR --signature SIG --body-file F
  openapi [--out file]

Env: FORMFLOW_API_KEY, FORMFLOW_URL (default ${DEFAULT_URL}).`;

/** A manifest ramp step written relatively ("+2d") is stored as afterMs; compare in the stored form so an unchanged ramp is not re-sent. */
const UNIT: Record<string, number> = { m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 };
export const normRamp = (r: unknown): unknown => Array.isArray(r) ? r.map((s) => { const m = s && typeof s === "object" && typeof (s as { at?: unknown }).at === "string" ? /^\+(\d+)([mhdw])$/.exec((s as { at: string }).at) : null; if (!m) return s; const { at: _at, ...rest } = s as Record<string, unknown>; return { ...rest, afterMs: Number(m[1]) * UNIT[m[2]] }; }) : r;
const stable = (v: unknown): string => JSON.stringify(v, (_, x) => x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => a.localeCompare(b))) : x);

export async function run(argv: string[], d: Deps = {}): Promise<number> {
  const env = d.env ?? process.env, cwd = d.cwd ?? process.cwd();
  const out = d.out ?? ((s: string) => process.stdout.write(s + "\n")), err = d.err ?? ((s: string) => process.stderr.write(s + "\n"));
  const cfgPath = join(d.home ?? homedir(), ".config", "formflow-cli", "config.json");
  let a;
  try {
    a = parseArgs({ args: argv, allowPositionals: true, strict: false, options: {
      json: { type: "boolean" }, help: { type: "boolean", short: "h" }, version: { type: "boolean", short: "v" }, plan: { type: "boolean" }, check: { type: "boolean" }, file: { type: "string", short: "f" }, force: { type: "boolean" },
      key: { type: "string" }, url: { type: "string" }, format: { type: "string" }, out: { type: "string" }, name: { type: "string" }, scopes: { type: "string" },
      workspace: { type: "string" }, entry: { type: "string" }, uid: { type: "string" }, sig: { type: "string" }, "secret-env": { type: "string" }, signature: { type: "string" }, "body-file": { type: "string" },
    } });
  } catch (e) { err((e as Error).message); return 2; }
  const f = a.values as Record<string, string | boolean | undefined>, [cmd, sub, ...rest] = a.positionals;
  if (f.version) { out(VERSION); return 0; }
  if (f.help || !cmd || cmd === "help") { out(HELP); return 0; }
  const json = !!f.json;
  const show = (data: unknown, text?: string) => out(json || text === undefined ? JSON.stringify(data, null, 2) : text);
  const readJson = (p: string) => readDoc(resolve(cwd, p));
  const saved = (): Partial<Cfg> => { try { return JSON.parse(readFileSync(cfgPath, "utf8")); } catch { return {}; } };

  try {
    if (cmd === "login") {
      const key = (f.key as string) || (d.stdin ? await d.stdin() : await new Promise<string>((r) => { let s = ""; process.stdin.on("data", (c) => (s += c)).on("end", () => r(s)); })).trim();
      if (!key) throw new Error("Pass --key or pipe the key on stdin");
      mkdirSync(dirname(cfgPath), { recursive: true, mode: 0o700 });
      writeFileSync(cfgPath, JSON.stringify({ apiKey: key, baseUrl: (f.url as string) || env.FORMFLOW_URL || DEFAULT_URL }, null, 2), { mode: 0o600 });
      chmodSync(cfgPath, 0o600); // writeFileSync keeps the old mode on an existing file
      show({ saved: cfgPath }, `Saved credentials to ${cfgPath}`);
      return 0;
    }

    const s = saved();
    const baseUrl = (env.FORMFLOW_URL || s.baseUrl || DEFAULT_URL).replace(/\/$/, "");
    if (cmd === "openapi" || (cmd === "webhooks" && sub === "verify")) { /* no key needed */ } else if (!(env.FORMFLOW_API_KEY || s.apiKey)) throw new Error("No API key: set FORMFLOW_API_KEY or run `formflow login`");
    const ff = new FormFlowClient({ apiKey: env.FORMFLOW_API_KEY || s.apiKey || "unused", baseUrl, fetch: d.fetch, workspaceId: f.workspace as string | undefined });
    const fx = d.fetch ?? fetch;

    const findForm = async (idOrSlug: string): Promise<Form> => {
      try { return await ff.forms.get(idOrSlug); } catch (e) {
        if (!(e instanceof NotFoundError)) throw e;
        for await (const x of ff.forms.listAll({ q: idOrSlug })) if (x.slug === idOrSlug) return x;
        throw e;
      }
    };

    // apply and diff take a path, not a subcommand
    switch (cmd === "apply" ? "apply" : cmd === "diff" ? "diff" : `${cmd} ${sub ?? ""}`.trim()) {
      case "whoami": { const m = await ff.account.me(); show(m, `${m.workspace.name ?? m.workspace.id} (${m.workspace.id})\nrole ${m.role}, ${m.actor.type}\nserver ${baseUrl}`); return 0; }
      case "forms ls": { const r: Form[] = []; for await (const x of ff.forms.listAll()) r.push(x); show(r.map(({ id, slug, name, status }) => ({ id, slug, name, status })), r.map((x) => `${x.id}  ${x.slug}  ${x.status}  ${x.name}`).join("\n")); return 0; }
      case "forms get": { const x = await findForm(rest[0] ?? ""); show(x, `${x.id}  ${x.slug}  ${x.status}  ${x.name}\nrevision ${x.draftRevision}, fields ${JSON.stringify(x.draft).length} bytes`); return 0; }
      case "forms pull": {
        const x = await findForm(rest[0] ?? ""), file = rest[1] ?? `${x.slug}.json`;
        writeFileSync(resolve(cwd, file), JSON.stringify(x.draft, null, 2) + "\n");
        show({ id: x.id, file }, `Wrote ${file}`); return 0;
      }
      case "forms push": {
        const file = rest[0]; if (!file) throw new Error("Usage: forms push <file>");
        const doc = readJson(file), definition = doc.definition ?? doc, slug = doc.slug ?? definition.slug;
        if (!slug) throw new Error("The file needs a slug (top-level `slug` with `definition`, or definition.slug)");
        const r = await ff.forms.upsertBySlug(slug, { definition, name: doc.name, publish: doc.publish });
        show(r, `${r.created ? "created" : r.unchanged ? "unchanged" : "updated"} ${r.form!.id} (${slug})${r.published ? ", published" : ""}`); return 0;
      }
      case "forms publish": { const r = await ff.forms.publish(rest[0] ?? "", { force: !!f.force }); show(r, `${r.unchanged ? "unchanged" : "published"} version ${r.version.version}${r.warnings.length ? `, ${r.warnings.length} warnings` : ""}`); return 0; }

      case "apply": return await apply(ff, { file: sub ?? "formflow.json", load: (p) => loadSpec(resolve(cwd, p)), plan: !!f.plan, json, readJson, cwd, show, out });
      case "diff": return await diff(ff, { file: sub ?? "formflow.json", load: (p) => loadSpec(resolve(cwd, p)), plan: true, json, readJson, cwd, show, out });

      case "experiments ls": { const r = await ff.experiments.list(); show(r, r.map((x) => `${x.id}  ${x.status}  ${x.entrySlug ?? "-"}  ${x.name}`).join("\n")); return 0; }
      case "experiments plan": case "experiments apply": return await experimentsAsCode(ff, { file: (f.file as string) ?? rest[0] ?? "formflow.json", load: (p) => loadSpec(resolve(cwd, p)), apply: sub === "apply" && !f.check, check: !!f.check, json, show, out });
      case "experiments previews": { const r = await ff.experiments.previews(rest[0] ?? ""); show(r, r.previews.map((x) => `${x.variantId}  ${x.sectionId ?? "-"}  ${x.viewport}  ${x.url}`).join("\n")); return 0; }
      case "experiments results": { show(await ff.experiments.results(rest[0] ?? "")); return 0; }

      case "submissions export": {
        const formId = rest[0] ?? "", format = (f.format as string) ?? "csv";
        if (format !== "csv" && format !== "json") throw new Error("--format must be csv or json");
        const job = await ff.exports.wait((await ff.submissions.export(formId, { format })).export.id);
        if (job.export.status !== "done" || !job.url) throw new Error(`Export failed: ${job.export.error ?? job.export.status}`);
        const res = await fx(new URL(job.url, baseUrl).toString()); // signed download URL, no bearer token sent
        if (!res.ok) throw new Error(`Download failed (${res.status})`);
        const body = await res.text();
        if (f.out) { writeFileSync(resolve(cwd, f.out as string), body); show({ file: f.out, bytes: body.length }, `Wrote ${f.out}`); } else out(body);
        return 0;
      }
      case "keys create": {
        if (!f.name || !f.scopes) throw new Error("Usage: keys create --name N --scopes a,b [--workspace ws_]");
        const body = { name: f.name as string, scopes: (f.scopes as string).split(",").map((x) => x.trim()).filter(Boolean) };
        // The new key is the one thing this command must print: it is shown once.
        const k = f.workspace ? await ff.account.apiKeys.createForWorkspace(f.workspace as string, body) : await ff.account.apiKeys.create(body);
        show(k, `${k.id}  ${k.name}\n${k.key}\nStore it now; it is not shown again.`); return 0;
      }
      case "decide": {
        if (!f.entry || !f.uid) throw new Error("Usage: decide --entry E --uid U [--sig S]");
        const r = await ff.onboarding.decide({ entry: f.entry as string, uid: f.uid as string, uid_sig: f.sig as string | undefined }); show(r, `show=${r.show} reason=${r.reason}`); return 0;
      }
      case "webhooks verify": {
        const secret = env[(f["secret-env"] as string) ?? ""];
        if (!secret || !f.signature || !f["body-file"]) throw new Error("Usage: webhooks verify --secret-env VAR --signature SIG --body-file F (VAR must be set)");
        const ok = await verifyWebhookSignature(readFileSync(resolve(cwd, f["body-file"] as string), "utf8"), f.signature as string, secret);
        show({ valid: ok }, ok ? "valid" : "INVALID"); return ok ? 0 : 1;
      }
      case "openapi": {
        const res = await fx(`${baseUrl}/api/v1/openapi.json`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const body = await res.text();
        if (f.out) { writeFileSync(resolve(cwd, f.out as string), body); show({ file: f.out }, `Wrote ${f.out}`); } else out(body);
        return 0;
      }
      default: err(`Unknown command: ${cmd} ${sub ?? ""}\n\n${HELP}`); return 2;
    }
  } catch (e) {
    const m = e instanceof Error ? e.message : String(e);
    // Never echo a key, even one embedded in an upstream error message.
    const k = [env.FORMFLOW_API_KEY, saved().apiKey, f.key as string | undefined].filter(Boolean) as string[];
    err(k.reduce((t, x) => t.split(x).join("[redacted]"), json ? JSON.stringify({ error: m }) : `Error: ${m}`));
    return 1;
  }
}

type Spec = {
  forms?: { slug: string; name?: string; definition?: unknown; file?: string; publish?: boolean; force?: boolean; /** theme name or thm_ id, linked as definition.themeId */ theme?: string }[];
  experiments?: ({ entrySlug: string; form?: string; formId?: string; /** experiments plan|apply: the state to reach */ status?: "draft" | "running" | "stopped" } & Partial<ExperimentInput>)[];
  themes?: { name: string; definition?: unknown; file?: string }[];
  destinations?: { kind: string; name: string; credentials?: Record<string, string>; config?: Record<string, unknown>; enabled?: boolean }[];
};

/** True when every key of `want` is present in `have` with an equal value (objects recursively): the server fills defaults, so a plain equality would never settle. */
const covers = (have: unknown, want: unknown): boolean =>
  want && typeof want === "object" && !Array.isArray(want) ? !!have && typeof have === "object" && Object.entries(want).every(([k, v]) => covers((have as Record<string, unknown>)[k], v)) : stable(have) === stable(want);

/** One JSON or YAML file (by extension; anything not .yaml/.yml is JSON). */
export function readDoc(path: string): any {
  const text = readFileSync(path, "utf8");
  const doc = /^\.ya?ml$/i.test(extname(path)) ? parseYaml(text) : JSON.parse(text);
  if (doc && typeof doc === "object" && !Array.isArray(doc)) delete doc.$schema; // editors: "$schema": "https://formize.net/schemas/experiment.json"
  return doc;
}

/** A manifest file, or a folder of them: every *.json, *.yaml, *.yml (not recursive, sorted). A file is a manifest ({forms, experiments, themes, destinations}) or one resource with a `kind` (form, experiment, theme, destination). */
export function loadSpec(path: string): Spec {
  if (!statSync(path).isDirectory()) return readDoc(path);
  const files = readdirSync(path).filter((n) => /\.(json|ya?ml)$/i.test(n)).sort();
  if (!files.length) throw new Error(`No .json, .yaml or .yml files in ${path}`);
  const spec: Spec = { forms: [], experiments: [], themes: [], destinations: [] };
  for (const n of files) {
    const { kind, ...doc } = readDoc(join(path, n)) ?? {};
    if (kind === "form") spec.forms!.push(doc as never);
    else if (kind === "experiment") spec.experiments!.push(doc as never);
    else if (kind === "theme") spec.themes!.push(doc as never);
    else if (kind === "destination") spec.destinations!.push(doc as never);
    else if (kind === undefined && (doc.forms || doc.experiments || doc.themes || doc.destinations)) { for (const key of ["forms", "experiments", "themes", "destinations"] as const) spec[key]!.push(...(doc[key] ?? [])); }
    else throw new Error(`${n}: expected kind "form", "experiment", "theme" or "destination", or a manifest of forms, experiments, themes and destinations`);
  }
  return spec;
}

type Step = { kind: string; key: string; action: "create" | "update" | "unchanged"; run: () => Promise<void>; check?: { kind: "form" | "theme" | "experiment"; definition: unknown } };
type Ctx = { file: string; load: (p: string) => Spec; plan: boolean; json: boolean; readJson: (p: string) => any; cwd: string; show: (d: unknown, t?: string) => void; out: (s: string) => void };

async function buildSteps(ff: FormFlowClient, o: Ctx): Promise<Step[]> {
  const spec = o.load(o.file);
  const ids = new Map<string, string>(), themeIds = new Map<string, string>(), steps: Step[] = [];
  const existing = new Map<string, Form>();
  for await (const x of ff.forms.listAll()) existing.set(x.slug, x);

  const needThemes = !!spec.themes?.length || (spec.forms ?? []).some((f) => f.theme);
  const savedThemes = needThemes ? await ff.themes.list() : [];
  for (const t of savedThemes) themeIds.set(t.name, t.id);
  for (const st of spec.themes ?? []) {
    const definition = st.definition ?? (st.file ? o.readJson(st.file) : undefined);
    if (!st.name || !definition) throw new Error(`Theme entry needs name and definition or file (${st.name ?? "?"})`);
    const cur = savedThemes.find((t) => t.name === st.name && !t.builtIn);
    steps.push({ kind: "theme", key: st.name, action: !cur ? "create" : covers(cur.definition, definition) ? "unchanged" : "update", check: { kind: "theme", definition }, run: async () => {
      const r = cur ? await ff.themes.update(cur.id, { definition: definition as never }) : await ff.themes.create({ name: st.name, definition: definition as never });
      themeIds.set(st.name, r.id);
    } });
  }
  const dests = spec.destinations?.length ? (await ff.destinations.list()).destinations ?? [] : [];
  for (const sd of spec.destinations ?? []) {
    const cur = dests.find((x) => x.kind === sd.kind && x.name === sd.name);
    const same = cur && covers(cur.config, sd.config ?? {}) && (sd.enabled === undefined || cur.enabled === sd.enabled);
    steps.push({ kind: "destination", key: `${sd.kind}/${sd.name}`, action: !cur ? "create" : same ? "unchanged" : "update", run: async () => {
      const { kind, ...rest } = sd;
      if (cur) await ff.destinations.update(cur.id, rest as never); else await ff.destinations.create({ kind: kind as never, credentials: {}, ...rest } as never);
    } });
  }

  for (const sf of spec.forms ?? []) {
    let definition = sf.definition ?? (sf.file ? o.readJson(sf.file) : undefined);
    if (!sf.slug || !definition) throw new Error(`Form entry needs slug and definition or file (${sf.slug ?? "?"})`);
    const cur = existing.get(sf.slug);
    if (cur) ids.set(sf.slug, cur.id);
    const themeKnown = !sf.theme || /^thm_/.test(sf.theme) || themeIds.has(sf.theme);
    if (sf.theme && themeKnown) definition = { ...(definition as object), themeId: /^thm_/.test(sf.theme) ? sf.theme : themeIds.get(sf.theme) };
    const same = themeKnown && cur && stable(cur.draft) === stable(definition) && (!sf.publish || cur.publishedVersionId);
    steps.push({ kind: "form", key: sf.slug, action: !cur ? "create" : same ? "unchanged" : "update", check: { kind: "form", definition }, run: async () => {
      let def = definition;
      if (sf.theme && !/^thm_/.test(sf.theme)) { // a theme created earlier in this run
        const tid = themeIds.get(sf.theme); if (!tid) throw new Error(`Form ${sf.slug}: theme "${sf.theme}" not found`);
        def = { ...(definition as object), themeId: tid };
      }
      const r = await ff.forms.upsertBySlug(sf.slug, { definition: def as never, name: sf.name, publish: sf.publish, force: sf.force });
      ids.set(sf.slug, r.form!.id);
    } });
  }
  const exps = new Map((await ff.experiments.list()).map((e) => [e.entrySlug, e]));
  for (const se of spec.experiments ?? []) {
    const { entrySlug, form, formId, ...body } = se, cur = exps.get(entrySlug);
    const same = cur && Object.entries(body).every(([k, v]) => stable((cur as never as Record<string, unknown>)[k]) === stable(v));
    steps.push({ kind: "experiment", key: entrySlug, action: !cur ? "create" : same ? "unchanged" : "update", check: { kind: "experiment", definition: { name: entrySlug, ...body } }, run: async () => {
      const fid = formId ?? (form ? ids.get(form) : undefined) ?? cur?.formId;
      if (!fid && !cur) throw new Error(`Experiment ${entrySlug} needs form (a slug listed above or already existing) or formId`);
      await ff.experiments.upsertByEntry(entrySlug, { name: entrySlug, ...body, formId: fid });
    } });
  }
  return steps;
}

const line = (s: { kind: string; key: string; action: string }) => `${s.action.padEnd(9)} ${s.kind} ${s.key}`;

async function apply(ff: FormFlowClient, o: Ctx): Promise<number> {
  const steps = await buildSteps(ff, o);
  if (o.plan) { o.show({ plan: steps.map(({ kind, key, action }) => ({ kind, key, action })) }, steps.map(line).join("\n") || "Nothing to do"); return 0; }
  if (!o.json) o.out(steps.map(line).join("\n"));
  for (const s of steps) if (s.action !== "unchanged") await s.run();
  o.show({ applied: steps.map(({ kind, key, action }) => ({ kind, key, action })) }, `Applied ${steps.filter((s) => s.action !== "unchanged").length} change(s)`);
  return 0;
}

/** What apply would change, and per resource the keys the API would silently strip (asked of the server, which owns the schema). Exit 1 when something would be stripped or is invalid. */
async function diff(ff: FormFlowClient, o: Ctx): Promise<number> {
  const steps = await buildSteps(ff, o), rows: { kind: string; key: string; action: string; stripped: string[]; issues: string[] }[] = [];
  for (const s of steps) {
    const v = s.check && s.action !== "unchanged" ? await ff.validate(s.check.kind, s.check.definition) : undefined;
    rows.push({ kind: s.kind, key: s.key, action: s.action, stripped: v?.unknownKeys ?? [], issues: (v?.issues ?? []).map((i) => `${i.path}: ${i.message}`) });
  }
  const text = rows.map((r) => [line(r), ...(r.stripped.length ? [`          would be stripped: ${r.stripped.join(", ")}`] : []), ...r.issues.map((i) => `          invalid: ${i}`)].join("\n")).join("\n") || "Nothing to do";
  o.show({ diff: rows }, text);
  return rows.some((r) => r.stripped.length || r.issues.length) ? 1 : 0;
}

const DESIRED = ["draft", "running", "stopped"];

/** Paths (JSON pointer style) where two documents differ, objects and arrays compared key by key, at most `max`. */
export function diffPaths(a: unknown, b: unknown, path = "", max = 30, out: string[] = []): string[] {
  if (out.length >= max || stable(a) === stable(b)) return out;
  const obj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object";
  if (!obj(a) || !obj(b) || Array.isArray(a) !== Array.isArray(b)) { out.push(path || "/"); return out; }
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) diffPaths(a[k], b[k], `${path}/${k}`, max, out);
  return out;
}

/**
 * Experiments as code. Declared per test: entrySlug, form (slug) or formId, name, variants, config (traffic, ramp, ...) and `status` (draft, running or stopped).
 * plan prints what would change, including each arm's resolved definition (asked of the server, dry run); apply upserts and then starts or stops to match.
 * --check writes nothing and exits 1 when an arm's definitionPatch no longer applies to the current published form.
 */
async function experimentsAsCode(ff: FormFlowClient, o: { file: string; load: (p: string) => Spec; apply: boolean; check: boolean; json: boolean; show: (d: unknown, t?: string) => void; out: (s: string) => void }): Promise<number> {
  const spec = o.load(o.file), slugs = new Map<string, string>(), report: Record<string, unknown>[] = [], lines: string[] = [];
  if (!spec.experiments?.length) throw new Error(`No experiments in ${o.file}`);
  for await (const x of ff.forms.listAll()) slugs.set(x.slug, x.id);
  const exps = new Map((await ff.experiments.list()).map((e) => [e.entrySlug, e]));
  let bad = false;
  for (const se of spec.experiments) {
    const { entrySlug, form, formId, status, ...body } = se, cur = exps.get(entrySlug);
    if (status !== undefined && !DESIRED.includes(status)) throw new Error(`${entrySlug}: status must be draft, running or stopped`);
    const fid = formId ?? (form ? slugs.get(form) : undefined) ?? cur?.formId;
    if (!fid) throw new Error(`Experiment ${entrySlug} needs form (the slug of an existing form) or formId`);
    const variants = (body.variants ?? []).map((v) => ({ id: v.id, definitionPatch: v.definitionPatch }));
    const res = variants.some((v) => v.definitionPatch) ? await ff.experiments.resolve({ formId: fid, variants }) : undefined;
    const arms = (res?.variants ?? []).filter((v) => variants.find((x) => x.id === v.variantId)?.definitionPatch).map((v) => ({ variantId: v.variantId, changes: v.patchError ? [] : diffPaths(res!.base, v.definition), patchError: v.patchError, definition: v.definition }));
    const broken = arms.filter((a) => a.patchError);
    if (broken.length) bad = true;
    const rc = body.config as { ramp?: unknown } | undefined;
    if (rc?.ramp) rc.ramp = normRamp(rc.ramp); // "+2d" -> afterMs, the stored form, so an unchanged ramp compares equal (the server accepts both)
    const same = !!cur && Object.entries(body).every(([k, v]) => covers((cur as never as Record<string, unknown>)[k], v));
    const now = cur?.status ?? "draft", want = status ?? now;
    // a running test may still change its traffic and ramp (not its versions): that goes through the runtime update
    const { traffic: _t, ramp: _r, ...restCfg } = (body.config ?? {}) as Record<string, unknown>;
    const runtimeOnly = !!cur && cur.status === "running" && !same && Object.entries({ ...body, ...(body.config && { config: restCfg }) }).every(([k, v]) => covers((cur as never as Record<string, unknown>)[k], v));
    const action = !cur ? "create" : same ? "unchanged" : runtimeOnly ? "runtime" : "update";
    const blocked = !!cur && cur.status !== "draft" && action === "update" ? "a started test cannot be edited; stop it and declare a new one" : want === "stopped" && now === "draft" ? "a draft cannot be stopped" : want === "draft" && now !== "draft" ? "a started test cannot go back to draft" : undefined;
    if (blocked) bad = true;
    const traffic = (body.config as { traffic?: number; ramp?: unknown } | undefined);
    const cfg = (cur?.config ?? {}) as { traffic?: number; ramp?: unknown };
    report.push({ entrySlug, action, status: { from: now, to: want }, traffic: traffic?.traffic !== undefined ? { from: cfg.traffic ?? 100, to: traffic.traffic } : undefined, ramp: traffic?.ramp !== undefined && stable(normRamp(traffic.ramp)) !== stable(normRamp(cfg.ramp ?? [])) ? { from: cfg.ramp ?? [], to: traffic.ramp } : undefined, arms: arms.map(({ variantId, changes, patchError, definition }) => ({ variantId, changes, patchError, ...(o.json ? { definition } : {}) })), blocked });
    lines.push(`${action.padEnd(9)} experiment ${entrySlug}${want !== now ? `   status ${now} -> ${want}` : ""}`);
    if (traffic?.traffic !== undefined && traffic.traffic !== (cfg.traffic ?? 100)) lines.push(`          traffic ${cfg.traffic ?? 100} -> ${traffic.traffic}`);
    if (traffic?.ramp !== undefined && stable(normRamp(traffic.ramp)) !== stable(normRamp(cfg.ramp ?? []))) lines.push(`          ramp ${JSON.stringify(cfg.ramp ?? [])} -> ${JSON.stringify(traffic.ramp)}`);
    for (const a of arms) lines.push(a.patchError ? `          arm ${a.variantId}: DOES NOT APPLY at ${a.patchError.path ?? "/"}: ${a.patchError.message}` : `          arm ${a.variantId}: ${a.changes.length ? `resolved definition differs at ${a.changes.join(", ")}` : "resolved definition equals the form"}`);
    if (blocked) lines.push(`          blocked: ${blocked}`);
    if (o.apply && !bad) {
      let e = cur;
      if (action === "runtime" && e) e = await ff.experiments.runtime(e.id, { traffic: (body.config as { traffic?: number })?.traffic, ramp: (body.config as { ramp?: never[] })?.ramp });
      else if (action !== "unchanged") e = (await ff.experiments.upsertByEntry(entrySlug, { name: entrySlug, ...body, formId: fid } as never)).experiment;
      if (e && want === "running" && e.status === "draft") {
        // an AI-approved version without previews cannot start: say so per test and exit 1 instead of aborting the other tests
        try { await ff.experiments.start(e.id); } catch (x) {
          if ((x as { code?: string }).code !== "previews_pending") throw x;
          bad = true; lines.push(`          blocked: previews_pending: ${(x as Error).message} Run \`formflow experiments previews ${e.id}\`, then apply again.`);
        }
      }
      if (e && want === "stopped" && e.status === "running") await ff.experiments.stop(e.id);
    }
  }
  o.show({ [o.apply ? "applied" : o.check ? "check" : "plan"]: report }, lines.join("\n") || "Nothing to do");
  return bad ? 1 : 0;
}
