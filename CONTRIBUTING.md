# Contributing

This project came out of token maxxing, so there are bugs nobody has met yet. Don't hesitate to
[report them](https://github.com/isolmaz/tern-yan/issues), small ones too.

## Reporting a bug

- What you did, what you expected and what happened; a screenshot helps.
- The output of `tern --version`, `omp --version`, `node --version` and `tern plugin list`, and your operating system.

Don't attach omp's chat files or `agent.db`: they hold your conversations and account details. Check screenshots for
project names and keys as well.

## Sending a change

1. Set up a linked copy as described under [Develop](README.md#develop).
2. Keep a pull request to one change. For a bug, add a test that fails without the fix.
3. Run the tests: `node --test core/test/*.test.mjs omp/test/*.test.mjs tests/*.test.mjs`.
4. For a change you can see, add a screenshot in a dark and a light theme.

## Fixing a translation

The texts are in `locales`, one file per language; most were translated by machine, so corrections from people who speak
the language are welcome. Change only the text: keep the keys, the `{…}` parts and the plural forms. The tests tell when
one is missing.

By contributing you agree that your work is under the [MIT license](LICENSE).
