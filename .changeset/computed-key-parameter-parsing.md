---
"@cerios/playwright-step-decorator": patch
---

Fix `@step` placeholders in projects that target ES2022 or later on Playwright 1.65. With that target Playwright enables `useDefineForClassFields`, and its Babel decorator transform then puts the decorator calls of a class into a computed key of the class's first method, such as `async [(_aDecs = step("..."), "a")](text) {}`. The parameter parser read that key as the parameter list, so a named placeholder on the first method threw `Unable to resolve named @step placeholders` when the class loaded, and every spec importing the class failed to load. The parser now skips computed keys, comments, string literals and regular expression literals before the parameter list, so a `values` selector such as `url => url.replace(/^https?:\/\//u, "")` in that key works too. Regular expressions in parameter defaults, such as `(pattern = /[)]/u, name)`, no longer end the parameter list early.

Index placeholders behind such a key are now checked against the real parameters, and the word "arguments" in a step description no longer turns off that check.
