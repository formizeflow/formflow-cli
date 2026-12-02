import { parseArgs } from "node:util";
import { chmodSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, extname, join, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import { FormFlowClient, NotFoundError, verifyWebhookSignature, type ExperimentInput, type Form } from "@formizeflow/sdk";

export const VERSION = "0.2.0";
const DEFAULT_URL = "https://formize.net";

export type Env = Record<string, string | undefined>;
export type Deps = { env?: Env; home?: string; cwd?: string; fetch?: typeof fetch; out?: (s: string) => void; err?: (s: string) => void; stdin?: () => Promise<string> };
type Cfg = { apiKey?: string; baseUrl: string };

const HELP = `formflow ${VERSION} - FormFlow command line

Usage: formflow <command> [options]   (add --json for machine output)

  login [--key K] [--url U]       store credentials in ~/.config/formflow-cli/config.json
  whoami
  forms ls | get <id|slug> | pull <id> [file] | push <file> | publish <id> [--force]
  apply [file|folder] [--plan]    forms and experiments as code (JSON or YAML)
  experiments ls | results <id>
  submissions export <formId> [--format csv|json] [--out file]
  keys create --name N --scopes a,b [--workspace ws_]
  decide --entry E --uid U [--sig S]
  webhooks verify --secret-env VAR --signature SIG --body-file F
  openapi [--out file]

Env: FORMFLOW_API_KEY, FORMFLOW_URL (default ${DEFAULT_URL}).`;

const stable = (v: unknown): string => JSON.stringify(v, (_, x) => x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => a.localeCompare(b))) : x);

export async function run(argv: string[], d: Deps = {}): Promise<number> {
  const env = d.env ?? process.env, cwd = d.cwd ?? process.cwd();
  const out = d.out ?? ((s: string) => process.stdout.write(s + "\n")), err = d.err ?? ((s: string) => process.stderr.write(s + "\n"));
  const cfgPath = join(d.home ?? homedir(), ".config", "formflow-cli", "config.json");
  let a;
  try {
    a = parseArgs({ args: argv, allowPositionals: true, strict: false, options: {
      json: { type: "boolean" }, help: { type: "boolean", short: "h" }, version: { type: "boolean", short: "v" }, plan: { type: "boolean" }, force: { type: "boolean" },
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

    // apply takes a path, not a subcommand
    switch (cmd === "apply" ? "apply" : `${cmd} ${sub ?? ""}`.trim()) {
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
        show(r, `${r.created ? "created" : r.unchanged ? "unchanged" : "updated"} ${r.form.id} (${slug})${r.published ? ", published" : ""}`); return 0;
      }
      case "forms publish": { const r = await ff.forms.publish(rest[0] ?? "", { force: !!f.force }); show(r, `${r.unchanged ? "unchanged" : "published"} version ${r.version.version}${r.warnings.length ? `, ${r.warnings.length} warnings` : ""}`); return 0; }

      case "apply": return await apply(ff, { file: sub ?? "formflow.json", load: (p) => loadSpec(resolve(cwd, p)), plan: !!f.plan, json, readJson, cwd, show, out });

      case "experiments ls": { const r = await ff.experiments.list(); show(r, r.map((x) => `${x.id}  ${x.status}  ${x.entrySlug ?? "-"}  ${x.name}`).join("\n")); return 0; }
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

type Spec = { forms?: { slug: string; name?: string; definition?: unknown; file?: string; publish?: boolean; force?: boolean }[]; experiments?: ({ entrySlug: string; form?: string; formId?: string } & Partial<ExperimentInput>)[] };

/** One JSON or YAML file (by extension; anything not .yaml/.yml is JSON). */
export function readDoc(path: string): any {
  const text = readFileSync(path, "utf8");
  return /^\.ya?ml$/i.test(extname(path)) ? parseYaml(text) : JSON.parse(text);
}

/** A manifest file, or a folder of them: every *.json, *.yaml, *.yml (not recursive, sorted). A file is a manifest ({forms, experiments}), a single form ({kind:"form", slug, ...}) or a single experiment ({kind:"experiment", entrySlug, ...}). */
export function loadSpec(path: string): Spec {
  if (!statSync(path).isDirectory()) return readDoc(path);
  const files = readdirSync(path).filter((n) => /\.(json|ya?ml)$/i.test(n)).sort();
  if (!files.length) throw new Error(`No .json, .yaml or .yml files in ${path}`);
  const spec: Spec = { forms: [], experiments: [] };
  for (const n of files) {
    const { kind, ...doc } = readDoc(join(path, n)) ?? {};
    if (kind === "form") spec.forms!.push(doc as never);
    else if (kind === "experiment") spec.experiments!.push(doc as never);
    else if (kind === undefined && (doc.forms || doc.experiments)) { spec.forms!.push(...(doc.forms ?? [])); spec.experiments!.push(...(doc.experiments ?? [])); }
    else throw new Error(`${n}: expected kind "form" or "experiment", or a forms/experiments manifest`);
  }
  return spec;
}

async function apply(ff: FormFlowClient, o: { file: string; load: (p: string) => Spec; plan: boolean; json: boolean; readJson: (p: string) => any; cwd: string; show: (d: unknown, t?: string) => void; out: (s: string) => void }): Promise<number> {
  const spec = o.load(o.file);
  const ids = new Map<string, string>(), steps: { kind: string; key: string; action: "create" | "update" | "unchanged"; run: () => Promise<void> }[] = [];
  const existing = new Map<string, Form>();
  for await (const x of ff.forms.listAll()) existing.set(x.slug, x);

  for (const sf of spec.forms ?? []) {
    const definition = sf.definition ?? (sf.file ? o.readJson(sf.file) : undefined);
    if (!sf.slug || !definition) throw new Error(`Form entry needs slug and definition or file (${sf.slug ?? "?"})`);
    const cur = existing.get(sf.slug);
    if (cur) ids.set(sf.slug, cur.id);
    const same = cur && stable(cur.draft) === stable(definition) && (!sf.publish || cur.publishedVersionId);
    steps.push({ kind: "form", key: sf.slug, action: !cur ? "create" : same ? "unchanged" : "update", run: async () => {
      const r = await ff.forms.upsertBySlug(sf.slug, { definition: definition as never, name: sf.name, publish: sf.publish, force: sf.force });
      ids.set(sf.slug, r.form.id);
    } });
  }
  const exps = new Map((await ff.experiments.list()).map((e) => [e.entrySlug, e]));
  for (const se of spec.experiments ?? []) {
    const { entrySlug, form, formId, ...body } = se, cur = exps.get(entrySlug);
    const same = cur && Object.entries(body).every(([k, v]) => stable((cur as never as Record<string, unknown>)[k]) === stable(v));
    steps.push({ kind: "experiment", key: entrySlug, action: !cur ? "create" : same ? "unchanged" : "update", run: async () => {
      const fid = formId ?? (form ? ids.get(form) : undefined) ?? cur?.formId;
      if (!fid && !cur) throw new Error(`Experiment ${entrySlug} needs form (a slug listed above or already existing) or formId`);
      await ff.experiments.upsertByEntry(entrySlug, { name: entrySlug, ...body, formId: fid });
    } });
  }
  const line = (s: { kind: string; key: string; action: string }) => `${s.action.padEnd(9)} ${s.kind} ${s.key}`;
  if (o.plan) { o.show({ plan: steps.map(({ kind, key, action }) => ({ kind, key, action })) }, steps.map(line).join("\n") || "Nothing to do"); return 0; }
  if (!o.json) o.out(steps.map(line).join("\n"));
  for (const s of steps) if (s.action !== "unchanged") await s.run();
  o.show({ applied: steps.map(({ kind, key, action }) => ({ kind, key, action })) }, `Applied ${steps.filter((s) => s.action !== "unchanged").length} change(s)`);
  return 0;
}
