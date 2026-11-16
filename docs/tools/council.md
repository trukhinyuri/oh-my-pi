# council

> Consult a council persona — a colleague (architect, SRE, security, finance/ops, product) or a friend — for an independent, checked position.

## Source
- Entry: `packages/coding-agent/src/council/tool.ts`
- Shared with `/council`: `packages/coding-agent/src/council/slash.ts` (`consultCouncil`)
- Wire contract: `packages/coding-agent/src/council/ipc-protocol.ts` (newline-delimited JSON-RPC over `$XDG_RUNTIME_DIR/omp-council-<install>.sock`, token `~/.omp/council/ipc.token`)
- Persona answers come from the council daemon (`omp council serve`), whose brain is `packages/coding-agent/src/council/brain.ts` and whose verdicts run in clean sessions (`council/deliberation/verdict.ts`).
- Spec: `docs/council/spec.md` (invariants I1–I17, amendments A1–A13).

## Registration / Visibility
- Tool metadata: `approval = "read"`, `strict = true`, `loadMode = "discoverable"`.
- Registered when `council.enabled` is true (default) and the council daemon has been set up on this machine (`~/.omp/council/ipc.token` exists). Absent otherwise.
- The install is `local` under `OMP_PROFILE=local` (omp-local), `main` otherwise; each install has its own daemon socket.

## Inputs

| Field | Type | Required | Description |
|---|---|---:|---|
| `persona` | `string` | No | Persona id or display name. Omit (with `question`) to list personas. |
| `question` | `string` | No | What to ask. The persona extracts the claims, checks them in a clean context and answers. |

## Outputs
Single-shot text result.
- Without `persona`/`question`: one line per persona — `- <id>: <name> — <title> (<kind>[, primary]); lens: <domains>`.
- With both: the persona's position chips (`[position: <option>, confidence 0.xx]` or `[position: undetermined]`), cited evidence (`[evidence O|I|?] <text> — <source>`), position-change notes, then `<Name>: <reply>`.
- `details = { chatId, personaId }` when a persona answered.

## Behaviour
- Consult-only (I11): the request is sent as plain chat with no presence proof, so it cannot approve cards, join sessions, relax controls or start missions. The persona never acts on a tool-originated request.
- The session does not start Basic Memory or any council model itself; all work happens in the daemon (A6).
- The tool polls the chat history until the persona's reply has settled (≈1.2 s without change), up to 240 s.

## Errors
- No `ipc.token`: "The council daemon is not set up … `omp council serve`."
- Socket unreachable: names the install and socket path.
- Unknown persona: lists the available personas instead.
