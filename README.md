# @formizeflow/cli

[![CI](https://github.com/formizeflow/formflow-cli/actions/workflows/ci.yml/badge.svg)](https://github.com/formizeflow/formflow-cli/actions/workflows/ci.yml)

The `formflow` command line for FormFlow. Built on `@formizeflow/sdk`; no other dependencies. Node 20+.

```sh
npm i -g @formizeflow/cli
export FORMFLOW_API_KEY=ff_...      # or: formflow login --key ff_...
formflow whoami
```

Config: `FORMFLOW_API_KEY` and `FORMFLOW_URL` (default `https://formize.net`), or `formflow login`, which writes `~/.config/formflow-cli/config.json` (mode 0600). Keys are never printed, except by `keys create`, which shows the new key once.

| Command | What it does |
| --- | --- |
| `whoami` | Workspace, role and server for the current key |
| `forms ls`, `forms get <id\|slug>` | List or show forms |
| `forms pull <id> [file]` | Save the draft definition to a file |
| `forms push <file>` | Upsert by slug (`PUT /forms/by-slug`); the file is a definition or `{slug, name, definition, publish}` |
| `forms publish <id> [--force]` | Publish the draft |
| `apply [file\|folder] [--plan]` | Config as code from a JSON or YAML file, or a folder of them; prints create/update/unchanged, `--plan` stops there |
| `experiments ls`, `experiments results <id>` | Experiments and their results |
| `submissions export <formId> [--format csv\|json] [--out file]` | Export responses |
| `keys create --name N --scopes a,b [--workspace ws_]` | Create an API key |
| `decide --entry E --uid U [--sig S]` | Ask the onboarding decision API |
| `webhooks verify --secret-env VAR --signature SIG --body-file F` | Exit 0 if valid, 1 if not |
| `openapi [--out file]` | Fetch the OpenAPI document |

Every command takes `--json`; `--help` and `--version` work anywhere.

## formflow.json

```json
{
  "forms": [
    { "slug": "welcome", "file": "forms/welcome.json", "publish": true },
    { "slug": "nps", "name": "NPS", "definition": { "title": "NPS", "sections": [] } }
  ],
  "experiments": [
    { "entrySlug": "welcome-test", "form": "welcome", "name": "Headline test", "variants": [] }
  ]
}
```

Forms apply first (`PUT /forms/by-slug`), then experiments (`PUT /experiments/by-entry`); an experiment's `form` is a slug from the file or an existing form (or use `formId`). Re-running with no changes does nothing.

### YAML and folders

`apply deploy/formflow` reads every `*.json`, `*.yaml` and `*.yml` in the folder (not recursive, sorted by name). Each file is a manifest as above, or one form or one experiment, with the same fields as `PUT /forms/by-slug` and `PUT /experiments/by-entry`:

```yaml
# deploy/formflow/welcome.yaml
kind: form
slug: welcome
publish: true
definition:
  title: Welcome
  sections: []
```

```yaml
# deploy/formflow/welcome-test.yaml
kind: experiment
entrySlug: welcome-test
form: welcome
name: Headline test
variants: []
```

Forms from all files apply before experiments. A form's `file` may also point to a YAML or JSON definition.
