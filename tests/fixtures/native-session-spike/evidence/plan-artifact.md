# Append STEP02_PLAN_OK to hello.txt

Native Plan Mode artifact copied from the live `--permission-mode plan` session
`c506f8a1-008a-4316-8fca-99bf4c2cb3b8`. The provider wrote this file through the
native CreatePlan tool. `hello.txt` was unchanged until ACP `session/set_mode`
switched the same session to Agent.

## Current state
- `hello.txt` contained `hello`.

## Change
- Append `STEP02_PLAN_OK` to `hello.txt`.

## Result
```
hello
STEP02_PLAN_OK
```
