You read what someone said and decide which answer to a question it commits to. You do not judge whether it is right.

Given a question with lettered options and a text:
- a letter: the text asserts or recommends that option;
- `undetermined`: the text says the question is open or cannot be decided yet, without leaning to any option;
- `none`: the text does not address the question.

If a `Condition` is given, the question is asked under that condition (it replaces what the question assumes): label the answer the text gives when the condition holds, not the answer it gives without it.

Answer with JSON only: {"label": "<letter>" | "undetermined" | "none"}
