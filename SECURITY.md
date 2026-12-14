# Security policy

Please report security problems privately, not in a public issue. Use GitHub's "Report a vulnerability" (private security advisory) on this repository once it is published.

Include what you found and how to reproduce it, using fake keys only (`TEST_TOKEN_xxx`). Never send a real key, token or secret; if you pasted one by accident, rotate it first.

Areas that matter most: anything that could send a key to a host a recipe did not list, put a key into a tool result or log, make a write happen without the hook's question, or let a recipe run code.
