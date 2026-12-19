# Contributing

Bug reports, fixes and small improvements are welcome. For a larger change, open an issue first so we can agree on the direction.

1. Fork the repository and create a branch.
2. Run `npm install` and `npx install-electron`.
3. Make one focused change and add a test for it.
4. Run `npm test`. If you touched the interface, also run `npm run test:ui` and `npm run test:desktop`.
5. Format your files with `npx prettier --write <files>`.
6. Open a pull request that says what changed for the user and how you checked it.

Some rules protect people who use the app:

- Nothing leaves the computer before the user has agreed to who receives it.
- A failed connection never falls back to another service.
- Approval, the mouse takeover and <kbd>Esc</kbd> must keep working in every mode.
- Never put real keys, screenshots of private screens or personal data in an issue, test or commit.

Contributions are accepted under the [MIT License](LICENSE).
