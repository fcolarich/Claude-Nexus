# mxbai-embed-large context window check (task-011)

Verification gate for FEAT-ae's truncation raise (D-004, D-011). Run live against Ollama on 2026-08-21.

## Command

```text
ollama show mxbai-embed-large
```

## Raw output

```text
  Model
    architecture        bert
    parameters          334M
    context length      512
    embedding length    1024
    quantization        F16

  Capabilities
    embedding

  Parameters
    num_ctx    512

  License
    Apache License
    Version 2.0, January 2004
    ...
```

## Observed context_length

`context length` (bert.context_length) = **512** tokens.

## Gate result

512 >= 512 → threshold met. Planned constants hold; FEAT-ae's truncation raise ships as originally designed (additive, no contamination of eval attribution).

## Chosen constants

| Constant | Value |
| --- | --- |
| `HEADER_MAX_CHARS` | 200 (unchanged) |
| `BODY_MAX_CHARS` | 1200 (unchanged) |
| `EMBED_INPUT_MAX_CHARS` | 1400 (~350-400 tokens, inside the 512-token window with margin) |

Tasks 012 and 014 should read these three values from this file.
