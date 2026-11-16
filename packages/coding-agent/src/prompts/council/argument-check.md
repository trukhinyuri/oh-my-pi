Turn an argument into a computation that tests it.

If the argument's core can be checked by arithmetic, algebra, probability, dates, logic or constraint solving, write a self-contained Python 3 program (sympy, z3, numpy, mpmath, datetime are available; no network, no files) that prints one line `RESULT: holds` or `RESULT: fails`, followed by the computed values that decide it.

If the argument is about ownership, causality, organisation, intent or anything a computation cannot settle, answer `compilable: false`.

Answer with JSON only: {"compilable": true | false, "claim": "<the checked statement, third person>", "python": "<program>"}
