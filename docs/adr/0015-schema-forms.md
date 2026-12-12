# 0015: Schema-derived forms for editing spec

- Status: Accepted
- Date: 2026-12-12

## Context

Forge edits existing objects through YAML (ADR-0006) and a few hand-built forms for creation (host registration, pool creation, template create and clone). Most PhysicalHost and PhysicalHostPool fields could only be changed in YAML. Hand-building a form per kind does not keep up with Beskar7: each release adds fields, and a hand-built form silently drops what it does not know.

The gateway already serves the kind's OpenAPI v3 schema as published by the API server (`GetSchema`). For CRDs that schema is self-contained under `spec`: types, required fields, enums, patterns, lengths, bounds, defaults and list and map types.

Options considered:

- **A form library driven by JSON Schema.** Large, styled for another design system, and weak on Kubernetes extensions (`x-kubernetes-int-or-string`, `x-kubernetes-preserve-unknown-fields`, list and map types).
- **Hand-built forms per kind.** Best wording, but they go stale and drop fields they do not know.
- **A small renderer for the subset CRD schemas use, plus a per-kind policy for wording and Forge rules.** The schema decides structure and validation; the policy only adds labels, help, warnings and which paths are read-only or hidden.

## Decision

An object page whose kind Forge updates in place offers a **Form** tab next to YAML. It edits `spec` only.

- **Structure from the schema.** Objects become field groups; strings, enums, integers, numbers, booleans and int-or-string become single inputs; arrays of scalars and of objects become repeatable rows; string maps become key and value rows. Anything else (`anyOf`, `oneOf`, `$ref`, preserved unknown fields, arrays of arrays, maps of objects) is shown read-only with a pointer to the YAML tab. Nothing is ever dropped: the form edits a copy of the live `spec`, so fields it does not render keep their value.
- **Validation from the schema.** Required, pattern, length, enum, bounds and item counts are checked as the user types, with the message next to the field. The server-side dry run remains the authority (CEL rules, webhooks, controller checks the schema cannot express).
- **Policy per kind** (`core/form-policy.ts`): labels and help where the CRD carries no descriptions, warnings for risky values (for example `insecureSkipVerify`, disabling cleaning while a host is Cleaning or in Error, or a pool selector left empty, which lets every namespace claim), controller-owned paths shown read-only (`consumerRef`, `consumerPool`) and paths no controller acts on yet hidden (`spec.inspection`). This is console policy; the gateway still enforces protected paths.
- **Same review and apply as YAML.** "Review changes" sends the object with the edited `spec` as an update dry run based on the resourceVersion the form started from, shows the diff, and applies on confirmation. A changed live object is refused as stale; an untouched form follows the live object.
- Clearing an optional field removes the key; an optional group left empty by that is removed as well, so a cleared field does not leave `{}` behind. `spec` itself is never removed. The form is locked while a dry run is checked, and the object sent omits status and managedFields.
- Kinds Forge does not update in place (ADR-0014's edit policy) get no Form tab. Creation keeps its dedicated flows; schema-derived creation is out of scope here.

## Consequences

- New Beskar7 fields appear in the form without a Forge release, with schema validation but without curated wording until the policy names them.
- The lab's Beskar7 CRDs publish no descriptions, so help text comes from the policy; a field the policy does not name shows its JSON name as a label.
- No gateway change and no new RPC.
